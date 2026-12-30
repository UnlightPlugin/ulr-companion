/**
 * 「開著它去玩」的那個東西（WP-15）
 * ===================================
 * CDP 連線、頁面攔截、仲裁規則、側通道 —— 四個零件接起來，而且**永遠不會
 * 因為任何一個掛掉而結束**。命令列與托盤跑的是同一份，差別只有誰在畫 UI。
 *
 * ```
 *   遊戲分頁 ──CDP──▶ CdpAdapter ──▶ ArbiterRunner ──▶ arbitration.step()
 *                                        │  ▲
 *                              announce  │  │  both-ready / force-end
 *                                        ▼  │
 *                                     LinkNode ──▶ 中間人 ──▶ 對手的插件
 * ```
 *
 * ⚠ **為什麼要獨立成一個 package，而不是讓托盤直接抄 CLI 那段：**
 * 這裡面有六個「錯了就整個功能安靜失效」的生命週期細節（重連、換場、換階段、
 * 側通道比 CDP 活得久、runner 每次重連換一個、拆 patch）。抄一份的話兩邊會
 * 各自漂移，而漂移的症狀全部是「在某個時機下什麼都沒發生」——
 * 這個專案已經在 `patch-ok` 與 `ws-events` 上各栽過一次。
 *
 * 五種時機都要成立（WP-12 交接文件列的，加上側通道那條）：
 *
 * | 時機             | 靠什麼                                       |
 * | ---------------- | -------------------------------------------- |
 * | 遊戲還沒開       | 連不上就等，無限重試                         |
 * | 開了還在大廳     | 裝得上去（waiting），頁面自己補掛            |
 * | 對戰中途接手     | `Runtime.evaluate` 注入，不需要 reload        |
 * | 打完重新開房     | 頁面偵測 socket 換了 → 重掛；房號跟著換       |
 * | **關掉遊戲再開** | 整條 CDP 死掉 → 重連、重裝、重開 runner       |
 * | **對手還沒開**   | 側通道是 solo → 秒數自動退回滿版 30 秒        |
 */

import {
  DEFAULT_KIFU_RECORD_MODES,
  PUBLIC_DECKS,
  type KifuRecordModes,
  type KifuStore,
} from "@ulr/kifu";
import { KifuRecorder, kifuPageOf, type KifuSaved } from "./kifu-recorder.js";
import type { MatchDriver } from "./match-session.js";
import {
  fetchObservedRaids,
  mergePublicMaps,
  pickUlggReports,
  RAID_PUBLIC_REFRESH_MS,
  reportStageToUlgg,
  syncSharedRaids,
} from "./raid-public.js";
import { RaidFeedSync } from "./raid-feed-client.js";
import {
  addBattle,
  applySnapshot,
  emptyLedger,
  formatLedger,
  formatOutcomeDetail,
  formatRaidTally,
  formatRaidTrack,
  formatVanished,
  historyRows,
  ledgerExpect,
  ledgerLevels,
  outcomeKey,
  pruneOutcomes,
  settleOutcomes,
  tallyToday,
  upsertOutcome,
  type ItemLedger,
  type RaidOutcomeRecord,
  type RaidOutcomeState,
  type RaidOutcomeTally,
} from "./raid-track.js";
import {
  buildTeamUploads,
  localTeamsMap,
  lookupRaidTeams,
  mergeTeamsMaps,
  pruneBattles,
  type RaidBattleRecord,
  toBattleRecord,
  uploadRaidTeams,
  upsertBattle,
} from "./raid-teams.js";
import type { AgreedSettings, ForceReason, LinkPrefs, LinkStatus } from "@ulr/arbiter-link";
import {
  effectiveCapSeconds,
  endpointOf,
  LinkNode,
  MIN_SPEED_FACTOR,
  MOVE_PHASE_TOTAL_SECONDS,
  normalizePrefs,
  parseLinkTarget,
  roomKey,
  soloSettings,
} from "@ulr/arbiter-link";
import type {
  AssetRepairReport,
  CancelPolicy,
  CostOverrideTables,
  CostPatchReport,
  CostTableId,
  CharaPickerReport,
  CharaPickerState,
  LobbyStandReport,
  LobbyStandState,
  CostToggleReport,
  CostToggleState,
  DeckApplyResult,
  DeckEditReport,
  DeckEditState,
  DeckEditStatus,
  DeckSlotWrite,
  DeckSnapshot,
  DisplayFullscreenReport,
  DisplaySettingsReport,
  DisplayState,
  DisplayStatus,
  DisplayWindowReport,
  EditDeckRead,
  HiddenStageStatus,
  InputRescueReport,
  KifuReport,
  CardCountOpponent,
  CardCountReport,
  BonusClimbConfig,
  BonusItemOrder,
  BonusItemPlace,
  DietPart,
  ItemPanelPart,
  ItemPanelPatchOptions,
  ItemPanelStatus,
  InventorySnapshot,
  QuestBonusReport,
  QuestBonusSample,
  QuestShortcutPart,
  QuestPanelMode,
  QuestPanelPart,
  QuestTreasureStatus,
  LobbyQuickPressed,
  LobbyReport,
  LobbyState,
  LobbyStatus,
  NavReport,
  NavStatus,
  OkPatchReport,
  PenaltyBand,
  PenaltyPatchReport,
  PresentStatus,
  RaidAutoDeleteReport,
  RaidItemDeltaReport,
  RaidTrackReport,
  RaidAutoDeleteSetting,
  RaidDiscoverReport,
  RaidDiscoverSetting,
  RaidFragment,
  RaidPublicMap,
  RaidSnapshotRow,
  RaidTeamsMap,
  RaidLearnedEntry,
  RaidLearnedTable,
  RaidLearnReport,
  RaidLearnSample,
  RaidRewardMode,
  RaidRewardModeReport,
  RaidRewardReport,
  RaidRewardStatus,
  BattleSurrenderOptions,
  RaidSurrenderReport,
  RaidSurrenderStatus,
  RaidViewStatus,
  CardArtEntry,
  CardArtReport,
  CardArtStatus,
  MatchRoomScriptOptions,
  RoomGateDecks,
  RoomGateReport,
  RoomGateStatus,
  Seat,
  ServerDeck,
  ShopStatus,
} from "@ulr/cdp-adapter";
import type { CardCatalog } from "@ulr/rule-schema";
import { buildCatalog, LEGACY_EVENT_IDS, LEGACY_WEAPON_IDS } from "@ulr/rule-schema";
import {
  ArbiterRunner,
  CARD_ART_SCRIPT_VERSION,
  CHARA_PICKER_SCRIPT_VERSION,
  LOBBY_STAND_SCRIPT_VERSION,
  COST_TABLE_IDS,
  COST_TOGGLE_SCRIPT_VERSION,
  createCdpAdapter,
  DECK_EDIT_SCRIPT_VERSION,
  DEFAULT_DEBUG_PORT,
  DEFAULT_SPEED_LEASE_MS,
  explainDebugPort,
  GameFrameAppearedError,
  HIDDEN_STAGES,
  ITEM_PANEL_SCRIPT_VERSION,
  QUEST_TREASURE_SCRIPT_VERSION,
  appendQuestBonusSample,
  summarizeQuestBonus,
  appendLearnLog,
  mergeLearned,
  rebuildLearned,
  LOBBY_SCRIPT_VERSION,
  NAV_SCRIPT_VERSION,
  NAV_TARGET_SCENE,
  normalizeTint,
  PRESENT_SCRIPT_VERSION,
  DEFAULT_RAID_AUTO_DELETE,
  DEFAULT_RAID_DISCOVER,
  FRAGMENT_BY_KEY,
  DEFAULT_DISPLAY_STATE,
  DEFAULT_RAID_REWARD_MODE,
  DEFAULT_BONUS_CLIMB,
  DEFAULT_BONUS_ITEM_ORDER,
  DEFAULT_BONUS_ITEM_PLACE,
  DISPLAY_SCRIPT_VERSION,
  RAID_REWARD_SCRIPT_VERSION,
  RAID_SURRENDER_SCRIPT_VERSION,
  RAID_VIEW_SCRIPT_VERSION,
  reloadGamePage,
  resolveDebugPort,
  SHOP_SCRIPT_VERSION,
} from "@ulr/cdp-adapter";

/** 連不上就每隔這麼久再試一次。玩家不會為了插件而先開遊戲。 */
export const CONNECT_RETRY_MS = 2_000;

/** 「舊索引 → 新 id」的表倒過來。對照表是一對一的（rule-schema 的測試守著）。 */
function invertLegacyIds(ids: readonly number[]): Record<string, number> {
  const out: Record<string, number> = {};
  ids.forEach((id, index) => {
    out[String(id)] = index;
  });
  return out;
}

/**
 * 開房腳本在頁面上算「自己牌組的規則鍵」要用的對照（改版後 id → 規則鍵的舊索引）。
 * `@ulr/cdp-adapter` 不依賴 rule-schema，所以由這裡算好傳進去。
 */
const MATCH_ROOM_TABLES: MatchRoomScriptOptions = {
  weaponIndexById: invertLegacyIds(LEGACY_WEAPON_IDS),
  eventIndexById: invertLegacyIds(LEGACY_EVENT_IDS),
};

/** 硬底線的預設值：剩這麼多秒就一定送出，不再等任何人。 */
export const DEFAULT_DEADLINE_SECONDS = 3;

/**
 * 重裝攔截之間至少隔這麼久。
 *
 * 遊戲重載那幾秒 tick 會連續看到「patch 不見了」（每秒四次）。不節流的話
 * 會在頁面上連跑十幾次安裝腳本，而每一次都會先拆掉前一次裝好的。
 */
export const REINSTALL_COOLDOWN_MS = 3_000;

/**
 * 多久幫加速續一次約。
 *
 * 租約是 10 秒，這裡取三分之一 —— 連掉兩次都還來得及。續約本身極便宜
 * （一次 `Runtime.evaluate`，頁面那端只是寫一個時間戳），跟 `ArbiterRunner`
 * 的 250ms tick 比根本不算什麼。
 */
export const SPEED_RENEW_MS = Math.floor(DEFAULT_SPEED_LEASE_MS / 3);

export interface EngineOptions {
  /**
   * 明確指定的 CDP 埠（命令列 `--port`）。給了就先問它，連不上再讀
   * `userDataDir` 裡的 `DevToolsActivePort`。
   *
   * **不給、但給了 `userDataDir` = 只看 `DevToolsActivePort`。** 托盤走這條 ——
   * 標準作業流程是 `--remote-debugging-port=0`，沒有固定埠值得敲。兩個都不給
   * 才退回 `DEFAULT_DEBUG_PORT`。理由見 `cdp-adapter/debug-port.ts`。
   */
  port?: number;
  /**
   * 這個客戶端的 user-data-dir。給了才有「埠變了也找得回來」這件事。
   *
   * ⚠ **一定要跟這份配置的客戶端種類一致。** 桌面版是
   * `desktopUserDataDir()`（`%APPDATA%\UNLIGHT Revive`）、網頁版是瀏覽器 profile 目錄。給錯的症狀是
   * 「我開的是網頁版的插件，它卻接到桌面版的遊戲去」—— 不給比給錯好，
   * 不給只是少一層保險。
   */
  userDataDir?: string;
  /**
   * 中間人在哪。**兩個插件要指到同一個**，預設值就是為了不用設定。
   *
   * 一個字串，`parseLinkTarget()` 看得懂的都收：`local`、`9350`、
   * `wss://ulr-link.xxx.workers.dev`。舊的 `linkPort`（數字）也還吃得下 ——
   * 純數字就是本機的那個埠。
   */
  link?: string;
  /** 完全不接側通道（單邊模式）。 */
  noLink?: boolean;
  policy?: CancelPolicy;
  deadlineSeconds?: number;
  prefs?: Partial<LinkPrefs>;
  /**
   * 準備中把 OK 鈕染成什麼顏色。`null` = 不染色（官方原本的樣子），預設值。
   *
   * ⚠ **這個不進 `LinkPrefs`。** 它只改我自己畫面上的一個顏色，對手看不到、
   * 也拿不到任何好處 —— 跟秒數與加速不同，沒有協商的必要。純本機偏好放進
   * 協定只會讓兩邊為了一個顏色而版本不合。
   */
  readyTint?: number | null;
  onLog?: (line: string) => void;
  onStatus?: (status: EngineStatus) => void;
  /**
   * 遊戲頁面重載過（CDP 連線沒斷，但頁面是新的一份）。
   *
   * ⚠⚠ **換帳號就是走這條路**：同一個分頁導向另一個帳號的網址，連線一路活著，
   * `onStatus` 看不到任何斷線。牌組庫是跟著帳號走的，只靠斷線去重認帳號的話，
   * 托盤會一直拿上一個人的庫在新帳號身上 preload 與自動存檔（2026-09-14 實機）。
   *
   * 叫的時機在補裝房間偵測**之前** —— 呼叫端在這裡同步清掉的 room preload，
   * 補裝時就不會又把上一個人的牌推回頁面。
   */
  onPageReload?: () => void;
  /**
   * 牌譜存在哪。不給就不錄（CLI 預設不錄；托盤給 `~/.ulr-companion/battle`）。
   * 錄不錄由 `setKifuEnabled()` 切，預設錄。
   */
  kifuStore?: KifuStore;
  /** 一場牌譜存好（含版本快照）之後叫。 */
  onKifuSaved?: (saved: KifuSaved) => void;
}

/**
 * 自訂 COST 目前走到哪一步。
 *
 * - `off`      沒有選規則
 * - `pending`  腳本裝上去了，但要等遊戲下一次載入才會改到畫面
 * - `applied`  頁面回報已經改寫了 cc_asset，畫面上的數字就是規則裡的
 * - `error`    注入失敗
 */
export type CostPhase = "off" | "pending" | "applied" | "error";

export interface CostState {
  /** **卡片價格**的狀態。要重載遊戲才會變。 */
  phase: CostPhase;
  /** 規則裡有幾個角色鍵。`null` = 沒選規則。 */
  entries: number | null;
  /** 實際改到幾張卡。只有 `applied` 之後才有值。 */
  applied: number | null;
  /**
   * 規則有、但這個客戶端的 cc_asset 沒有的鍵數。
   *
   * ⚠ 不是零就要顯示 —— 那代表規則跟遊戲版本對不上，而少掉的那些卡會被
   * 算成 `UNKNOWN_COST` 99，讓超標的隊伍看起來合法。
   */
  unknownKeys: number;
  /**
   * **壓 C 罰則**的狀態。
   *
   * ⚠ 跟 `phase` 分開，因為兩者的生效時機不同：價格走
   * `addScriptToEvaluateOnNewDocument`（要重載），罰則走 `Runtime.evaluate`
   * 攔 `Deck.prototype.getCost`（**立刻生效**，還會順手把牌組畫面重畫）。
   * 混成一個狀態的話，UI 一定會對其中一邊說謊。
   */
  penalty: "off" | "applied" | "error";
  /**
   * 罰則是不是**整個遊戲**都生效。
   *
   * `false` = 只有牌組編輯畫面 —— 對戰大廳那類畫面顯示的是伺服器存的 cost，
   * 要攔 WSClient 的 `db_deck{n}` 回應才會跟著變。遊戲還在載入時會是 false。
   */
  penaltyEverywhere: boolean;
  /** 罰則區間數。`null` = 這份規則不壓 C 或沒選規則。 */
  bands: number | null;
  /**
   * 這個頁面**在補丁裝上之前就把卡片資料載進去了**。
   *
   * ⚠ 這是「玩家從 Steam 開遊戲、插件事後才接上」的常態，不是異常狀況。
   * 掛鉤攔的是 `JSONFile.prototype.onProcess`，只改之後才載入的資料 ——
   * 已經在快取裡的那幾張，只有重載一次才會套上規則的價格。
   *
   * `true` 時畫面上的數字**還是原版的**，托盤會等一個不在對戰中的時機重載。
   */
  stale: boolean;
  /**
   * 玩家用牌組畫面上那顆開關**切到官方**了沒。`true` = 套自訂表（旋鈕在右）。
   *
   * ⚠ 這跟「有沒有選規則」分開：規則還載著，只是畫面上暫時顯示官方的價格與
   * 罰則。`false` 時 `phase` 仍可能是 `applied`（補丁還在，只是數字換回原價）。
   * 沒選規則時恆為 `true`（沒有東西可切）。
   */
  enabled: boolean;
  /** 出錯時的原因。 */
  error: string | null;
}

const COST_OFF: CostState = {
  phase: "off",
  entries: null,
  applied: null,
  unknownKeys: 0,
  penalty: "off",
  penaltyEverywhere: false,
  bands: null,
  stale: false,
  enabled: true,
  error: null,
};

/** 四張表的中文名。log 與 UI 都用它 —— 玩家看不懂 `eventCards`。 */
const COST_TABLE_LABEL: Readonly<Record<CostTableId, string>> = {
  characters: "角色",
  monsters: "怪物",
  equipment: "裝備",
  eventCards: "事件卡",
};

/** 四張表加起來幾筆。沒選規則是 `null`（跟「選了但是空的」要分得出來）。 */
function countEntries(tables: CostOverrideTables | null): number | null {
  if (tables === null) return null;
  let n = 0;
  for (const id of COST_TABLE_IDS) n += Object.keys(tables[id] ?? {}).length;
  return n;
}

/** UI 要畫的東西。**每次變動都會整份重發**，畫的人不必自己合併。 */
export interface EngineStatus {
  /** CDP 接上了沒。 */
  connected: boolean;
  /** 遊戲分頁標題（已去識別化）。 */
  title: string | null;
  /** 這一場的座位。每場重新分配。 */
  seat: Seat | null;
  /** 頁面上的攔截真的掛在 socket 上了。還在大廳時是 false。 */
  armed: boolean;
  /**
   * **實際**接上的 CDP 埠。`null` = 還沒接上。
   *
   * ⚠ 這跟設定裡那個埠有可能不一樣（首選埠綁不上時，客戶端會挑別的，我們從
   * `DevToolsActivePort` 讀回來）。UI 要顯示**這個** —— 顯示設定值的話，玩家
   * 會拿一個沒有人在聽的埠去 CLI 或 arbiter 上用，然後以為那些工具壞了。
   */
  port: number | null;
  /** 側通道狀態。 */
  link: LinkStatus;
  /** 我是不是那個中間人。行為上沒差別，只是給玩家看。 */
  hosting: boolean;
  /** 協商後的共同設定。**沒配對到人時秒數會是滿版 30**。 */
  agreed: AgreedSettings;
  /**
   * 對手是**真人**（`duel` / `ranked`）。任務、渦、活動、還沒進對戰都是 `false`。
   *
   * ⚠ 為 `false` 時**準備與約定秒數整組不生效**，而且那是刻意的 ——
   * UI 一定要講出來，否則玩家看到「已接上、已配對」卻沒有任何反應，
   * 只會以為插件壞了。
   */
  pvp: boolean;
  /** 這一場是哪種戰鬥（`duel` / `quest` / `raid` …）。不在對戰中是 `null`。 */
  rule: string | null;
  /** 這個階段有沒有「聖水＋麻痺」。 */
  hazard: boolean;
  /** 目前實際生效的階段秒數（已含 hazard 修正）。null = 不縮短。 */
  capSeconds: number | null;
  /** 最後一次送出 `I_am_ok` 的原因。給玩家看「剛剛發生了什麼」。 */
  lastSend: string | null;
  /**
   * 頁面上**實際生效**的加速倍率。`null` = 沒裝（原速）。
   *
   * ⚠ 跟 `agreed.speedFactor` 分開是必要的：協商完成到頁面真的裝上去之間
   * 有一段 `Runtime.evaluate` 的時間，而且遊戲還在大廳時根本裝不上。
   * UI 只顯示 `agreed` 的話，玩家會看到「已生效」但畫面沒變。
   */
  speedApplied: number | null;
  /**
   * 自訂 COST 在頁面上的狀態。
   *
   * ⚠ 跟「有沒有選規則」是兩回事。`installCostOverrides` 走的是
   * `addScriptToEvaluateOnNewDocument`，**只對之後載入的 document 生效** ——
   * 選好規則到玩家重載遊戲之間，這裡會是 `"pending"`。UI 一定要把這段講出來，
   * 否則玩家會看到「已選規則」但畫面上的數字沒變，然後以為插件壞了。
   */
  cost: CostState;
  /** 最後一個錯誤。修好之後會被清成 null。 */
  error: string | null;
}

export class ArbiterEngine {
  #options: EngineOptions;
  #prefs: LinkPrefs;
  /** 準備中的染色。純本機顯示偏好，不進協商 —— 見 EngineOptions.readyTint。 */
  #readyTint: number | null;
  #link: LinkNode | null = null;
  #runner: ArbiterRunner | null = null;
  /** 這一輪連線用的 adapter。加速要在協商變動時重下，所以得留著。 */
  #adapter: ReturnType<typeof createCdpAdapter> | null = null;
  /** 目前選的自訂 COST 表（四張）。`null` = 沒選。重連時要重裝，所以留著。 */
  #costs: CostOverrideTables | null = null;
  /**
   * 頁面上那支 COST 注入腳本的 identifier。
   *
   * ⚠ **換規則一定要先把舊的拆掉。** `addScriptToEvaluateOnNewDocument` 是
   * 累加的，而 `patch-cost` 的 `__ulrCostPatch` 閘只讓**第一支**跑成功 ——
   * 不拆就直接裝新的，下次載入生效的會是**舊規則**，而且完全沒有錯誤訊息。
   */
  #costScriptId: string | null = null;
  /**
   * 每張表最後一次回報的結果。
   *
   * ⚠ **換規則或重載時要清掉。** 不清的話，新規則沒有的那張表會留著舊數字，
   * UI 顯示的「已改寫 N 張」就會包含一張根本沒再套用的表。
   */
  #costReports = new Map<CostTableId, { applied: number; unknownKeys: number }>();
  /** 目前的壓 C 區間表。`null` = 不改罰則（用遊戲原本的算法）。 */
  #bands: readonly PenaltyBand[] | null = null;
  /**
   * 牌組畫面上那顆開關現在在哪一邊。`true` = 套自訂表。
   *
   * 這是**唯一的真相**：頁面上的旋鈕、快取裡的價格、罰則補丁裝不裝，
   * 全部從這一個布林值推出去。價格與罰則要一起切，否則會出現「官方價格配
   * 自訂罰則」這種不存在的規則。
   *
   * ⚠ 留著是為了重連與重載後補回去 —— 重載後 `#syncCosts` 會把它塞進
   * 注入腳本的 `enabled`，讓掛鉤一攔到資料就停在對的那一邊。
   *
   * 之後要做「不同頻道各自的規則」時，這一格會變成「目前頻道的規則」的
   * 一部分，而不是一個全域布林值；切換的入口仍然是 `setCostRuleEnabled()`。
   */
  #costEnabled = true;
  /**
   * 隱藏地圖開著沒。
   *
   * ⚠ 補丁是 `Runtime.evaluate` 裝的，**遊戲重載就沒了** —— 所以這個布林值要
   * 留著，接上／重裝時才補得回去。不留的話症狀是「昨天開的，今天打開遊戲選單
   * 又只剩 11 項」，而玩家不會把它跟重載連在一起。
   */
  #hiddenStages = false;
  /**
   * 牌組編輯畫面的人物篩選與最愛卡片。`null` = 托盤還沒給過（那就不裝）。
   * 留著的理由同上：evaluate 裝的，重載就沒了。
   */
  #charaPicker: CharaPickerState | null = null;
  #charaPickerHandlers = new Set<(report: CharaPickerReport) => void>();
  /** 首頁立繪與 Library 愛心複選。`null` = 托盤還沒給過（那就不裝）。理由同上。 */
  #lobbyStand: LobbyStandState | null = null;
  #lobbyStandHandlers = new Set<(report: LobbyStandReport) => void>();
  /** 渦擊破結算的 OK 面板要怎麼演。托盤從配置讀進來、玩家在面板上切了也會回寫。 */
  #raidRewardMode: RaidRewardMode = DEFAULT_RAID_REWARD_MODE;
  #raidRewardModeHandlers = new Set<(mode: RaidRewardMode) => void>();
  /** 畫面設定（解析度／畫面大小）。托盤從配置讀進來；玩家在 Option 裡改了也會回寫。 */
  #display: DisplayState = { ...DEFAULT_DISPLAY_STATE };
  #displayHandlers = new Set<(state: DisplayState) => void>();
  /**
   * 卡面替換（MOD）：托盤從資料夾讀進來的 PNG。**留著**是因為補丁是
   * evaluate 裝的，重載就沒了 —— 接上／重裝時要拿同一份再裝一次。
   */
  #cardArt: readonly CardArtEntry[] = [];
  /** 誰在等「玩家按了大廳那顆快速比賽」。 */
  #lobbyHandlers = new Set<(press: LobbyQuickPressed) => void>();
  /** 誰在等「玩家在牌組編輯畫面點了什麼」。 */
  #deckHandlers = new Set<(report: DeckEditReport) => void>();
  /** 官方重讀了道具清單（不含剛裝上時那一次）：托盤的庫存快取要跟著作廢。見 onInventoryReread。 */
  #inventoryRereadHandlers = new Set<(registry: string) => void>();
  /**
   * 牌組庫介面現在該顯示什麼。`null` = 呼叫端還沒給過（那就不裝）。
   *
   * ⚠ 留著是為了重連與重載後補裝 —— 跟 `#costs`／`#bands` 同一個理由。
   * 引擎**不產生**這份狀態，它整份是托盤那邊算的（那裡才有牌組庫的檔案）。
   */
  #deckEditState: DeckEditState | null = null;
  /** 誰在等「換房了」與「開戰被攔下來了」。 */
  #roomGateHandlers = new Set<(report: RoomGateReport) => void>();
  /**
   * 頁面那邊的閘門要不要作用（= 有沒有一副牌還沒寫進 Deck1）。
   *
   * ⚠ 留著是為了重連與重載後補推 —— 新裝上的腳本預設是 `false`。
   */
  #roomGatePending = false;
  /** 每一房「進去就該用的那一副」。重裝之後靠它補推回去。 */
  #roomDecks: RoomGateDecks = { mode: "off", decks: {} };
  #stopping = false;
  #loop: Promise<void> | null = null;
  #resolveStop: (() => void) | null = null;
  #status: EngineStatus;

  constructor(options: EngineOptions = {}) {
    this.#options = options;
    this.#prefs = normalizePrefs(options.prefs);
    this.#readyTint = normalizeTint(options.readyTint ?? null);
    this.#status = {
      connected: false,
      title: null,
      seat: null,
      armed: false,
      port: null,
      // 還沒進對戰 —— 這不是「連不上」，是「還不需要連」。
      link: "idle",
      hosting: false,
      // ⚠ 起始值是**單邊**設定，不是玩家自己選的秒數。沒配對到人就不縮短，
      // 而 UI 從第一幀起就該顯示這個事實。
      agreed: soloSettings(this.#prefs),
      pvp: false,
      rule: null,
      hazard: false,
      capSeconds: null,
      lastSend: null,
      speedApplied: null,
      cost: COST_OFF,
      error: null,
    };
  }

  get status(): EngineStatus {
    return this.#status;
  }

  get prefs(): LinkPrefs {
    return this.#prefs;
  }

  get readyTint(): number | null {
    return this.#readyTint;
  }

  /**
   * 換準備中的染色。**不重裝 patch** —— 重裝會把正壓著的 `I_am_ok` 送出去，
   * 為了改一個顏色讓玩家這回合的 OK 定案完全不值得。
   */
  setReadyTint(tint: number | null): void {
    this.#readyTint = normalizeTint(tint);
    void this.#adapter?.setReadyTint(this.#readyTint).catch(() => {
      // 還沒接上或正在重連。下次 installOkPatch 會帶著新值上去。
    });
  }

  /**
   * 換一份自訂 COST 規則（`null` = 不套用）。
   *
   * `characters` 的鍵必須是 cc_asset 的 `filename`（`cc078_04`）—— 規則檔的
   * `characters` 可以直接丟進來，那正是同一種鍵。
   *
   * 兩件事的生效時機**不一樣**，這是 UI 一定要講清楚的：
   *
   * | 改什麼   | 怎麼裝                              | 何時生效       |
   * | -------- | ----------------------------------- | -------------- |
   * | 卡片價格 | addScriptToEvaluateOnNewDocument    | **下次載入**   |
   * | 壓 C 罰則 | evaluate 攔 Deck.prototype.getCost | **立刻**       |
   *
   * **不會自己重載遊戲。** 玩家可能正在對戰中，什麼時候重載是他的決定。
   */
  setCostRule(rule: (CostOverrideTables & { bands: readonly PenaltyBand[] | null }) | null): void {
    this.#costs =
      rule === null
        ? null
        : {
            characters: rule.characters,
            monsters: rule.monsters,
            equipment: rule.equipment,
            eventCards: rule.eventCards,
          };
    this.#bands = rule === null ? null : rule.bands;
    this.#emit({
      cost:
        rule === null
          ? COST_OFF
          : {
              phase: "pending",
              entries: countEntries(this.#costs),
              applied: null,
              unknownKeys: 0,
              penalty: "off",
              penaltyEverywhere: false,
              bands: rule.bands === null ? null : rule.bands.length,
              // 換規則的當下還不知道趕不趕得上 —— `#syncCosts()` 問過頁面
              // 之後才會把這格改成真的答案。
              stale: false,
              enabled: this.#costEnabled,
              error: null,
            },
    });
    void this.#syncCosts();
    void this.#syncPenalty();
    // 有沒有規則可切變了 → 開關要跟著出現／消失。
    void this.#syncCostToggle();
    // 牌組選單裡那個「自訂」總和也是這份規則算的。
    this.#repushDeckEdit();
  }

  /** 目前選的四張表。托盤重畫時要對照。 */
  get costOverrides(): CostOverrideTables | null {
    return this.#costs;
  }

  /** 牌組畫面上那顆開關現在在哪一邊。見 {@link setCostRuleEnabled}。 */
  get costRuleEnabled(): boolean {
    return this.#costEnabled;
  }

  /**
   * 把畫面切成自訂表（true）或官方（false）。**立刻生效，不重載。**
   *
   * 玩家按牌組畫面上那顆開關就是走這裡；托盤想加一顆同樣的按鈕也可以叫。
   * 價格與罰則一起切：
   *
   * ```
   *   價格  patch-cost 的 setEnabled()  —— 在記下的原價與自訂價之間換
   *   罰則  patch-penalty 裝／拆        —— 拆掉就是遊戲自己的 7→+5、14→+10
   * ```
   *
   * ⚠ 切到官方時**規則沒有被丟掉**（`#costs` 還在）。這跟托盤的「停用」
   * 不一樣 —— 那個是把規則整份拿掉，而且要重載；這個是看一眼就切回來的
   * 那種。所以 `cost.phase` 不動，只動 `cost.enabled`。
   *
   * ⚠ 插件比遊戲晚接上、資料已經在快取裡的那幾張，這條路救不回自訂價
   * （沒有記到原價可以換）—— 那時 `cost.stale` 本來就是 true，托盤會在不
   * 打仗的時候重載一次，重載後掛鉤帶著這裡的值一次到位。
   */
  async setCostRuleEnabled(enabled: boolean): Promise<void> {
    const changed = this.#costEnabled !== enabled;
    this.#costEnabled = enabled;
    this.#emit({ cost: { ...this.#status.cost, enabled } });
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      if (this.#costs !== null) {
        const r = await adapter.setCostOverridesEnabled(enabled);
        if (changed) {
          this.#log(
            enabled
              ? `⇄ 牌組畫面切到插件自訂 COST（換了 ${r.swapped} 筆${r.redrawn ? "，已重畫" : ""}）`
              : `⇄ 牌組畫面切到官方 COST（換了 ${r.swapped} 筆${r.redrawn ? "，已重畫" : ""}）`,
          );
          // 掛鉤沒攔到過任何一張表 → 畫面本來就是原價，切了等於沒切。
          // 講出來，否則玩家會以為開關壞了。
          if (r.installed && r.swapped === 0 && enabled) {
            this.#log("· 這個頁面的卡片資料是在插件接上之前載入的，要重載一次才會變成自訂價");
          }
        }
      }
      await this.#syncPenalty();
    } catch (err) {
      this.#emit({ cost: { ...this.#status.cost, error: `切換失敗：${describe(err)}` } });
    }
    // 不管成不成，把真相推回去 —— 旋鈕要停在實際的那一邊。
    await this.#syncCostToggle();
  }

  /**
   * 請遊戲重新載入，讓 `addScriptToEvaluateOnNewDocument` 那些注入生效。
   *
   * ⚠ **會打斷正在進行的對戰。** 引擎自己絕對不會呼叫它 —— 只有玩家按了
   * 按鈕才會走到這裡。
   */
  /**
   * 配對用的驅動。沒連上遊戲時是 `null`。
   *
   * ⚠ **每次取用都重裝一次 `__ulrMatch`。** 注入的東西在遊戲重載之後就沒了，
   * 而配對是玩家按下去才跑的 —— 不能假設上次裝的還在。重裝很便宜（只換函式，
   * 頻道清單那層包裝認得自己，不會包兩層，記下來的頻道也不會丟）。
   */
  async matchDriver(): Promise<MatchDriver | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    await adapter.installMatchRoom(MATCH_ROOM_TABLES);
    return adapter;
  }

  /**
   * 中間人的連線位址（不含路徑）。配對佇列跟側通道**共用同一台**。
   *
   * ⚠ 讀的是玩家設定的那個字串，不是 `LinkNode` 當下連著的那條 —— 佇列可以
   * 在側通道還沒連上時就用（那時玩家還在大廳，本來就沒有側通道）。
   *
   * ⚠ 玩家把中間人設成 `local` 時，這裡回的是本機 broker 的位址；而本機
   * broker（`broker.ts`）**只認得房間協定、沒有佇列**。那個組合是雙開測試用的，
   * 自動配對在那底下連不上是預期行為，不是壞掉。
   */
  get linkEndpoint(): string {
    return endpointOf(parseLinkTarget(this.#options.link));
  }

  // -------------------------------------------------------------------------
  // 隱藏地圖
  //
  // ⚠ 這一組跟 COST 那一組不一樣：**它不改任何數字，只是把官方選單裡沒有的
  // 四張地圖放回下拉選單**。開房仍然是玩家自己在遊戲的對話框上按的，送出去的
  // 封包也是遊戲自己送的。
  // -------------------------------------------------------------------------

  get hiddenStages(): boolean {
    return this.#hiddenStages;
  }

  /**
   * 開關隱藏地圖。**立刻生效**（攔的是活著的類別），不必重載遊戲。
   *
   * 關掉會把選單還原成官方的 11 項 —— 同樣立刻生效。
   */
  setHiddenStages(on: boolean): void {
    this.#hiddenStages = on;
    void this.#syncHiddenStages();
  }

  /**
   * 把目前的設定再推一次。
   *
   * 給 UI 的「重試」用。頁面那支腳本自己會等大廳出現（見 `patch-stage.ts`），
   * 所以正常情況下不必叫這支 —— 它是給「等太久放棄了」與「玩家換了遊戲語言」
   * 那兩種收尾狀態的。
   */
  async applyHiddenStages(): Promise<void> {
    await this.#syncHiddenStages();
  }

  /**
   * 隱藏地圖現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ UI 要**問這個**而不是問 `hiddenStages` —— 後者只是「玩家想不想要」，
   * 前者才是「遊戲那邊真的怎樣」。兩者會不一樣的時機很常見：玩家開著開關但
   * 遊戲還沒開、剛重載完還沒補上、還沒開過一次開房對話框。
   */
  async hiddenStageStatus(): Promise<HiddenStageStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      return await adapter.hiddenStageStatus();
    } catch {
      // 連線正在死。下一輪重連會重裝，這裡不必吵。
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // 迪特赫姆的快速比賽（WP-17）
  //
  // ⚠ 這一組跟隱藏地圖一樣**不改任何數字**：它在 duel 頻道的大廳畫一顆按鈕、
  // 一段等待人數，然後把「玩家按了」交給呼叫端。真正會開房（消耗 AP）的仍然
  // 是 `MatchPairing`，而它的前提沒有變 —— 玩家親手按下去。
  // -------------------------------------------------------------------------

  /**
   * 玩家按了大廳那顆快速比賽。**呼叫端負責決定要開始還是停止配對。**
   *
   * ⚠ 引擎自己不做那件事：開房會消耗 AP、進房會直接開打，那條路徑一定要留在
   * 「有規則、有配置」的那一層（`main.ts`），引擎這裡只知道有人按了按鈕。
   */
  onLobbyQuick(handler: (press: LobbyQuickPressed) => void): () => void {
    this.#lobbyHandlers.add(handler);
    return () => this.#lobbyHandlers.delete(handler);
  }

  /**
   * 把等待人數與配對狀態推到遊戲畫面上。沒接上遊戲時安靜地什麼都不做。
   *
   * ⚠ **不要在這裡加「跟上次一樣就不送」的最佳化。** 面板每次換頻道都是新的
   * 物件，而新面板上的字是空的 —— 省掉那一次推送的症狀是「換個頻道回來，
   * 人數就不見了」。
   */
  async setLobbyState(state: LobbyState): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      await adapter.setLobbyState(state);
    } catch {
      // 連線正在死。下一輪重連會重裝，這裡不必吵。
    }
  }

  /** 跳出遊戲自己的錯誤對話框（代碼是 `MatchUITexts.error` 的鍵，例如 `NOT_ENOUGH_AP`）。 */
  async showLobbyError(code: string | null, message?: string): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      await adapter.showLobbyError(code, message);
    } catch {
      /* 同上 */
    }
  }

  /**
   * 大廳按鈕現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠⚠ **頁面說「沒裝」就當場補裝。** 這支是 `evaluate` 裝的，遊戲一重載就
   * 整份消失，而重載**不會**斷 CDP 連線 —— 沒有人會來重跑 `#syncLobby()`。
   * 而且我們自己就會重載（卡片價格套用那條路），所以這不是罕見狀況：
   * 症狀是玩家回報的「快速比賽按鈕有時候沒出現」，而且要等到他把遊戲關掉
   * 再開才會回來。
   *
   * 托盤每 15 秒問一次這支，所以補裝最慢 15 秒內發生；`#reinstall()` 那條路
   * 更快（幾秒），兩條都留是因為它們偵測到的是不同的東西。
   *
   * ⚠ **版本不一樣也要重裝。** 理由跟 `deckEditStatus()` 那段一模一樣：托盤
   * 換了新版但遊戲沒重載時，頁面上活著的是**上一個托盤**裝的那份腳本，而
   * 「裝了沒」對它回 true。大廳這支比較不容易撞到（每次接上遊戲都會無條件
   * 重裝一次），但撞到時症狀同樣是「發了版卻沒生效」。
   */
  async lobbyStatus(): Promise<LobbyStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.lobbyStatus();
      if (status.installed && status.version === LOBBY_SCRIPT_VERSION) return status;
      // 頁面重載過 → 開房腳本（與它記頻道清單的那層包裝）也跟著沒了，一起補。
      await adapter.installMatchRoom(MATCH_ROOM_TABLES).catch(() => "");
      return await adapter.installLobbyPatch();
    } catch {
      return null;
    }
  }

  /**
   * 把大廳補丁裝上去。**每次接上遊戲都會自己叫一次**，這支是給「重試」用的。
   *
   * ⚠ 跟隱藏地圖同一種東西：`evaluate` 裝的，**遊戲一重載就沒了**。
   */
  async #syncLobby(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    // ⚠ 開房腳本跟著一起裝：它在遊戲的 socket 類別上順路記下頻道清單（迪城要借
    // 亞城的 COST 檔位），而那份清單只在玩家經過頻道選單的那一刻出現 —— 等到按下
    // 快速比賽才裝就錯過了。接上遊戲、#reinstall 都會走這裡。
    try {
      await adapter.installMatchRoom(MATCH_ROOM_TABLES);
    } catch (err) {
      this.#log(`✗ 開房腳本注入失敗：${describe(err)}`);
    }
    try {
      const status = await adapter.installLobbyPatch();
      // ⚠ `buttonReady: false` 幾乎一定會發生（這時玩家還在標題畫面），
      // 那**不是錯誤** —— 腳本會自己盯著他進頻道。所以這裡不寫 log。
      if (!status.installed) this.#log(`· 大廳快速比賽還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 大廳快速比賽注入失敗：${describe(err)}`);
    }
  }

  /**
   * 好友面板左上角的贈送次數現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ 跟 `lobbyStatus()` 同一套：**頁面說「沒裝」或「不是這一版」就當場補裝**。
   * 這支是 `evaluate` 裝的，遊戲一重載就整份消失，而重載**不會**斷 CDP 連線。
   */
  async presentStatus(): Promise<PresentStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.presentStatus();
      if (status.installed && status.version === PRESENT_SCRIPT_VERSION) return status;
      return await adapter.installPresentPatch();
    } catch {
      return null;
    }
  }

  /**
   * 把贈送次數的補丁裝上去。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   *
   * ⚠ `mounted: false` 幾乎一定會發生（這時玩家還沒開贈送面板），那**不是
   * 錯誤** —— 腳本會自己盯著。所以那條路不寫 log。
   */
  async #syncPresent(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installPresentPatch();
      if (!status.installed) this.#log(`· 贈送次數還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 贈送次數注入失敗：${describe(err)}`);
    }
  }

  /**
   * 商店數量檔位現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ 跟 `presentStatus()` 同一套：頁面說「沒裝」或「不是這一版」就當場補裝。
   */
  async shopStatus(): Promise<ShopStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.shopStatus();
      if (status.installed && status.version === SHOP_SCRIPT_VERSION) return status;
      return await adapter.installShopPatch();
    } catch {
      return null;
    }
  }

  /**
   * 把商店數量檔位的補丁裝上去。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   *
   * ⚠ `active: false` 幾乎一定會發生（玩家沒開確認框），那**不是錯誤**。
   * `reason` 有東西才值得記 —— 那是「上限對帳不符，所以沒換」之類的。
   */
  async #syncShop(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installShopPatch();
      if (!status.installed) this.#log(`· 商店數量檔位還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 商店數量檔位注入失敗：${describe(err)}`);
    }
  }

  /**
   * 暗房預覽（已有的調暗、事件卡標持有數）。**每次接上遊戲與遊戲重載後都會
   * 自己叫一次。** `mounted: false` 只是玩家不在暗房，不是錯誤。
   */
  async #syncLot(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installLotPatch();
      if (!status.installed) this.#log(`· 暗房預覽還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 暗房預覽注入失敗：${describe(err)}`);
    }
  }

  /**
   * 直連捷徑列現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ 跟 `shopStatus()` 同一套：頁面說「沒裝」或「不是這一版」就當場補裝。
   */
  async navStatus(): Promise<NavStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.navStatus();
      if (status.installed && status.version === NAV_SCRIPT_VERSION) return status;
      return await adapter.installNavPatch();
    } catch {
      return null;
    }
  }

  /**
   * 把返回鈕左邊那四顆直連鈕裝上去。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   *
   * ⚠ 剛裝完 `ready` 幾乎一定是 `false`（貼圖還在抓）、`mounted` 常是 `null`
   * （玩家在大廳或戰鬥裡），都**不是錯誤**。腳本會自己盯著。
   */
  async #syncNav(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installNavPatch();
      if (!status.installed) this.#log(`· 直連捷徑還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 直連捷徑注入失敗：${describe(err)}`);
    }
  }

  /**
   * 玩家點了捷徑。成功講一句（玩家看得到自己沒經過大廳），失敗把原因印出來
   * —— 頁面那邊失敗只會把按鈕彈回亮的，沒有別的提示。
   */
  #onNav(report: NavReport): void {
    const to = describeScene(NAV_TARGET_SCENE[report.to]);
    if (report.ok) {
      this.#log(`· 直連：${describeScene(report.from)} → ${to}（沒經過大廳）`);
      return;
    }
    this.#log(`✗ 直連${to}沒走成：${report.reason ?? "原因不明"}（人還在原地，可以再點或走返回）`);
  }

  /**
   * 渦戰裡的投降鈕現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ 跟 `navStatus()` 同一套：頁面說「沒裝」或「不是這一版」就當場補裝。
   */
  async raidSurrenderStatus(): Promise<RaidSurrenderStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.raidSurrenderStatus();
      if (status.installed && status.version === RAID_SURRENDER_SCRIPT_VERSION) return status;
      return await adapter.installRaidSurrenderPatch(this.#battleSurrender);
    } catch {
      return null;
    }
  }

  /**
   * 投降的三個開關（迪城不確認、鈕放 MENU 外面、迪城對手投降直接到獎勵）。托盤從配置推進來。
   * 住在渦戰投降那支 —— 它是對戰 MENU 的唯一擁有者。
   */
  #battleSurrender: BattleSurrenderOptions = {
    dietNoConfirm: false,
    outside: false,
    dietWinSkip: false,
  };

  get battleSurrender(): BattleSurrenderOptions {
    return { ...this.#battleSurrender };
  }

  /** 換投降的開關。立刻推到頁面上（頁面沒裝或是舊版就整支補裝）。 */
  setBattleSurrender(options: BattleSurrenderOptions): void {
    this.#battleSurrender = { ...options };
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setRaidSurrenderOptions(this.#battleSurrender)
      .then((r) => (r === "not-installed" ? this.#syncRaidSurrender() : undefined))
      .catch(() => undefined);
  }

  /**
   * 把渦戰的投降鈕裝上去。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   *
   * ⚠ `mounted: false` 幾乎一定會發生（玩家不在渦戰裡），那**不是錯誤** ——
   * 腳本會自己盯著。所以那條路不寫 log。
   */
  async #syncRaidSurrender(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installRaidSurrenderPatch(this.#battleSurrender);
      if (!status.installed) this.#log(`· 渦戰投降鈕還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 渦戰投降鈕注入失敗：${describe(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // 卡面替換（MOD）
  // -------------------------------------------------------------------------

  /**
   * 換一份清單並立刻推到頁面（先拆再裝）。空清單 = 全部還原。
   * 沒接上遊戲時只是記著，接上時 `#syncCardArt()` 會裝。
   */
  setCardArt(entries: readonly CardArtEntry[]): void {
    this.#cardArt = entries.map((e) => ({ frame: e.frame, dataUrl: e.dataUrl }));
    void this.#syncCardArt();
  }

  async cardArtStatus(): Promise<CardArtStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.cardArtStatus();
      if (status.installed && status.version === CARD_ART_SCRIPT_VERSION) return status;
      if (this.#cardArt.length === 0) return status;
      return await adapter.installCardArtPatch(this.#cardArt);
    } catch {
      return null;
    }
  }

  /**
   * 把卡面替換裝上去。**每次接上遊戲、遊戲重載後、清單變了都會叫。**
   * 清單是空的就只拆不裝（玩家把圖全刪了也要看到卡面變回官方）。
   */
  async #syncCardArt(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      if (this.#cardArt.length === 0) {
        await adapter.uninstallCardArtPatch();
        return;
      }
      const status = await adapter.installCardArtPatch(this.#cardArt);
      if (!status.installed) this.#log(`· 卡面替換還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 卡面替換注入失敗：${describe(err)}`);
    }
  }

  #onCardArt(report: CardArtReport): void {
    if (report.applied > 0) this.#log(`✓ 卡面替換：換上 ${report.applied} 張`);
    for (const f of report.failed) this.#log(`⚠ 卡面替換：${f.frame} 沒換上 —— ${f.reason}`);
  }

  /**
   * 開機資料檔的防護。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   * 資料都在的話腳本自己就停了，所以沒補到東西不寫 log。
   */
  async #syncAssetGuard(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installAssetGuard();
      if (!status.installed) this.#log(`· 開機資料防護還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 開機資料防護注入失敗：${describe(err)}`);
    }
  }

  /**
   * 補抓到一支遊戲開機沒載成的資料檔。⚠ 已經建壞的畫面救不回來，要玩家
   * 離開再進一次 —— 不講的話玩家會以為補了還是壞的。
   */
  #onAssetRepair(report: AssetRepairReport): void {
    if (report.ok) {
      this.#log(
        `⟳ 遊戲開機時 ${report.key} 沒載成（伺服器回錯），已補抓回來；剛剛壞掉的畫面離開再進一次就好`,
      );
      return;
    }
    this.#log(
      `✗ 遊戲開機時 ${report.key} 沒載成，補抓也失敗：${report.reason ?? "原因不明"}（重載遊戲試試）`,
    );
  }

  /**
   * 官方請求逾時後把畫面鎖死的解鎖。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   */
  async #syncInputRescue(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installInputRescue();
      if (!status.installed) this.#log(`· 畫面解鎖還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 畫面解鎖注入失敗：${describe(err)}`);
    }
  }

  /** 牌組編輯的滾輪翻頁。**每次接上遊戲與遊戲重載後都會自己叫一次。** */
  async #syncEditWheel(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installEditWheel();
      if (!status.installed) this.#log(`· 滾輪翻頁還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 滾輪翻頁注入失敗：${describe(err)}`);
    }
  }

  // ── 牌譜 ──────────────────────────────────────────────────────────────

  #kifu: KifuRecorder | null = null;
  #kifuEnabled = true;
  #kifuModes: KifuRecordModes = { ...DEFAULT_KIFU_RECORD_MODES };

  #kifuRecorder(): KifuRecorder | null {
    const store = this.#options.kifuStore;
    if (store === undefined) return null;
    if (this.#kifu === null) {
      this.#kifu = new KifuRecorder({
        store,
        log: (line) => this.#log(line),
        ...(this.#options.onKifuSaved ? { onSaved: this.#options.onKifuSaved } : {}),
      });
      this.#kifu.setModes(this.#kifuModes);
    }
    return this.#kifu;
  }

  /**
   * 牌譜錄製。**每次接上遊戲與遊戲重載後都會自己叫一次**；關掉時拆掉（正在錄的那場先收尾存好）。
   */
  async #syncKifu(): Promise<void> {
    const adapter = this.#adapter;
    const rec = this.#kifuRecorder();
    if (adapter === null || rec === null) return;
    rec.resetSession();
    try {
      if (!this.#kifuEnabled) {
        await adapter.uninstallKifu();
        return;
      }
      const status = await adapter.installKifu();
      if (!status.installed) this.#log(`· 牌譜錄製還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 牌譜錄製注入失敗：${describe(err)}`);
    }
  }

  #onKifu(report: KifuReport): void {
    const adapter = this.#adapter;
    this.#kifuRecorder()?.handle(report, adapter === null ? null : kifuPageOf(adapter));
  }

  #cardCounter = true;
  /** 記牌面板底下的對手紀錄（托盤從牌譜整理好推進來）。 */
  #opponentHistory: Record<string, CardCountOpponent> = {};

  /** 換掉對手紀錄。接著遊戲的話當場推到面板上。 */
  setOpponentHistory(history: Record<string, CardCountOpponent>): void {
    this.#opponentHistory = history;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setCardCountHistory(history)
      .catch((err: unknown) => this.#log(`✗ 對手紀錄推不上去：${describe(err)}`));
  }

  /** 記牌面板開關（托盤「戰鬥 › 記牌」）。接著遊戲的話當場切。 */
  setCardCounter(on: boolean): void {
    this.#cardCounter = on;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setCardCountEnabled(on)
      .then((r) => (r === "not-installed" ? this.#syncCardCount() : undefined))
      .catch((err: unknown) => this.#log(`✗ 記牌面板切換失敗：${describe(err)}`));
  }

  /** 記牌面板。**每次接上遊戲與遊戲重載後都會自己叫一次**；公牌表從 @ulr/kifu 來。 */
  async #syncCardCount(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const decks: Record<string, readonly (readonly [string, number, string, number])[]> = {};
      for (const [stage, d] of Object.entries(PUBLIC_DECKS)) decks[stage] = d.cards;
      const status = await adapter.installCardCount(
        decks,
        this.#cardCounter,
        this.#opponentHistory,
      );
      if (!status.installed) this.#log(`· 記牌面板還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 記牌面板注入失敗：${describe(err)}`);
    }
  }

  #onCardCount(report: CardCountReport): void {
    this.#log(
      `· 地點 ${report.stage} 的公牌表跟實際抽到的牌對不上（${report.detail}）—— 可能改版換牌了，這一場不顯示記牌`,
    );
  }

  get cardCounter(): boolean {
    return this.#cardCounter;
  }

  /**
   * 在遊戲裡放一份牌譜（蓋在遊戲畫布上）。沒接上遊戲回 `"not-connected"`、戰鬥中回 `"in-battle"`。
   */
  async showKifuInGame(viewerSource: string, data: unknown): Promise<string> {
    const adapter = this.#adapter;
    if (adapter === null) return "not-connected";
    return await adapter.openKifuOverlay(viewerSource, data);
  }

  /** 哪些場要錄（托盤「戰鬥 › 牌譜」）。正在打的那場照開場時的設定。 */
  setKifuModes(modes: KifuRecordModes): void {
    this.#kifuModes = { ...modes };
    this.#kifu?.setModes(modes);
  }

  /** 托盤的開關。關掉時正在錄的那場會先收尾存好。 */
  async setKifuEnabled(enabled: boolean): Promise<void> {
    if (this.#kifuEnabled === enabled) return;
    this.#kifuEnabled = enabled;
    await this.#syncKifu();
  }

  /** 官方某個請求等不到伺服器回覆、把畫面鎖住了，已經解開。那個操作本身沒成功。 */
  #onInputRescue(report: InputRescueReport): void {
    if (report.kind === "battle-leftover") {
      this.#log(
        `⟳ 上一場對戰結束時官方沒收掉的畫面（${report.scenes.join("、")}）已經收掉 —— 不收的話貼圖卸掉後大廳會畫不完、看起來像卡住`,
      );
      return;
    }
    this.#log(
      `⟳ 遊戲的 ${report.event} 請求伺服器沒回、畫面被鎖住，已經解開（${report.scenes.join("、")}）；那個操作沒有成功，要的話再做一次`,
    );
  }

  /** 渦房的物品捷徑。托盤從配置推進來。 */
  #itemShortcut = false;
  /** 任務房的物品捷徑：水沙、通行證兩塊各自開關。同上。 */
  #questStack = false;
  #questPasses = false;
  /** 迪城：水捷徑、GEM UP 兩塊各自開關。同上。 */
  #dietStack = false;
  #gemUp = false;
  /** 獎勵遊戲的物品捷徑＋差距大時先用哪一種＋畫在哪。同上。 */
  #bonusItem = false;
  #bonusOrder: BonusItemOrder = DEFAULT_BONUS_ITEM_ORDER;
  #bonusPlace: BonusItemPlace = DEFAULT_BONUS_ITEM_PLACE;
  /** 獎勵遊戲的 High／Low 跟下一個卡片、得到卡片一起顯示。同上。 */
  #bonusHighLow = false;
  /** 獎勵遊戲跳過擲骰動畫。同上。 */
  #bonusFast = false;
  /** 獎勵遊戲用道具救起來之後快轉。同上。 */
  #bonusRescueFast = false;
  /** 獎勵遊戲結束後不看第二次結算。同上。 */
  #bonusSkipEnd = false;
  /** 獎勵遊戲自動爬星（開關＋勝場、敗場兩組目標）。同上。 */
  #bonusClimb: BonusClimbConfig = DEFAULT_BONUS_CLIMB;

  get itemShortcut(): boolean {
    return this.#itemShortcut;
  }

  get questItemShortcut(): { stack: boolean; passes: boolean } {
    return { stack: this.#questStack, passes: this.#questPasses };
  }

  get dietOverlay(): { stack: boolean; gemUp: boolean } {
    return { stack: this.#dietStack, gemUp: this.#gemUp };
  }

  /** 開關渦房的物品捷徑。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setItemShortcut(on: boolean): void {
    this.#itemShortcut = on;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setItemShortcut(on)
      .then((r) => (r === "not-installed" ? this.#syncItemPanel() : undefined))
      .catch(() => undefined);
  }

  /** 開關任務房捷徑的其中一塊（`stack` 水沙、`passes` 通行證）。同上。 */
  setQuestItemShortcut(part: QuestShortcutPart, on: boolean): void {
    if (part === "stack") this.#questStack = on;
    else this.#questPasses = on;
    this.#pushItemPanelPart(part, on);
  }

  /** 開關迪城的其中一塊（`dietStack` 水捷徑、`gemUp` GEM UP）。同上。 */
  setDietOverlay(part: DietPart, on: boolean): void {
    if (part === "dietStack") this.#dietStack = on;
    else this.#gemUp = on;
    this.#pushItemPanelPart(part, on);
  }

  get bonusItemShortcut(): { on: boolean; order: BonusItemOrder; place: BonusItemPlace } {
    return { on: this.#bonusItem, order: this.#bonusOrder, place: this.#bonusPlace };
  }

  /** 開關獎勵遊戲的物品捷徑。同上。 */
  setBonusItemShortcut(on: boolean): void {
    this.#bonusItem = on;
    this.#pushItemPanelPart("bonusItem", on);
  }

  get bonusHighLow(): boolean {
    return this.#bonusHighLow;
  }

  /** 開關獎勵遊戲的 High／Low 一起顯示。同上。 */
  setBonusHighLow(on: boolean): void {
    this.#bonusHighLow = on;
    this.#pushItemPanelPart("bonusHighLow", on);
  }

  get bonusFast(): boolean {
    return this.#bonusFast;
  }

  /** 開關獎勵遊戲跳過擲骰動畫。同上。 */
  setBonusFast(on: boolean): void {
    this.#bonusFast = on;
    this.#pushItemPanelPart("bonusFast", on);
  }

  get bonusRescueFast(): boolean {
    return this.#bonusRescueFast;
  }

  /** 開關獎勵遊戲用道具救起來之後快轉。同上。 */
  setBonusRescueFast(on: boolean): void {
    this.#bonusRescueFast = on;
    this.#pushItemPanelPart("bonusRescueFast", on);
  }

  get bonusSkipEnd(): boolean {
    return this.#bonusSkipEnd;
  }

  /** 開關獎勵遊戲結束後不看第二次結算。同上。 */
  setBonusSkipEnd(on: boolean): void {
    this.#bonusSkipEnd = on;
    this.#pushItemPanelPart("bonusSkipEnd", on);
  }

  /** 換獎勵遊戲差距大時先用哪一種道具。同上。 */
  setBonusItemOrder(order: BonusItemOrder): void {
    this.#bonusOrder = order;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setBonusItemOrder(order)
      .then((r) => (r === "not-installed" ? this.#syncItemPanel() : undefined))
      .catch(() => undefined);
  }

  /** 換獎勵遊戲的捷徑畫在哪（上方／蓋在使用物品上）。同上。 */
  setBonusItemPlace(place: BonusItemPlace): void {
    this.#bonusPlace = place;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setBonusItemPlace(place)
      .then((r) => (r === "not-installed" ? this.#syncItemPanel() : undefined))
      .catch(() => undefined);
  }

  get bonusClimb(): BonusClimbConfig {
    return this.#bonusClimb;
  }

  /** 換獎勵遊戲自動爬星的設定。同上。 */
  setBonusClimb(config: BonusClimbConfig): void {
    this.#bonusClimb = config;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setBonusClimb(config)
      .then((r) => (r === "not-installed" ? this.#syncItemPanel() : undefined))
      .catch(() => undefined);
  }

  #pushItemPanelPart(part: ItemPanelPart, on: boolean): void {
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setItemPanelPart(part, on)
      .then((r) => (r === "not-installed" ? this.#syncItemPanel() : undefined))
      .catch(() => undefined);
  }

  #itemPanelOptions(): ItemPanelPatchOptions {
    return {
      shortcut: this.#itemShortcut,
      questStack: this.#questStack,
      questPasses: this.#questPasses,
      dietStack: this.#dietStack,
      gemUp: this.#gemUp,
      bonusItem: this.#bonusItem,
      bonusOrder: this.#bonusOrder,
      bonusPlace: this.#bonusPlace,
      bonusHighLow: this.#bonusHighLow,
      bonusFast: this.#bonusFast,
      bonusRescueFast: this.#bonusRescueFast,
      bonusSkipEnd: this.#bonusSkipEnd,
      bonusClimb: this.#bonusClimb,
    };
  }

  /**
   * 物品欄那支現在在頁面上的狀態。沒接上遊戲時是 `null`。
   * 頁面說「沒裝」或「不是這一版」就當場補裝（跟 `raidViewStatus()` 同一套）。
   */
  async itemPanelStatus(): Promise<ItemPanelStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.itemPanelStatus();
      if (status.installed && status.version === ITEM_PANEL_SCRIPT_VERSION) return status;
      return await adapter.installItemPanelPatch(this.#itemPanelOptions());
    } catch {
      return null;
    }
  }

  /**
   * 物品欄（開窗不擋整個畫面、渦房／任務房排序、搜索框蓋在物品欄上）＋兩房的物品捷徑。
   * **每次接上遊戲與遊戲重載後都會自己叫一次。**
   */
  async #syncItemPanel(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installItemPanelPatch(this.#itemPanelOptions());
      if (!status.installed) this.#log(`· 物品欄還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 物品欄注入失敗：${describe(err)}`);
    }
  }

  /** 任務地圖的寶箱標註。托盤從配置推進來。 */
  #questTreasure = false;

  get questTreasure(): boolean {
    return this.#questTreasure;
  }

  /** 開關寶箱標註。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setQuestTreasure(on: boolean): void {
    this.#questTreasure = on;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setQuestTreasure(on)
      .then((r) => (r === "not-installed" ? this.#syncQuestTreasure() : undefined))
      .catch(() => undefined);
  }

  /** 寶箱面板／任務結束確認框：照官方、自動按 OK、不顯示。托盤從配置推進來。 */
  #questPanels: Record<QuestPanelPart, QuestPanelMode> = { reward: "show", end: "show" };

  get questPanels(): Readonly<Record<QuestPanelPart, QuestPanelMode>> {
    return this.#questPanels;
  }

  /** 換一組確認框的處理方式。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setQuestPanel(part: QuestPanelPart, mode: QuestPanelMode): void {
    this.#questPanels = { ...this.#questPanels, [part]: mode };
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setQuestPanel(part, mode)
      .then((r) => (r === "not-installed" ? this.#syncQuestTreasure() : undefined))
      .catch(() => undefined);
  }

  /** 任務打完怪物跳過結算。托盤從配置推進來。 */
  #questSkipResult = false;

  get questSkipResult(): boolean {
    return this.#questSkipResult;
  }

  setQuestSkipResult(on: boolean): void {
    this.#questSkipResult = on;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setQuestSkipResult(on)
      .then((r) => (r === "not-installed" ? this.#syncQuestTreasure() : undefined))
      .catch(() => undefined);
  }

  #questPatchPanels() {
    return { ...this.#questPanels, skipResult: this.#questSkipResult };
  }

  /** 寶箱標註那支現在在頁面上的狀態。沒接上遊戲時是 `null`；沒裝或舊版就當場補裝。 */
  async questTreasureStatus(): Promise<QuestTreasureStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.questTreasureStatus();
      if (status.installed && status.version === QUEST_TREASURE_SCRIPT_VERSION) return status;
      return await adapter.installQuestTreasurePatch(
        this.#questTreasure,
        summarizeQuestBonus(this.#questBonus),
        this.#questPatchPanels(),
      );
    } catch {
      return null;
    }
  }

  /** 寶箱標註（＋學 HighLow 開始星數、確認框）。**每次接上遊戲與遊戲重載後都會自己叫一次。** */
  async #syncQuestTreasure(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installQuestTreasurePatch(
        this.#questTreasure,
        summarizeQuestBonus(this.#questBonus),
        this.#questPatchPanels(),
      );
      if (!status.installed) this.#log(`· 寶箱標註還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 寶箱標註注入失敗：${describe(err)}`);
    }
  }

  // ---- HighLow 格的開始星數：邊玩邊學（見 @ulr/cdp-adapter 的 quest-bonus.ts） ----

  #questBonus: QuestBonusSample[] = [];
  #questBonusHandlers = new Set<(samples: QuestBonusSample[]) => void>();

  /** 托盤啟動時把硬碟上的樣本交進來。 */
  setQuestBonusSamples(samples: readonly QuestBonusSample[]): void {
    this.#questBonus = [...samples];
  }

  get questBonusSamples(): readonly QuestBonusSample[] {
    return this.#questBonus;
  }

  /** 學到一筆時通知托盤存檔。 */
  onQuestBonusChanged(handler: (samples: QuestBonusSample[]) => void): () => void {
    this.#questBonusHandlers.add(handler);
    return () => this.#questBonusHandlers.delete(handler);
  }

  #onQuestBonus(report: QuestBonusReport): void {
    const s = report.sample;
    this.#questBonus = appendQuestBonusSample(this.#questBonus, s);
    const stat = summarizeQuestBonus(this.#questBonus)[s.level];
    const range =
      stat === undefined ? "" : stat.min === stat.max ? `${stat.min}` : `${stat.min}～${stat.max}`;
    this.#log(
      `· 學到 HighLow Lv${s.level} 開始星數 ${s.step}（這一級目前 ${range}，共 ${stat?.n ?? 1} 筆）`,
    );
    for (const h of this.#questBonusHandlers) {
      try {
        h([...this.#questBonus]);
      } catch {
        // 存檔是托盤的事，不能擋住引擎
      }
    }
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter.setQuestBonusStats(summarizeQuestBonus(this.#questBonus)).catch(() => undefined);
  }

  /**
   * 玩家在渦戰按了投降。成功講一句（這一場送出去的攻擊照樣進帳，只是不看
   * 演出），失敗把原因印出來 —— 頁面那邊失敗只會把白旗彈回亮的。
   */
  #onRaidSurrender(report: RaidSurrenderReport): void {
    if (report.ok) {
      this.#log("· 渦戰投降：直接回渦房（已送出的攻擊照樣進帳，AP 不退）");
      return;
    }
    this.#log(`✗ 渦戰投降沒走成：${report.reason ?? "原因不明"}（人還在戰鬥裡，可以再點）`);
  }

  /**
   * 渦房的獎勵標記現在在頁面上的狀態。沒接上遊戲時是 `null`。
   *
   * ⚠ 跟 `navStatus()` 同一套：頁面說「沒裝」或「不是這一版」就當場補裝。
   */
  async raidViewStatus(): Promise<RaidViewStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.raidViewStatus();
      if (status.installed && status.version === RAID_VIEW_SCRIPT_VERSION) return status;
      return await adapter.installRaidViewPatch(
        this.#raidPublic,
        this.#raidAutoDelete,
        this.#teamsForPage(),
        this.#raidLearned,
        this.#raidHistoryButton,
        this.#raidDiscover,
      );
    } catch {
      return null;
    }
  }

  /**
   * 把渦房的獎勵標記裝上去。**每次接上遊戲與遊戲重載後都會自己叫一次。**
   * 上一次拉到的公開渦表一起帶下去，重載後 SUPPORT 清單才不會空一段時間。
   */
  async #syncRaidView(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const teams = this.#teamsForPage();
      const status = await adapter.installRaidViewPatch(
        this.#raidPublic,
        this.#raidAutoDelete,
        teams,
        this.#raidLearned,
        this.#raidHistoryButton,
        this.#raidDiscover,
      );
      this.#raidTeamsPushed = JSON.stringify(teams);
      if (!status.installed) this.#log(`· 渦房獎勵標記還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 渦房獎勵標記注入失敗：${describe(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // 渦擊破結算的 OK 面板
  // -------------------------------------------------------------------------

  get raidRewardMode(): RaidRewardMode {
    return this.#raidRewardMode;
  }

  /** 換模式。**立刻生效**（頁面上只是改一個旗標），不必重載。 */
  setRaidRewardMode(mode: RaidRewardMode): void {
    this.#raidRewardMode = mode;
    void this.#pushRaidRewardMode();
  }

  /** 玩家在遊戲裡的摘要面板上切了模式時通知托盤（要存進配置）。 */
  onRaidRewardModeChanged(handler: (mode: RaidRewardMode) => void): () => void {
    this.#raidRewardModeHandlers.add(handler);
    return () => this.#raidRewardModeHandlers.delete(handler);
  }

  async raidRewardStatus(): Promise<RaidRewardStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.raidRewardStatus();
      if (status.installed && status.version === RAID_REWARD_SCRIPT_VERSION) return status;
      return await adapter.installRaidRewardPatch(this.#raidRewardMode);
    } catch {
      return null;
    }
  }

  async #syncRaidReward(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installRaidRewardPatch(this.#raidRewardMode);
      if (!status.installed) this.#log(`· 渦結算面板還沒裝上：${status.reason ?? "原因不明"}`);
      else if (status.reason !== null) this.#log(`⚠ 渦結算面板裝上了但掛不上：${status.reason}`);
    } catch (err) {
      this.#log(`✗ 渦結算面板注入失敗：${describe(err)}`);
    }
  }

  async #pushRaidRewardMode(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const r = await adapter.setRaidRewardMode(this.#raidRewardMode);
      if (r === "not-installed") await this.#syncRaidReward();
    } catch {
      // 連線正在死；重連會整支重裝。
    }
  }

  /** 伺服器推了結算：不管哪個模式都記一行，玩家關掉通知後還查得到拿了什麼。 */
  #onRaidReward(report: RaidRewardReport): void {
    for (const e of report.entries) {
      const got = [
        ...e.rewards.founder,
        ...e.rewards.participate,
        ...e.rewards.defeat,
        ...e.rewards.rank,
      ].join("、");
      const rank = e.rank === null ? "" : `第 ${e.rank} 名`;
      const dmg = e.dmg === null ? "" : `${e.dmg.toLocaleString()} pts`;
      this.#log(
        `· 渦擊破 ${e.prf} ${e.boss}：${[rank, dmg].filter((x) => x !== "").join("・")}${got === "" ? "" : `，獲得 ${got}`}` +
          (e.received === false ? "（⚠ 官方回報「領了」失敗，下次進渦房會再列一次）" : ""),
      );
    }
    if (report.failed !== undefined && report.failed > 0) {
      this.#log(`⚠ 收到 ${report.failed} 個渦的結算，但插件整理內容失敗（獎勵照樣領了）`);
    }
    this.#settleRaidOutcomes(report);
  }

  // -------------------------------------------------------------------------
  // 畫面設定：解析度／畫面大小／全螢幕 ＋ Option 的 plugin 分頁
  // -------------------------------------------------------------------------

  get display(): DisplayState {
    return this.#display;
  }

  /** 換設定。**立刻生效**（頁面自己重畫），不必重載。 */
  setDisplay(state: DisplayState): void {
    this.#display = { ...state };
    void this.#pushDisplay();
  }

  /** 玩家在 Option 的 plugin 分頁改了設定時通知托盤（要存進配置）。 */
  onDisplayChanged(handler: (state: DisplayState) => void): () => void {
    this.#displayHandlers.add(handler);
    return () => this.#displayHandlers.delete(handler);
  }

  async displayStatus(): Promise<DisplayStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      const status = await adapter.displayStatus();
      if (status.installed && status.version === DISPLAY_SCRIPT_VERSION) return status;
      return await adapter.installDisplayPatch(this.#display);
    } catch {
      return null;
    }
  }

  async #syncDisplay(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const status = await adapter.installDisplayPatch(this.#display);
      if (!status.installed) this.#log(`· 畫面設定還沒裝上：${status.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 畫面設定注入失敗：${describe(err)}`);
    }
    await this.#applyShellDisplay();
  }

  async #pushDisplay(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const r = await adapter.setDisplayState(this.#display);
      if (r === "not-installed") {
        await this.#syncDisplay();
        return;
      }
    } catch {
      // 連線正在死；重連會整支重裝。
      return;
    }
    await this.#applyShellDisplay();
  }

  /**
   * 桌面版（遊戲在外殼的 iframe 裡）：畫面大小與全螢幕由這裡對外殼下，iframe
   * 裡的腳本摸不到外殼。見 `shell-display.ts`。
   */
  async #applyShellDisplay(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null || !adapter.hasShell) return;
    try {
      const r = await adapter.applyShellDisplay(this.#display);
      if (r !== null && r.reason !== null) this.#log(`· 畫面大小沒套上：${r.reason}`);
    } catch (err) {
      this.#log(`✗ 畫面大小調不動：${describe(err)}`);
    }
  }

  /**
   * 頁面進了 HTML 全螢幕。桌面版的視窗是 `resizable: false`，全螢幕只會去框
   * 不會變大 —— 由這裡用 Win32 推成整個螢幕（`window-fill.ts`）。退出不必管，
   * Electron 自己還原。
   */
  async #onDisplayFullscreen(report: DisplayFullscreenReport): Promise<void> {
    if (!report.active || report.host !== "desktop") return;
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const r = await adapter.fillGameWindow();
      if (r.ok) {
        const [l, t, rr, b] = r.rect ?? [0, 0, 0, 0];
        this.#log(`· 全螢幕：視窗已推成 ${rr - l}×${b - t}`);
      } else {
        this.#log(`✗ 全螢幕推不滿：${r.reason ?? "原因不明"}（工作列可能還露著）`);
      }
    } catch (err) {
      this.#log(`✗ 全螢幕推不滿：${describe(err)}`);
    }
  }

  /**
   * 網頁版換了畫面大小（或剛裝上）：把瀏覽器視窗調成剛好裝下畫面。頁面自己的
   * `resizeTo` 對一般分頁無效，見 `browser-window.ts`。
   */
  async #onDisplayWindow(report: DisplayWindowReport): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const r = await adapter.resizeBrowserWindow(report);
      if (!r.ok) this.#log(`· 瀏覽器視窗沒調：${r.reason ?? "原因不明"}`);
    } catch (err) {
      this.#log(`✗ 瀏覽器視窗調不動：${describe(err)}`);
    }
  }

  #onDisplaySettings(report: DisplaySettingsReport): void {
    this.#display = { render: report.render, size: report.size };
    for (const h of this.#displayHandlers) {
      try {
        h(this.#display);
      } catch {
        // UI 那邊的事，不能擋住引擎
      }
    }
    // 桌面版：頁面自己調不到外殼，由這裡轉過去。回報也可能是外殼發的（Esc 退出
    // 全螢幕），那時要推回頁面讓 Option 分頁跟上 —— 兩邊都已經是這個值時是空轉。
    if (this.#adapter?.hasShell === true) void this.#pushDisplay();
  }

  #onRaidRewardMode(report: RaidRewardModeReport): void {
    this.#raidRewardMode = report.mode;
    for (const h of this.#raidRewardModeHandlers) {
      try {
        h(report.mode);
      } catch {
        // UI 那邊的事，不能擋住引擎
      }
    }
  }

  /** 上一次合併好的公開渦表（渦碼 → TL／狀態）：ulgg ＋ 插件互傳。 */
  #raidPublic: RaidPublicMap = {};
  #raidPublicTimer: ReturnType<typeof setInterval> | null = null;
  #raidPublicBusy = false;
  /** 公開渦通知（raid-feed）：讀公開渦表、順手傳 SUPPORT 與自己清單。見 docs/raid-feed.md。 */
  #raidFeed = new RaidFeedSync();
  /** 自己剛公開的渦在等（RAID_PUBLISH_HOLD_MS、確定沒被刪）：等完再傳一次的計時器。 */
  #raidFeedHoldTimer: ReturnType<typeof setTimeout> | null = null;

  /** 有公開在等的話，等到時間再叫一次當下上傳（人可能已經離開渦房，30 秒那一輪不會跑）。 */
  #scheduleHeldPublish(heldUntil: number | null): void {
    if (heldUntil === null) return;
    if (this.#raidFeedHoldTimer !== null) clearTimeout(this.#raidFeedHoldTimer);
    this.#raidFeedHoldTimer = setTimeout(
      () => {
        this.#raidFeedHoldTimer = null;
        // 剛好有一輪在跑（它讀到的可能是等完之前的樣子）：晚一點再來
        if (this.#raidFeedNowBusy || this.#raidPublicBusy) this.#scheduleHeldPublish(Date.now());
        else void this.#pushRaidFeedNow();
      },
      Math.max(0, heldUntil - Date.now()) + 1_000,
    );
    this.#raidFeedHoldTimer.unref?.();
  }
  /** 這一輪公開的結果寫進記錄。⚠ 只寫渦名，渦碼不能進記錄。 */
  #logPublishOutcome(r: { dropped: readonly string[]; sharedCodes: readonly string[] }): void {
    for (const n of r.dropped)
      this.#log(`· 公開渦通知：${n || "（沒有名字）"} 公開後被刪掉了，不發 Discord`);
    for (const n of r.sharedCodes)
      this.#log(
        `· 公開渦通知：${n || "（沒有名字）"} 的渦碼交給機器人了（Discord 約 30 秒後出現）`,
      );
  }
  /** 自動刪除死渦的設定。托盤從配置推進來；玩家在遊戲裡切了也會回寫。 */
  #raidAutoDelete: RaidAutoDeleteSetting = { ...DEFAULT_RAID_AUTO_DELETE };
  #raidAutoDeleteHandlers = new Set<(setting: RaidAutoDeleteSetting) => void>();

  get raidAutoDelete(): RaidAutoDeleteSetting {
    return { ...this.#raidAutoDelete };
  }

  /** 換設定。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setRaidAutoDelete(setting: RaidAutoDeleteSetting): void {
    this.#raidAutoDelete = { enabled: setting.enabled, prompt: setting.prompt };
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setRaidAutoDelete(this.#raidAutoDelete)
      .then((r) => (r === "not-installed" ? this.#syncRaidView() : undefined))
      .catch(() => undefined);
  }

  /** 玩家在遊戲裡的死渦面板上切了設定時通知托盤（要存進配置）。 */
  onRaidAutoDeleteChanged(handler: (setting: RaidAutoDeleteSetting) => void): () => void {
    this.#raidAutoDeleteHandlers.add(handler);
    return () => this.#raidAutoDeleteHandlers.delete(handler);
  }

  #onRaidAutoDeleteSetting(setting: RaidAutoDeleteSetting): void {
    this.#raidAutoDelete = { enabled: setting.enabled, prompt: setting.prompt };
    for (const h of this.#raidAutoDeleteHandlers) {
      try {
        h({ ...this.#raidAutoDelete });
      } catch {
        // UI 那邊的事，不能擋住引擎
      }
    }
  }

  /** 渦房更新鈕左邊的「History」要不要畫。托盤從配置推進來。 */
  #raidHistoryButton = true;

  /** 換設定。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setRaidHistoryButton(on: boolean): void {
    this.#raidHistoryButton = on;
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setRaidHistoryButton(on)
      .then((r) => (r === "not-installed" ? this.#syncRaidView() : undefined))
      .catch(() => undefined);
  }

  /** 發現渦之後自動做的事（跳過開場；BOSS×碎片規則：公開／僅限好友／刪除）。托盤從配置推進來。 */
  #raidDiscover: RaidDiscoverSetting = { ...DEFAULT_RAID_DISCOVER };

  /** 換設定。立刻推到頁面上（頁面沒裝就整支補裝）。 */
  setRaidDiscover(setting: RaidDiscoverSetting): void {
    this.#raidDiscover = { skipOpening: setting.skipOpening, rules: { ...setting.rules } };
    const adapter = this.#adapter;
    if (adapter === null) return;
    void adapter
      .setRaidDiscover(this.#raidDiscover)
      .then((r) => (r === "not-installed" ? this.#syncRaidView() : undefined))
      .catch(() => undefined);
  }

  #onRaidDiscover(report: RaidDiscoverReport): void {
    const frag =
      report.fragment === null || report.fragment === "any"
        ? ""
        : `（${FRAGMENT_BY_KEY.get(report.fragment as RaidFragment)?.short ?? report.fragment}）`;
    const who = `${report.name}${frag}`;
    const skipped = report.skipped ? "，開場跳過" : "";
    const what =
      report.action === "public"
        ? "公開（無限制）送出"
        : report.action === "friends"
          ? "僅限好友送出"
          : report.action === "discord"
            ? "設成無限制、渦碼等 1 分鐘後發 Discord"
            : report.action === "delete"
              ? "刪除"
              : "不動";
    if (report.action === "keep" && !report.ok) {
      this.#log(`· 發現渦：${who} 沒動 —— ${report.reason ?? "原因不明"}${skipped}`);
    } else if (report.ok) {
      this.#log(`· 發現渦：${who} 照規則${what}${skipped}`);
      // 上傳跟著渦通報（互傳）開關：關著的話碼不會出去
      if (report.action === "discord" && !this.#raidShare) {
        this.#log("⚠ 渦通報關著（渦 › 渦通報），渦碼不會發到 Discord");
      }
    } else {
      this.#log(`✗ 發現渦：${who} 沒有${what}成：${report.reason ?? "原因不明"}`);
    }
  }

  // ---- 今天有幾個渦沒拿到獎勵（見 raid-track.ts） ---------------------------

  /** 打過／看過的渦與結果，加上道具對帳（托盤從硬碟讀進來、每變一次回寫）。 */
  #raidOutcomes: RaidOutcomeRecord[] = [];
  #itemLedger: ItemLedger = emptyLedger();
  #raidOutcomesHandlers = new Set<(state: RaidOutcomeState) => void>();
  /** 還在等結算、清單上卻不見了的渦：第一次發現不見的時刻（等一下結算再判定） */
  #raidGoneSince = new Map<string, number>();

  /** 托盤啟動時把硬碟上的紀錄交進來。超過上限的丟最舊的。 */
  setRaidOutcomeState(state: RaidOutcomeState): void {
    this.#raidOutcomes = pruneOutcomes(state.outcomes);
    this.#itemLedger = state.ledger;
  }

  /** 紀錄變了時通知托盤存檔。 */
  onRaidOutcomesChanged(handler: (state: RaidOutcomeState) => void): () => void {
    this.#raidOutcomesHandlers.add(handler);
    return () => this.#raidOutcomesHandlers.delete(handler);
  }

  /** 本機時區今天結束的渦：拿到／有分沒拿到／本來就沒份，加上還在等的。 */
  get raidOutcomeToday(): RaidOutcomeTally {
    return tallyToday(this.#raidOutcomes, Date.now());
  }

  #onRaidTrack(report: RaidTrackReport): void {
    const now = Date.now();
    const next = upsertOutcome(this.#raidOutcomes, report, now, this.#raidBattles);
    const rec = next.find((x) => x.key === outcomeKey(report.found, report.name));
    this.#log(formatRaidTrack(report) + (rec ? formatOutcomeDetail(rec) : ""));
    this.#raidOutcomes = next;
    this.#log(formatRaidTally(tallyToday(this.#raidOutcomes, now)));
    this.#saveRaidOutcomes();
  }

  /**
   * 玩家按了渦房的 History：把紀錄整理成清單（拿到的＋有分卻沒拿到的，新的在前），
   * 交給頁面的歷史面板畫。不跟伺服器要任何東西。
   */
  async #showRaidHistory(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const rows = historyRows(this.#raidOutcomes);
      let r = await adapter.showRaidHistory(rows);
      if (r === "not-installed") {
        await this.#syncRaidReward();
        r = await adapter.showRaidHistory(rows);
      }
      // busy＝結算正在演、open＝面板已經開著：都是玩家看得到的狀況，不必記
      if (r !== "ok" && r !== "busy" && r !== "open") {
        this.#log(`⚠ 渦的歷史獎勵面板開不起來：${r}`);
      }
    } catch (err) {
      this.#log(`✗ 渦的歷史獎勵面板開不起來：${describe(err)}`);
    }
  }

  /** 結算到了：對回渦（還在等的、判成沒拿到的都翻成拿到），列的東西記進對帳。 */
  #settleRaidOutcomes(report: RaidRewardReport): void {
    const now = Date.now();
    const { records, changed } = settleOutcomes(this.#raidOutcomes, report.entries, now);
    this.#itemLedger = ledgerExpect(this.#itemLedger, report.entries);
    this.#raidOutcomes = records;
    if (changed > 0) this.#log(formatRaidTally(tallyToday(this.#raidOutcomes, now)));
    this.#saveRaidOutcomes();
  }

  /** 打了一場：記一筆等結算（離線、托盤重開都在） */
  #outcomeBattle(record: RaidBattleRecord): void {
    const now = Date.now();
    this.#raidOutcomes = addBattle(this.#raidOutcomes, this.#raidBattles, record, now);
    this.#saveRaidOutcomes();
  }

  /** 人在渦房時讀到的清單：補資料；打過的渦不見了又等不到結算就判定。 */
  #outcomeSnapshot(rows: readonly RaidSnapshotRow[], listed: boolean): void {
    const now = Date.now();
    const { records, decided } = applySnapshot(
      this.#raidOutcomes,
      rows,
      listed,
      this.#raidGoneSince,
      now,
    );
    // 30 秒一輪：沒變就不寫檔
    const changed = JSON.stringify(records) !== JSON.stringify(this.#raidOutcomes);
    this.#raidOutcomes = records;
    for (const x of decided) this.#log(formatVanished(x) + formatOutcomeDetail(x));
    if (decided.length > 0) this.#log(formatRaidTally(tallyToday(this.#raidOutcomes, now)));
    if (changed) this.#saveRaidOutcomes();
  }

  /** 官方重讀了道具清單：變多的記一行；碎片、渦幣、抽獎券、異化礦材跟結算列的對帳。 */
  #onRaidItemDelta(report: RaidItemDeltaReport): void {
    // 托盤的庫存快取（牌組庫拿來判「手上有沒有這張」）跟著作廢 —— 合成、拿卡都會走到這裡。
    // ⚠ 不管 changes 有沒有東西都要通知：changes 只列變多的，合成用掉的不列。
    if (report.initial !== true) {
      for (const h of this.#inventoryRereadHandlers) {
        try {
          h(report.registry);
        } catch {
          // 托盤那邊出事不能擋住這裡的記帳
        }
      }
    }
    if (report.changes.length > 0) {
      const up = report.changes.map(
        (c) => `${c.name} +${c.after - c.before}（${c.before}→${c.after}）`,
      );
      this.#log(`· 道具增加（${report.registry}）：${up.join("、")}`);
    }
    if (report.levels === undefined) return;
    const { ledger, lines } = ledgerLevels(
      this.#itemLedger,
      report.registry,
      report.levels,
      report.names ?? {},
      Date.now(),
    );
    this.#itemLedger = ledger;
    for (const line of formatLedger(report.registry, lines)) this.#log(line);
    this.#saveRaidOutcomes();
  }

  #saveRaidOutcomes(): void {
    // 每條會多一筆的路都經過這裡：滿了就丟最舊的
    this.#raidOutcomes = pruneOutcomes(this.#raidOutcomes);
    const state: RaidOutcomeState = { outcomes: [...this.#raidOutcomes], ledger: this.#itemLedger };
    for (const h of this.#raidOutcomesHandlers) {
      try {
        h(state);
      } catch {
        // 存檔是托盤的事，不能擋住引擎
      }
    }
  }

  #onRaidAutoDelete(report: RaidAutoDeleteReport): void {
    const why = report.reason === "no-reward" ? "沒有自己的份" : "自己有份，結算收到了才刪";
    this.#log(`· 自動刪除死渦：${report.name}（發現者 ${report.founder}，${why}）`);
  }

  /** 插件互傳開不開（上傳自己的渦＋查別人傳的）。托盤從配置推進來。 */
  #raidShare = true;
  /** SUPPORT 清單上最近看到的渦碼。拿去看板查。只留最近的 200 個。 */
  #raidCodes = new Set<string>();
  #raidPublicLastAt = 0;

  get raidShare(): boolean {
    return this.#raidShare;
  }

  /** 開關插件互傳。關掉就只剩 ulgg。 */
  setRaidShare(on: boolean): void {
    if (this.#raidShare && this.#raidTeamShare && !on) this.#raidTeamsRetract = true;
    this.#raidShare = on;
  }

  // ---- 打渦隊伍（見 raid-teams.ts） ----------------------------------------

  /** 分享自己打渦用的隊伍。預設開；要互傳也開著才真的傳。 */
  #raidTeamShare = true;
  /** 自己打過的每一場（托盤從硬碟讀進來、每多一場回寫）。 */
  #raidBattles: RaidBattleRecord[] = [];
  #raidBattlesHandlers = new Set<(records: RaidBattleRecord[]) => void>();
  /** 上一次從看板查到的別人的隊伍。 */
  #raidTeamsCloud: RaidTeamsMap = {};
  /** 上一次推到頁面的那份（JSON），一樣就不重推。 */
  #raidTeamsPushed = "";
  /** 分享剛從開變關：下一輪對看板送一次空的，把自己的隊伍撤掉。 */
  #raidTeamsRetract = false;

  get raidTeamShare(): boolean {
    return this.#raidTeamShare;
  }

  setRaidTeamShare(on: boolean): void {
    if (this.#raidShare && this.#raidTeamShare && !on) this.#raidTeamsRetract = true;
    this.#raidTeamShare = on;
  }

  /** 托盤啟動時把硬碟上的紀錄交進來。過期的當場丟掉。 */
  setRaidBattles(records: readonly RaidBattleRecord[]): void {
    this.#raidBattles = pruneBattles(records, Date.now());
  }

  /** 紀錄變了（多一場）時通知托盤存檔。 */
  onRaidBattlesChanged(handler: (records: RaidBattleRecord[]) => void): () => void {
    this.#raidBattlesHandlers.add(handler);
    return () => this.#raidBattlesHandlers.delete(handler);
  }

  #onRaidBattle(record: RaidBattleRecord): void {
    const { records, updated } = upsertBattle(this.#raidBattles, record);
    this.#raidBattles = pruneBattles(records, Date.now());
    const chara = record.deck.chara.filter((c) => c !== null).join("/");
    const score = `傷害 ${record.damage.toLocaleString()}、分數 ${record.points.toLocaleString()}`;
    this.#log(
      updated
        ? `· 打渦那一場後來又進帳：${score}`
        : `· 打渦一場：${record.turns} 回合、${record.ap} AP、${score}（${chara}）`,
    );
    for (const h of this.#raidBattlesHandlers) {
      try {
        h([...this.#raidBattles]);
      } catch {
        // 存檔是托盤的事，不能擋住引擎
      }
    }
    this.#outcomeBattle(record);
    // 自己的那一場馬上看得到，不等下一輪雲端
    void this.#pushRaidTeams();
  }

  // ---- 渦獎勵表：邊打邊學（見 @ulr/cdp-adapter 的 raid-learned.ts） -------------

  /** 學到的渦獎勵表（托盤從硬碟讀進來、每學到一次回寫）。 */
  #raidLearned: RaidLearnedTable = {};
  /** 每一次結算的原料（找規則用），跟表存在同一個檔 */
  #raidLearnLog: RaidLearnSample[] = [];
  #raidLearnedHandlers = new Set<(table: RaidLearnedTable, log: RaidLearnSample[]) => void>();

  /** 托盤啟動時把硬碟上的表交進來。 */
  setRaidLearned(table: RaidLearnedTable, log: readonly RaidLearnSample[] = []): void {
    // 用 log 重算：規則改過的話（例如 category 不再算對不上），舊檔上的表當場跟著變對
    this.#raidLearned = rebuildLearned(table, log);
    this.#raidLearnLog = [...log];
  }

  /** 表變了（學到一次）時通知托盤存檔。 */
  onRaidLearnedChanged(
    handler: (table: RaidLearnedTable, log: RaidLearnSample[]) => void,
  ): () => void {
    this.#raidLearnedHandlers.add(handler);
    return () => this.#raidLearnedHandlers.delete(handler);
  }

  #onRaidLearn(report: RaidLearnReport): void {
    const { table, entry, conflict, isNew } = mergeLearned(this.#raidLearned, report.sample);
    this.#raidLearned = table;
    this.#raidLearnLog = appendLearnLog(this.#raidLearnLog, report.sample);
    const what = describeLearned(entry);
    if (conflict) this.#log(`⚠ 渦獎勵對不上之前學的（${entry.key}），改用這次的：${what}`);
    else
      this.#log(
        `· ${isNew ? "學到" : "再次確認"}渦獎勵 Lv.${entry.level} ${entry.name}（★${entry.rarity}・區塊 ${entry.mapIndex}・ulgg stage ${report.sample.stage ?? "?"}）：${what}`,
      );
    for (const h of this.#raidLearnedHandlers) {
      try {
        h({ ...this.#raidLearned }, [...this.#raidLearnLog]);
      } catch {
        // 存檔是托盤的事，不能擋住引擎
      }
    }
    void this.#pushRaidLearned();
  }

  async #pushRaidLearned(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      await adapter.setRaidViewLearned(this.#raidLearned);
    } catch {
      // 頁面正在重載；重裝時會整份帶下去
    }
  }

  #teamsForPage(): RaidTeamsMap {
    return mergeTeamsMaps(this.#raidTeamsCloud, localTeamsMap(this.#raidBattles));
  }

  async #pushRaidTeams(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    const teams = this.#teamsForPage();
    const json = JSON.stringify(teams);
    if (json === this.#raidTeamsPushed) return;
    try {
      const r = await adapter.setRaidViewTeams(teams);
      if (r === "ok") this.#raidTeamsPushed = json;
    } catch {
      // 頁面正在重載；下一輪再推
    }
  }

  /** 頁面回報 SUPPORT 清單的渦碼：記下來，並提早查一次（離上次超過 5 秒才查）。 */
  #onRaidCodes(codes: readonly string[]): void {
    for (const c of codes) {
      this.#raidCodes.delete(c);
      this.#raidCodes.add(c);
    }
    while (this.#raidCodes.size > 200) {
      const first = this.#raidCodes.values().next().value;
      if (first === undefined) break;
      this.#raidCodes.delete(first);
    }
    if (Date.now() - this.#raidPublicLastAt > 5_000) void this.#refreshRaidPublic();
  }

  #startRaidPublicPoll(): void {
    if (this.#raidPublicTimer !== null) return;
    this.#raidPublicTimer = setInterval(
      () => void this.#refreshRaidPublic(),
      RAID_PUBLIC_REFRESH_MS,
    );
    // ⚠ Node 端的計時器不該讓程式活著（跟加速續約那顆一樣）。
    this.#raidPublicTimer.unref?.();
    void this.#refreshRaidPublic();
  }

  #stopRaidPublicPoll(): void {
    if (this.#ulggRetry !== null) clearTimeout(this.#ulggRetry);
    this.#ulggRetry = null;
    if (this.#raidPublicTimer === null) return;
    clearInterval(this.#raidPublicTimer);
    this.#raidPublicTimer = null;
  }

  /**
   * 只在玩家人在渦房時去問 —— 不在渦房拉了也沒人看。
   *
   * ulgg 與插件互傳**兩邊都問**，同一個渦取觀測時間比較新的（`mergePublicMaps`）：
   * ulgg 掛了就只剩互傳的，互傳沒人傳就只剩 ulgg 的（玩家 2026-09-13：網站當主力、
   * 網站掛點時靠插件玩家互傳）。開著互傳時也順手把自己清單上的渦傳上去。
   *
   * 兩邊都拿不到（空表）就**不推**，頁面留著上一份。
   */
  async #refreshRaidPublic(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null || this.#raidPublicBusy) return;
    this.#raidPublicBusy = true;
    this.#raidPublicLastAt = Date.now();
    try {
      const status = await adapter.raidViewStatus();
      if (!status.installed || !status.inRaid) return;
      const share = this.#raidShare;
      // 頁面記憶體裡的清單（不送請求）：記結算用，互傳開著時也拿去傳（發現者＋到期時刻當鍵）
      const snap = await adapter.raidViewSnapshotListed();
      this.#outcomeSnapshot(snap.rows, snap.listed);
      const mine = share ? snap.rows : [];
      // SUPPORT 清單是玩家自己打開時客戶端拿到的（不送請求）；上傳跟著互傳開關，讀不受影響
      const support = await adapter.raidSupportSnapshot();
      const published = await adapter.raidPublishedSnapshot();
      const [ulgg, synced, feed] = await Promise.all([
        fetchObservedRaids(),
        mine.length > 0 ? syncSharedRaids(mine) : Promise.resolve({ map: {}, uploaded: 0 }),
        this.#raidFeed.sync(support, snap.rows, share, published),
      ]);
      this.#scheduleHeldPublish(feed.heldUntil);
      this.#logPublishOutcome(feed);
      if (feed.support > 0 || feed.own > 0) {
        this.#log(`· 公開渦通知：傳 SUPPORT ${feed.support} 個、補 ★／stage ${feed.own} 個`);
      }
      const shared = synced.map;
      if (share) await this.#reportStagesToUlgg(mine, ulgg);
      this.#raidBattles = pruneBattles(this.#raidBattles, Date.now());
      if (this.#raidTeamsRetract && this.#raidBattles.length > 0) {
        // 關掉分享的那一刻：送一次空的把看板上自己的隊伍撤掉
        await uploadRaidTeams(await buildTeamUploads(this.#raidBattles, true));
      }
      this.#raidTeamsRetract = false;
      if (share) {
        if (this.#raidTeamShare && this.#raidBattles.length > 0) {
          await uploadRaidTeams(await buildTeamUploads(this.#raidBattles));
        }
        // 查的是自己渦清單上的渦（排行榜看得到名字的那些）
        this.#raidTeamsCloud = mine.length > 0 ? await lookupRaidTeams(mine) : {};
      } else {
        this.#raidTeamsCloud = {};
      }
      await this.#pushRaidTeams();
      const map = mergePublicMaps(mergePublicMaps(ulgg, shared), feed.map);
      if (Object.keys(map).length === 0) return;
      this.#raidPublic = map;
      await adapter.setRaidViewPublic(map);
    } catch {
      // 連線正在死或頁面正在重載；下一輪再說。
    } finally {
      this.#raidPublicBusy = false;
    }
  }

  #raidFeedNowBusy = false;

  /**
   * 玩家剛做了什麼（按 SUPPORT 拿到公開清單、開打記下 stage／BOSS 狀態）：馬上傳給公開渦通知
   * （raid-feed），不等 30 秒那一輪 —— 那一輪只在人在渦房時跑、戰鬥中不跑，等打完回來，
   * 開場看到的狀態多半已經過期。戰鬥中也照讀記憶體裡的清單（見 RAID_VIEW_SNAPSHOT_EXPRESSION）。
   */
  async #pushRaidFeedNow(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null || !this.#raidShare || this.#raidFeedNowBusy) return;
    this.#raidFeedNowBusy = true;
    try {
      const support = await adapter.raidSupportSnapshot();
      const published = await adapter.raidPublishedSnapshot();
      const r = await this.#raidFeed.sync(
        support,
        await adapter.raidViewSnapshot(),
        true,
        published,
      );
      this.#scheduleHeldPublish(r.heldUntil);
      this.#logPublishOutcome(r);
      if (r.support > 0 || r.own > 0) {
        this.#log(
          `· 公開渦通知（當下）：傳 SUPPORT ${r.support} 個、補 ★／stage／狀態 ${r.own} 個`,
        );
      }
    } catch {
      // 連線正在死或頁面正在重載；30 秒那一輪會再補。
    } finally {
      this.#raidFeedNowBusy = false;
    }
  }

  /** 已經回報給 ulgg、拿到回應的渦碼（這次開機內）。 */
  #ulggReported = new Set<string>();
  #ulggNowBusy = false;
  #ulggRetry: ReturnType<typeof setTimeout> | null = null;

  /**
   * 頁面剛記下新的 stage（發現渦、開打）：馬上回報 ulgg，不等 30 秒那一輪 ——
   * 那一輪只在人在渦房時跑，發現完馬上開打的話要等打完回來才輪得到（2026-09-25 實機：
   * 14:46:38 發現、11 秒後就進戰鬥，回來時 ulgg 已經從別處拿到了）。
   *
   * ulgg 還沒列出這個渦碼（它還沒觀測到）就不能報（不把沒公開的渦碼送出去），
   * 30 秒後再看，最多 `left` 次。
   */
  async #reportStagesNow(left = 6): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null || !this.#raidShare || this.#ulggNowBusy) return;
    this.#ulggNowBusy = true;
    if (this.#ulggRetry !== null) clearTimeout(this.#ulggRetry);
    this.#ulggRetry = null;
    try {
      const mine = await adapter.raidViewSnapshot();
      const waiting = (ulgg: RaidPublicMap) =>
        mine.some(
          (r) =>
            typeof r.code === "string" &&
            r.stage !== null &&
            !this.#ulggReported.has(r.code) &&
            ulgg[r.code] === undefined,
        );
      const ulgg = await fetchObservedRaids();
      await this.#reportStagesToUlgg(mine, ulgg);
      if (left > 1 && waiting(ulgg)) {
        this.#ulggRetry = setTimeout(() => void this.#reportStagesNow(left - 1), 30_000);
        this.#ulggRetry.unref?.();
      }
    } catch {
      // 連線正在死或頁面正在重載；下一次記下 stage 或 30 秒那一輪會再來。
    } finally {
      this.#ulggNowBusy = false;
    }
  }

  /**
   * 自己看到的 stage 回報給 ulgg（自己開的、別人開的都報；規則見 raid-public.ts 的 pickUlggReports）。
   * 網路失敗的下一輪再試；拿到回應（收不收都算）就不再報同一個渦。
   * 記錄裡不寫渦碼 —— 渦碼等於門票。
   */
  async #reportStagesToUlgg(mine: readonly RaidSnapshotRow[], ulgg: RaidPublicMap): Promise<void> {
    for (const r of pickUlggReports(mine, ulgg, this.#ulggReported)) {
      const res = await reportStageToUlgg(r);
      if (res === null) continue;
      this.#ulggReported.add(r.raid_code);
      const verdict =
        res.ok === true && res.accepted === true
          ? "收下"
          : `沒收（${res.reason ?? (res.matched === false ? "對不上渦" : "原因不明")}）`;
      const whose = mine.some((m) => m.code === r.raid_code) ? "自己開的渦" : "別人開的渦";
      this.#log(`· 回報 ulgg：${whose} stage ${r.stage}（★${r.rarity}）→ ${verdict}`);
    }
  }

  // -------------------------------------------------------------------------
  // 本地牌組庫（WP-18）
  //
  // ⚠ 引擎在這一組裡**只做搬運**：把托盤算好的狀態推到畫面上、把玩家的點擊
  // 送回托盤。牌組庫的內容、存檔、庫存檢查全都在托盤那一層 —— 那裡才有檔案，
  // 而且 `applyDecks()` 會改玩家的帳號狀態，那條路徑一定要留在「玩家親手按了
  // 什麼」的那一層。
  // -------------------------------------------------------------------------

  /** 玩家在牌組編輯畫面點了什麼（選牌組、加減、改名、拖曳、換房）。 */
  onDeckEdit(handler: (report: DeckEditReport) => void): () => void {
    this.#deckHandlers.add(handler);
    return () => this.#deckHandlers.delete(handler);
  }

  /**
   * 官方重讀了某一份道具清單（`chara_card`／`weapon_card`／`event_card`／`avatar_item`）。
   *
   * 托盤的牌組庫拿一份庫存快取判「手上有沒有這張」，手上沒有的會臨時換成同角色的另一張
   * 再塞進遊戲。快取沒跟上的話，剛合成出來的卡會被當成沒有 —— 2026-11-08 實機：勞爾合成
   * L4 換進牌組之後，進房預載一直把 L4 換回 L3，畫面顯示 L3、伺服器上卻是 L4。
   */
  onInventoryReread(handler: (registry: string) => void): () => void {
    this.#inventoryRereadHandlers.add(handler);
    return () => this.#inventoryRereadHandlers.delete(handler);
  }

  /**
   * 換掉牌組庫介面上顯示的東西。**沒接上遊戲時只記著，接上時自己會補。**
   *
   * ⚠ 頁面說「沒裝」就當場補裝 —— 理由跟 `lobbyStatus()` 那段一模一樣：
   * 這是 `evaluate` 裝的，遊戲一重載就整份消失，而重載**不會**斷 CDP 連線。
   *
   * ⚠⚠ **「裝了但不是這一版」也要補裝。** 頁面回 `"ok"` 以外的任何東西都算
   * 要重裝（`not-installed` 或 `stale:<版本>`），所以這裡比的是 `!== "ok"`，
   * 不是列舉那幾種失敗字串 —— 漏掉一種的代價是功能沉默地不生效。
   * 完整說明在 `buildDeckEditStateExpression()` 與 `deckEditStatus()`。
   *
   * ⚠ 壓 C 區間**由這裡補上**，呼叫端不必知道有這回事：選單裡每一副要畫
   * 「官方 110 自訂 106」兩個數字，而算自訂那個需要區間表。它只有引擎手上
   * 有（`#bands`），而且**罰則補丁被拆掉時頁面上就沒有地方留著它了** ——
   * 開關切到官方就是那個狀態。
   */
  async setDeckEditState(state: DeckEditState): Promise<void> {
    const merged: DeckEditState = { ...state, penaltyBands: this.#deckEditBands() };
    this.#deckEditState = merged;
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const result = await adapter.setDeckEditState(merged);
      if (result !== "ok") {
        await adapter.installDeckEdit(merged);
        await adapter.setDeckEditState(merged);
      }
    } catch {
      // 連線正在死。下一輪重連會重裝，這裡不必吵。
    }
  }

  /**
   * **把牌組庫介面拆掉，而且不再補裝。**（玩家把牌組替換模式切成「關閉」）
   *
   * 狀態清成 `null` 是關鍵：`deckEditStatus()`／重連時的 `#syncDeckEdit()` 都是
   * 「有狀態才補裝」，所以之後不會有人把它裝回去 —— 直到托盤再推一次狀態。
   * 拆的時候頁面會把 ◀▶ 的原版行為裝回去。
   */
  async clearDeckEdit(): Promise<void> {
    this.#deckEditState = null;
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      await adapter.uninstallDeckEdit();
    } catch {
      // 連線正在死；重連時狀態是 null，不會被裝回去。
    }
  }

  /**
   * 選單要用的壓 C 區間。**規則沒寫就是 `null`** —— 頁面拿到 null 會退回官方
   * 那兩段（7→+5、14→+10），跟 `calculateTeamCost` 對一份沒有 `compressionRule`
   * 的規則的行為一致。
   */
  #deckEditBands(): PenaltyBand[] | null {
    return this.#bands === null ? null : this.#bands.map((b) => ({ ...b }));
  }

  /**
   * 規則換了 → 選單裡那個「自訂」數字要跟著換。
   *
   * ⚠ 沒有這一步的話，換了規則之後選單上的自訂總和**還是上一份規則算的**，
   * 而且要等玩家點了什麼才會更新 —— 那看起來就是「規則沒生效」。
   */
  #repushDeckEdit(): void {
    const state = this.#deckEditState;
    if (state === null) return;
    void this.setDeckEditState(state);
  }

  /** 呼叫端最後一次推的狀態。重連後補裝用的就是它。 */
  get deckEditState(): DeckEditState | null {
    return this.#deckEditState;
  }

  /**
   * 牌組庫介面現在在頁面上的狀態。沒接上遊戲、或還沒給過狀態時是 `null`。
   *
   * `mounted` 才是「玩家人就在牌組編輯畫面」—— 托盤靠它決定要不要去讀 Deck1
   * 存回牌組庫（見 main.ts 的自動存檔）。
   *
   * ## ⚠⚠ 版本不一樣也要重裝，不能只看「裝了沒」
   *
   * 2026-09-09 花了一整輪才找到：發了新版、程式碼確實換了、托盤也重啟了，
   * **頁面上跑的還是舊腳本**。因為這條路原本寫的是「`installed` 就回去」，而
   * 頁面上那份是托盤重啟**之前**裝的 —— 遊戲沒重載，`window.__ulrDeckEdit`
   * 就一直活著，於是新的托盤問一句「裝了沒？」得到 true 就不管了。
   *
   * 這條路又是唯一會補裝的：`#syncDeckEdit()` 只在接上遊戲與遊戲重載時跑，
   * 而**那時候 `#deckEditState` 還是 null**（托盤要先讀到帳號指紋才知道載哪
   * 一份牌組庫），所以它直接 return 了；之後就再也沒有人叫它。
   *
   * 症狀非常難認：功能「沒生效」，但版本號、檔案時間、發版記錄全部是新的。
   * `patch-deck-edit.ts` 檔頭那句「改了腳本一定要 +1，否則裝了新版也偵測不
   * 出來」寫得沒錯 —— 只是在這裡之前，沒有任何一處真的去比那個號碼。
   */
  async deckEditStatus(): Promise<DeckEditStatus | null> {
    const adapter = this.#adapter;
    const state = this.#deckEditState;
    if (adapter === null || state === null) return null;
    try {
      const status = await adapter.deckEditStatus();
      if (status.installed && status.version === DECK_EDIT_SCRIPT_VERSION) return status;
      await adapter.installDeckEdit(state);
      return await adapter.deckEditStatus();
    } catch {
      return null;
    }
  }

  /**
   * 讀伺服器那份牌組與帳號指紋。頁面記過就一趟網路都不跑，見 `deck-write.ts`。
   */
  async readDecks(): Promise<DeckSnapshot> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    return await adapter.readDecks();
  }

  /**
   * **把整份牌組寫進伺服器**（`deck_update`）。
   *
   * ⚠ 這支會改變玩家的帳號狀態而且沒有復原。引擎自己永遠不會呼叫它。
   */
  async applyDecks(decks: ServerDeck[]): Promise<DeckApplyResult> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    return await adapter.applyDecks(decks);
  }

  /** 讀玩家的卡片庫存。「只用真的有的卡」那條線靠它。 */
  async readInventory(): Promise<InventorySnapshot> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    return await adapter.readInventory();
  }

  /**
   * **換牌組的快路徑**：只換客戶端記憶體那幾格並重畫，一次網路都不跑。
   *
   * 回 `ok`（編輯畫面）／`ok-room`（房間場景，伺服器還是舊的）／`not-active`／
   * `empty-room`。⚠ 這支**不寫伺服器**。
   */
  async writeEditDeck(slots: DeckSlotWrite[], pin: number | null): Promise<string> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    return await adapter.writeEditDeck(slots, pin);
  }

  /**
   * 牌組編輯畫面**正在編輯**的那一副（客戶端記憶體）。畫面沒開著回 `null`。
   *
   * ⚠ 玩家人在那個畫面時，這支才是真相 —— 他拖的卡片要等他離開畫面才會上
   * 伺服器，`readDecks()` 讀到的是舊的。
   */
  async readEditDeck(): Promise<EditDeckRead | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      return await adapter.readEditDeck();
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // 進了哪一房、開戰前先套牌組（WP-19）
  //
  // ⚠ 跟牌組庫那一組同樣的分工：引擎**只做搬運**。哪一房該套哪一副、寫不寫得
  // 進去，全部在托盤那一層。
  // -------------------------------------------------------------------------

  /**
   * 玩家換房了，或者開戰被攔下來了。
   *
   * ⚠ 收到 `room-gate-hold` 就**一定要**盡快呼叫 `releaseRoomGate()` ——
   * 玩家的畫面已經是「已開始」而且點不動任何東西了。
   */
  onRoomGate(handler: (report: RoomGateReport) => void): () => void {
    this.#roomGateHandlers.add(handler);
    return () => this.#roomGateHandlers.delete(handler);
  }

  /**
   * 告訴頁面「有沒有一副牌還沒寫進 Deck1」。
   *
   * 頁面說「沒裝」就當場補裝 —— 跟 `setDeckEditState()` 同一個理由：這是
   * `evaluate` 裝的，遊戲一重載就整份消失，而重載**不會**斷 CDP 連線。
   */
  async setRoomGatePending(pending: boolean): Promise<void> {
    this.#roomGatePending = pending;
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      const result = await adapter.setRoomGatePending(pending);
      // ⚠ 補裝要走 `#syncRoomGate()`，不能只裝＋推 pending：新裝上的那份
      // `decks` 是空的，不補推的話進房那一幀塞不到牌。
      if (result === "not-installed") await this.#syncRoomGate();
    } catch {
      // 連線正在死。重連時會重裝並補推。
    }
  }

  /**
   * 推「每一房進去要用哪一副」給頁面，讓房間場景**第一幀就畫對的牌**。
   *
   * 見 `patch-room-gate.ts` 的 `RoomDeckPreload`。**沒接上遊戲時只記著**，
   * 接上（或遊戲重載後重裝）時 `#syncRoomGate()` 會補推。
   */
  async setRoomDecks(payload: RoomGateDecks): Promise<void> {
    this.#roomDecks = payload;
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      // 頁面說「沒裝」就整支補裝（連 pending 一起補推）—— 跟 `setRoomGatePending`
      // 同一個理由。托盤每次牌組狀態變動都會走到這裡，所以這是重載之後最常
      // 被踩到的補裝點。
      if ((await adapter.setRoomDecks(payload)) === "not-installed") await this.#syncRoomGate();
    } catch {
      // 連線正在死。重連時會重裝並補推。
    }
  }

  /**
   * 放行被攔下來的那一下開戰。
   *
   * `ok=false` → 頁面不把這一房記成「伺服器驗過了」，下一場再攔一次。
   */
  async releaseRoomGate(ok: boolean = true): Promise<string> {
    const adapter = this.#adapter;
    if (adapter === null) return "not-connected";
    try {
      return await adapter.releaseRoomGate(ok);
    } catch {
      // 放不了行也不必吵：頁面自己的看門狗會在幾秒內原樣放行。
      return "failed";
    }
  }

  /** 頁面上閘門的狀態。沒接上遊戲時是 `null`。 */
  async roomGateStatus(): Promise<RoomGateStatus | null> {
    const adapter = this.#adapter;
    if (adapter === null) return null;
    try {
      return await adapter.roomGateStatus();
    } catch {
      return null;
    }
  }

  #onRoomGateReport(report: RoomGateReport): void {
    if (report.type === "room-gate-timeout") {
      this.#log(`⚠ 開戰前來不及換牌組（${report.event}）—— 這一場用的是原本那副`);
    }
    for (const handler of [...this.#roomGateHandlers]) {
      try {
        handler(report);
      } catch {
        // §9.1：訂閱者出錯不得讓插件或遊戲崩潰。
      }
    }
  }

  /**
   * 把房間偵測與開戰閘門裝上去。**每次接上遊戲、每次遊戲重載之後都會自己叫。**
   *
   * ⚠ 裝完要把 `pending` 補推回去 —— 新裝上的那份預設是 `false`，不補的話
   * 遊戲重載之後排著隊的那一副在開戰時**不會**被攔下來。
   */
  async #syncRoomGate(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    try {
      await adapter.installRoomGate();
      await adapter.setRoomGatePending(this.#roomGatePending);
      // ⚠⚠ **裝完一定要把每一房的牌組補推回去。** 重裝是「一律從原狀開始」，
      // 頁面上那份 decks 會被清光 —— 不補的話遊戲重載之後進房又會閃一下上一房
      // 的牌，而且一行錯誤都沒有。測試裡有一題專門釘這件事。
      await adapter.setRoomDecks(this.#roomDecks);
    } catch (err) {
      this.#log(`✗ 房間偵測注入失敗：${describe(err)}`);
    }
  }

  /** 頁面回報玩家在牌組編輯畫面點了什麼。 */
  #onDeckEditReport(report: DeckEditReport): void {
    if (report.type === "deck-ui-error") {
      this.#log(`✗ 牌組庫介面出錯：${report.message}`);
      return;
    }
    for (const handler of [...this.#deckHandlers]) {
      try {
        handler(report);
      } catch {
        // §9.1：訂閱者出錯不得讓插件或遊戲崩潰。
      }
    }
  }

  /**
   * 把牌組庫介面裝上去。**每次接上遊戲、每次遊戲重載之後都會自己叫一次。**
   *
   * ⚠ 還沒有狀態就什麼都不做 —— 那是正常的開機順序：托盤要先讀到帳號指紋
   * 才知道該載哪一份牌組庫，而讀那個得等遊戲起來。托盤讀完會呼叫
   * `setDeckEditState()`，那支自己會補裝。
   */
  async #syncDeckEdit(): Promise<void> {
    const adapter = this.#adapter;
    const state = this.#deckEditState;
    if (adapter === null || state === null) return;
    try {
      await adapter.installDeckEdit(state);
    } catch (err) {
      this.#log(`✗ 牌組庫介面注入失敗：${describe(err)}`);
    }
  }

  async reloadGame(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    await adapter.reloadGame();
  }

  /**
   * 玩家自己按的「重新整理」。跟 {@link reloadGame} 不同，**不需要已經接上遊戲**：
   * 白畫面、斷線、重載空檔時 `#adapter` 是 `null`，而那正是玩家最需要它的時候。
   * 另開一條連線對頂層頁面下 `Page.reload`（見 `reload-page.ts`）。
   */
  async reloadGamePage(): Promise<void> {
    const preferred = this.#preferredPort();
    const port =
      this.#status.port ??
      (await resolveDebugPort({ port: preferred, userDataDir: this.#options.userDataDir }))?.port ??
      preferred;
    if (port === undefined) throw new Error("還沒找到遊戲（客戶端沒有留下 DevToolsActivePort）");
    await reloadGamePage({ port });
  }

  /** 明確指定的埠；`undefined` = 只看 `DevToolsActivePort`（見 `EngineOptions.port`）。 */
  #preferredPort(): number | undefined {
    const { port, userDataDir } = this.#options;
    if (port !== undefined) return port;
    return userDataDir === undefined || userDataDir === "" ? DEFAULT_DEBUG_PORT : undefined;
  }

  /**
   * 桌面版客戶端的主程序 pid（標題列按鈕靠它找視窗）。網頁版、沒接上都回 `null`
   * —— 網頁版的視窗是玩家的瀏覽器，不去動它。
   */
  async desktopProcessId(): Promise<number | null> {
    const adapter = this.#adapter;
    if (adapter === null || !adapter.hasShell) return null;
    return await adapter.browserProcessId();
  }

  /**
   * 從跑著的客戶端讀一份**卡片名冊**（四張表的原價 + 中文名）。
   *
   * 編輯 COST 的介面靠它把 `cc001_01` 顯示成「艾伯李斯特 L1」。呼叫端負責
   * 把結果存起來重複使用 —— 玩家調表時多半沒開遊戲。
   *
   * ⚠⚠ **被改寫過的客戶端讀不得，而這件事由這支自己擋。** `baseCost` 讀的是
   * Phaser 快取裡的值，而 `patch-cost` 正是就地改寫那份資料 —— 套過之後讀回來
   * 的「原價」會是被改過的數字，於是編輯器的「改回原價」會把玩家改回**上一份
   * 規則**，價差色階連方向都可能是反的。
   *
   * ⚠ 判斷**只能問頁面**（`costPatchState`），不能問插件記著的狀態。「插件現在
   * 選著哪份規則」跟「頁面上那份資料現在長什麼樣」是兩件事：按了停用還沒重載、
   * 剛換一份規則、托盤自己重開過 —— 這三種情況插件都會說「沒在套」，而頁面
   * 上的數字仍然是改過的。2026-08-16 就是這樣讓三格假原價進了名冊。
   */
  /**
   * 只讀角色的中文名（`cc034` → `史塔夏`）。卡面替換用檔名對卡要靠它。
   *
   * 跟 `readCardCatalog` 不同，**套著自訂 COST 也讀得**：名字不是被改寫的
   * 那份資料。遊戲還在標題畫面（profile 還沒載）會拋錯，呼叫端晚點再試。
   */
  async readCardNames(): Promise<Record<string, string>> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    return (await adapter.readProfiles()).characters;
  }

  async readCardCatalog(gameVersion: string): Promise<CardCatalog> {
    const adapter = this.#adapter;
    if (adapter === null) throw new Error("還沒接上遊戲");
    const patch = await adapter.costPatchState();
    if (patch.patched) {
      throw new Error(
        `這個客戶端的卡表已經被改寫過了（${patch.applied} 張），現在讀回來的「原價」` +
          `會是改過的數字。請先在「Cost 表」按停用、重載遊戲，再回來讀一次 ——` +
          `停用之後不重載是沒有用的，頁面上那份資料還是改過的。`,
      );
    }
    // 五次 evaluate，各自只帶需要的欄位回來（§9.1「不搬大物件」）。
    const [characters, monsters, equipment, eventCards, profiles] = [
      await adapter.readCharacterAssets(),
      await adapter.readMonsterAssets(),
      await adapter.readWeaponAssets(),
      await adapter.readEventCardAssets(),
      await adapter.readProfiles(),
    ];
    return buildCatalog({
      gameVersion,
      characters: characters.assets,
      monsters: monsters.assets,
      equipment: equipment.cards,
      eventCards: eventCards.cards,
      profiles,
      // ⚠ 一定要一起送。少了它，名冊會把**每一張**卡都判成「官方還沒出」
      // （`upgradeTarget` 全 false 卻沒有旗標說「這份沒有升級圖」）。
      hasUpgradeGraph: {
        characters: characters.hasUpgradeGraph,
        monsters: monsters.hasUpgradeGraph,
      },
    });
  }

  /**
   * 把 `#costs` 推到頁面上。連上、換規則、重連都會走這裡。
   *
   * 先拆後裝的理由見 `#costScriptId`。
   */
  async #syncCosts(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;

    try {
      // 舊規則的每表統計不能留 —— 見 `#costReports`。
      this.#costReports.clear();
      if (this.#costScriptId !== null) {
        await adapter.removeCostOverrides(this.#costScriptId);
        this.#costScriptId = null;
      }
      if (this.#costs === null) {
        // ⚠ 不裝不夠：頁面上可能早就有一份（自動更新前的舊版裝的、或剛關掉的那
        // 一下拆不到），價格改在快取裡，不收的話要關掉遊戲重開才變回官方。
        // 當場換回原價，不重載（見 COST_PATCH_REVERT_EXPRESSION）。
        const r = await adapter.revertCostOverrides();
        if (r.installed && (r.hadCustoms || r.swapped > 0)) {
          this.#log(
            `⇄ 遊戲畫面換回官方 COST（換了 ${r.swapped} 筆${r.redrawn ? "，已重畫" : ""}）`,
          );
        }
        this.#emit({ cost: { ...this.#status.cost, stale: false } });
        // 牌盒的「自訂 N」照頁面上的自訂表畫，收完再重畫一次（setCostRule 那次
        // 重推可能跑在收之前）。
        if (r.hadCustoms) this.#repushDeckEdit();
        return;
      }

      // ⚠ `enabled` 要帶著：重載後掛鉤攔到資料的那一刻就得停在開關指的那一邊。
      const enabled = this.#costEnabled;
      const { scriptIdentifier } = await adapter.installCostOverrides(this.#costs, { enabled });
      this.#costScriptId = scriptIdentifier;

      // ⚠ **上面那支只管「之後」載入的 document。** 玩家從 Steam 開遊戲時，
      // 插件是在遊戲已經建好 document 之後才接上的 —— 只走那支的話掛鉤這一輪
      // 永遠不會跑到，症狀就是玩家回報的「插件開著、規則也載了，遊戲裡卻還是
      // 原版價格」。所以同一份腳本**也要立刻裝到現在這個頁面上**。
      //
      // 趕不趕得上要看快取：已經載進去的資料掛鉤碰不到，那才需要重載。
      // 先問再裝，順序不能顛倒 —— 反過來的話會把自己剛剛救回來的那幾張
      // 也算成「來不及」，於是每次接上都白白重載一次。
      await adapter.installCostOverridesLive(this.#costs, { enabled });
      const coverage = await adapter.costPatchCoverage(this.#costs);
      this.#emit({
        cost: { ...this.#status.cost, stale: coverage.missed.length > 0 },
      });
    } catch (err) {
      // 連線多半正在死 —— 重連時會再走一次 #syncCosts，不必在這裡吵。
      this.#emit({
        cost: { ...this.#status.cost, phase: "error", error: `注入失敗：${describe(err)}` },
      });
    }
  }

  /**
   * 把 `#bands` 推到頁面上。
   *
   * ⚠ 跟 `#syncCosts` 不同，這支**立刻生效**（攔的是活著的 `Deck` 類別），
   * 所以連上遊戲之後就該叫一次，換規則時也要叫。頁面端會從**原始**的
   * `getCost` 重新包，不會疊補丁。
   */
  async #syncPenalty(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;

    try {
      // ⚠ 開關切到官方時罰則也要拆 —— 價格與罰則是同一份規則的兩半。
      if (this.#bands === null || !this.#costEnabled) {
        await adapter.uninstallPenaltyOverrides();
        this.#emit({
          cost: {
            ...this.#status.cost,
            penalty: "off",
            penaltyEverywhere: false,
            bands: this.#bands === null ? null : this.#bands.length,
          },
        });
        return;
      }
      await adapter.installPenaltyOverrides(this.#bands);
      // 真正的 applied 由頁面回報帶回來（#onPenaltyReport），這裡不先報成功。
    } catch (err) {
      this.#emit({
        cost: { ...this.#status.cost, penalty: "error", error: `罰則注入失敗：${describe(err)}` },
      });
    }
  }

  /**
   * 把牌組畫面標題列那顆開關裝上／更新。
   *
   * 跟 `#syncPresent` 同一套：evaluate 裝的，重載會被沖掉，接上與重裝都要
   * 叫。頁面說「沒裝」或「不是這一版」就整支重裝，否則只推狀態。
   *
   * ⚠ 沒選規則時仍然要推 `available: false` —— 開關得**消失**，不是停在
   * 「官方」。
   */
  async #syncCostToggle(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    const state: CostToggleState = {
      available: this.#costs !== null,
      enabled: this.#costEnabled,
    };
    try {
      const status = await adapter.costToggleStatus();
      if (status.installed && status.version === COST_TOGGLE_SCRIPT_VERSION) {
        const r = await adapter.setCostToggleState(state);
        if (r === "ok") return;
      }
      await adapter.installCostToggle(state);
    } catch (err) {
      this.#log(`✗ COST 開關注入失敗：${describe(err)}`);
    }
  }

  /** 玩家按了牌組畫面上那顆開關。 */
  #onCostToggle(report: CostToggleReport): void {
    void this.setCostRuleEnabled(report.enabled);
  }

  // -------------------------------------------------------------------------
  // 牌組編輯畫面的人物篩選與最愛卡片（patch-chara-picker）
  //
  // ⚠ 跟牌組庫同一個分工：引擎只搬運。最愛存在托盤的牌組庫（要跟牌組一起上雲），
  // 代表卡挑哪一級是托盤的設定。
  // -------------------------------------------------------------------------

  /** 玩家按了「最愛卡片」鈕。 */
  onCharaPicker(handler: (report: CharaPickerReport) => void): () => void {
    this.#charaPickerHandlers.add(handler);
    return () => this.#charaPickerHandlers.delete(handler);
  }

  /** 換掉畫面上的設定、最愛與隱藏裝備清單。**沒接上遊戲時只記著，接上時自己會補。** */
  setCharaPicker(state: CharaPickerState): void {
    this.#charaPicker = {
      ...state,
      favorites: [...state.favorites],
      hiddenWeapons: [...state.hiddenWeapons],
      favoriteEvents: [...state.favoriteEvents],
      stashCharas: [...(state.stashCharas ?? [])],
    };
    void this.#syncCharaPicker();
  }

  /** 裝上／更新。接上與重載後都要叫（見 `#reinstall`）。 */
  async #syncCharaPicker(): Promise<void> {
    const adapter = this.#adapter;
    const state = this.#charaPicker;
    if (adapter === null || state === null) return;
    try {
      const status = await adapter.charaPickerStatus();
      if (status.installed && status.version === CHARA_PICKER_SCRIPT_VERSION) {
        if ((await adapter.setCharaPickerState(state)) === "ok") return;
      }
      await adapter.installCharaPicker(state);
    } catch (err) {
      this.#log(`✗ 人物篩選注入失敗：${describe(err)}`);
    }
  }

  #onCharaPickerReport(report: CharaPickerReport): void {
    if (report.type === "chara-picker-error") {
      this.#log(`✗ 人物篩選出錯：${report.message}`);
      return;
    }
    for (const handler of [...this.#charaPickerHandlers]) {
      try {
        handler(report);
      } catch {
        // §9.1：訂閱者出錯不得讓插件或遊戲崩潰。
      }
    }
  }

  // -------------------------------------------------------------------------
  // 首頁立繪與 Library 愛心複選（patch-lobby-stand）
  //
  // 同一個分工：清單與擺法存在托盤的牌組庫（要上雲），引擎只搬運。
  // -------------------------------------------------------------------------

  /** 玩家改了最愛角色、或在首頁編輯模式按了 OK。 */
  onLobbyStand(handler: (report: LobbyStandReport) => void): () => void {
    this.#lobbyStandHandlers.add(handler);
    return () => this.#lobbyStandHandlers.delete(handler);
  }

  /** 換掉畫面上的清單與擺法。**沒接上遊戲時只記著，接上時自己會補。** */
  setLobbyStand(state: LobbyStandState): void {
    this.#lobbyStand = {
      ready: state.ready,
      sets: state.sets.map((s) => ({
        charas: [...s.charas],
        layout: Object.fromEntries(Object.entries(s.layout).map(([k, v]) => [k, { ...v }])),
      })),
      ui: Object.fromEntries(Object.entries(state.ui).map(([k, v]) => [k, { ...v }])),
      skillVoice: state.skillVoice,
    };
    void this.#syncLobbyStand();
  }

  /** 裝上／更新。接上與重載後都要叫（見 `#reinstall`）。 */
  async #syncLobbyStand(): Promise<void> {
    const adapter = this.#adapter;
    const state = this.#lobbyStand;
    if (adapter === null || state === null) return;
    try {
      const status = await adapter.lobbyStandStatus();
      if (status.installed && status.version === LOBBY_STAND_SCRIPT_VERSION) {
        if ((await adapter.setLobbyStandState(state)) === "ok") return;
      }
      await adapter.installLobbyStand(state);
    } catch (err) {
      this.#log(`✗ 首頁立繪注入失敗：${describe(err)}`);
    }
  }

  #onLobbyStandReport(report: LobbyStandReport): void {
    if (report.type === "lobby-stand-error") {
      this.#log(`✗ 首頁立繪出錯：${report.message}`);
      return;
    }
    for (const handler of [...this.#lobbyStandHandlers]) {
      try {
        handler(report);
      } catch {
        // §9.1：訂閱者出錯不得讓插件或遊戲崩潰。
      }
    }
  }

  /**
   * 把 `#hiddenStages` 推到頁面上。
   *
   * ⚠ 跟 `#syncPenalty` 一樣是 `evaluate` 裝的，**重載會被沖掉** —— 接上與重裝
   * 兩條路都要叫。
   */
  async #syncHiddenStages(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;

    try {
      if (!this.#hiddenStages) {
        await adapter.uninstallHiddenStages();
        return;
      }
      const status = await adapter.installHiddenStages(HIDDEN_STAGES);
      if (!status.installed) {
        // ⚠ 這通常不是壞掉，是**遊戲還沒載到對戰大廳那一段**。講出來，但不要
        // 講成錯誤 —— 玩家去大廳晃一圈再回來按一次就好。
        this.#log(`· 隱藏地圖還沒裝上：${status.reason ?? "原因不明"}`);
      }
    } catch (err) {
      this.#log(`✗ 隱藏地圖注入失敗：${describe(err)}`);
    }
  }

  /** 頁面回報大廳那顆按鈕的事。 */
  #onLobbyReport(report: LobbyReport): void {
    if (report.type === "lobby-error") {
      this.#log(`· 大廳快速比賽掛不上：${report.reason}`);
      return;
    }
    // ⚠ 一個 handler 拋例外不該讓其他人收不到 —— 這條路徑上的 handler 會去
    // 開房，而那是玩家按了按鈕之後唯一會發生的事。
    for (const handler of [...this.#lobbyHandlers]) {
      try {
        handler(report);
      } catch (err) {
        this.#log(`✗ 處理大廳快速比賽時出錯：${describe(err)}`);
      }
    }
  }

  /** 頁面回報罰則補丁的結果。 */
  #onPenaltyReport(report: PenaltyPatchReport): void {
    if (report.type === "penalty-patch-error") {
      this.#emit({ cost: { ...this.#status.cost, penalty: "error", error: report.reason } });
      return;
    }
    this.#emit({
      cost: {
        ...this.#status.cost,
        penalty: "applied",
        penaltyEverywhere: report.socketPatched,
        bands: report.bands,
        error: null,
      },
    });
    this.#log(
      `✓ 壓 C 罰則已改寫（${report.bands} 段區間，立即生效` +
        `${report.socketPatched ? "，全遊戲" : "，⚠ 目前只有牌組畫面"}）`,
    );
  }

  /**
   * 頁面回報 COST 改寫的結果。
   *
   * ⚠ **四張表各發一則**（它們是四個獨立的 `load.json`，完成時間不同），所以
   * 這裡要**累加**而不是覆寫。直接覆寫的話 UI 上的「已改寫 N 張卡」會是最後
   * 抵達的那張表的數字，而那通常是最小的一張。
   */
  #onCostReport(report: CostPatchReport): void {
    if (report.type === "cost-patch-error") {
      const where = report.table === null ? "" : `（${COST_TABLE_LABEL[report.table]}）`;
      this.#emit({
        cost: { ...this.#status.cost, phase: "error", error: `${report.reason}${where}` },
      });
      return;
    }
    if (report.type === "cost-patch-installed") return; // hook 掛好了，還沒攔到任何一張表

    this.#costReports.set(report.table, {
      applied: report.applied,
      unknownKeys: report.unknownKeys.length,
    });
    let applied = 0;
    let unknownKeys = 0;
    for (const r of this.#costReports.values()) {
      applied += r.applied;
      unknownKeys += r.unknownKeys;
    }

    this.#emit({
      cost: {
        ...this.#status.cost,
        // 攔到了就代表補丁在**這個**頁面上真的跑了 —— 不管之前判成怎樣。
        // ⚠ 少了這一行，重載完成之後 `stale` 會一直留著 true，而托盤看到
        // true 就重載 —— 那是一個停不下來的迴圈。
        stale: false,
        phase: "applied",
        entries: countEntries(this.#costs),
        applied,
        unknownKeys,
        error: null,
      },
    });
    this.#log(
      `✓ 自訂 COST 已套用（${COST_TABLE_LABEL[report.table]}）：` +
        `改了 ${report.applied} / ${report.totalFrames} 張`,
    );
    if (report.unknownKeys.length > 0) {
      this.#log(
        `⚠ ${COST_TABLE_LABEL[report.table]}有 ${report.unknownKeys.length} 個鍵這個客戶端沒有 —— 規則可能對不上遊戲版本`,
      );
    }
  }

  /**
   * 玩家在托盤裡改了設定。
   *
   * 立刻生效，不必重開 —— `capSecondsFor` 每個 tick 重新問，
   * `setHold` 直接下給頁面。
   */
  setPrefs(next: Partial<LinkPrefs>): void {
    this.#prefs = normalizePrefs({ ...this.#prefs, ...next });
    if (this.#link !== null) {
      // 協商結果會從 onChange 回來，加速也在那裡才同步 —— 這裡先動的話
      // 會用到還沒協商過的值，等於單方面加速。
      this.#link.client.setPrefs(this.#prefs);
    } else {
      // ⚠ `--no-link` 就是「永遠不會握手」。setHold 一定要走 agreed 而不是
      // prefs —— 直接讀玩家的偏好會讓單邊模式下準備照樣攔，正是 2026-08-09
      // 要修掉的行為（見 `soloSettings`）。
      const agreed = soloSettings(this.#prefs);
      this.#emit({ agreed });
      void this.#runner?.setHold(agreed.readyEnabled);
      void this.#syncSpeed();
    }
  }

  /** 開始。**不會 throw** —— 連不上只是狀態，不是錯誤。 */
  async start(): Promise<void> {
    if (this.#loop !== null) return;
    this.#stopping = false;

    if (this.#options.noLink !== true) {
      this.#link = await LinkNode.start({
        target: parseLinkTarget(this.#options.link),
        // ⚠ **不是 LOBBY_ROOM_KEY。** `null` = 還沒進對戰 → 根本不連線。
        // 大廳那個房號在本機無害，接上公網之後會變成「所有沒在對戰的人擠進
        // 同一間房」，而且其中兩個會被真的配成一對。見 link-worker 的
        // `parseRoomPath()`。
        room: null,
        prefs: this.#prefs,
        onLog: (line) => this.#log(line),
        onChange: ({ status, agreed }) => {
          this.#emit({ link: status, agreed, hosting: this.#link?.hosting === true });
          // 準備功能要兩邊都同意 —— 對手關掉時我方也要停止攔截。
          void this.#runner?.setHold(agreed.readyEnabled);
          // 加速同理：對手離線或改成 1x，共同值就是 1，這裡要把它拆掉。
          void this.#syncSpeed();
        },
        // ⚠ 唯一從外面進來的就緒訊號，而且是合成的（協定紅線 1）。
        onBothReady: () => this.#runner?.peerBothReady(),
        onForceEnd: () => this.#runner?.peerForceEnd(),
      });
      this.#emit({ hosting: this.#link.hosting });
    }

    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopSpeedLease();
    this.#resolveStop?.();
    await this.#loop;
    this.#loop = null;
    await this.#link?.close();
    this.#link = null;
  }

  #log(line: string): void {
    this.#options.onLog?.(line);
  }

  #emit(patch: Partial<EngineStatus>): void {
    this.#status = { ...this.#status, ...patch };
    this.#options.onStatus?.(this.#status);
  }

  /** 目前該用的階段秒數。`null` = 不強制提早結束。 */
  #capFor(hazard: boolean): number | null {
    // ⚠ 對 NPC 一律不縮短。`ArbiterRunner` 在非對戰時本來就不會走到這裡，
    // 但這個函式也被 `onStep` 拿去算要顯示的秒數 —— 兩條路要給同一個答案，
    // 否則 UI 會顯示一個根本不會被執行的門檻。
    if (!this.#status.pvp) return null;
    const cap = effectiveCapSeconds(this.#status.agreed, hazard);
    return cap >= MOVE_PHASE_TOTAL_SECONDS ? null : cap;
  }

  /**
   * 把頁面上的加速調成協商出來的倍率。
   *
   * ⚠ **來源一定是 `agreed.speedFactor`，不是 `prefs.speedFactor`。**
   * 玩家自己勾的那個只是他的出價；生效的是雙方的 min。用錯來源的症狀不是
   * 報錯，是「對手明明沒開，我這邊卻在加速」—— 也就是這條協商要防的事。
   *
   * 失敗不算錯誤：還在大廳、剛斷線、遊戲正在重載都會拿不到頁面，而下一次
   * 協商變動或重新接上時會再跑一次。
   */
  async #syncSpeed(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null) return;
    const want = this.#status.agreed.speedFactor;
    try {
      if (want <= MIN_SPEED_FACTOR) {
        this.#stopSpeedLease();
        const gone = await adapter.uninstallSpeedPatch();
        if (gone === "uninstalled") this.#log("→ 加速已關閉（回到原速）");
        this.#emit({ speedApplied: null });
        return;
      }
      const state = await adapter.installSpeedPatch({ factor: want });
      // `waiting` = 腳本裝好了但遊戲場景還沒起來，它自己會補上。
      this.#emit({ speedApplied: state === "ok" ? want : null });
      if (state === "ok") this.#log(`→ 加速 ${want}× 已生效（雙方共同值）`);
      this.#startSpeedLease();
    } catch {
      // 連線正在死或頁面正在重載。重連那條路會再叫一次，這裡安靜退場。
      this.#emit({ speedApplied: null });
    }
  }

  /** 續約的計時器。只在加速真的開著時跑。 */
  #speedLease: ReturnType<typeof setInterval> | null = null;

  #startSpeedLease(): void {
    if (this.#speedLease !== null) return;
    this.#speedLease = setInterval(() => void this.#renewSpeed(), SPEED_RENEW_MS);
    // ⚠ Node 端的計時器不該讓程式活著。少了這行，命令列版本會在使用者
    // Ctrl-C 之後不肯結束。
    this.#speedLease.unref?.();
  }

  #stopSpeedLease(): void {
    if (this.#speedLease === null) return;
    clearInterval(this.#speedLease);
    this.#speedLease = null;
  }

  async #renewSpeed(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === null || this.#status.agreed.speedFactor <= MIN_SPEED_FACTOR) {
      this.#stopSpeedLease();
      return;
    }
    try {
      // ⚠ 回 `not-installed` 就要重裝。玩家重載遊戲會把頁面上那份沖掉，
      // 而 `onPatchLost` 只看得到 patch-ok 不見了 —— 遊戲在大廳重載時
      // 那條路根本不會觸發，只有這裡救得回來。
      if ((await adapter.renewSpeedLease()) === "not-installed") await this.#syncSpeed();
    } catch {
      // 連線死了。重連那條路會重裝，這裡不必吵。
    }
  }

  /**
   * 主迴圈。每一輪 = 一次 CDP 連線的生命週期。
   *
   * ⚠ **連線斷掉不算結束**，那是要重連的訊號。只有 `stop()` 會離開這個迴圈。
   */
  async #run(): Promise<void> {
    const stopped = new Promise<void>((resolve) => {
      this.#resolveStop = resolve;
      if (this.#stopping) resolve();
    });

    for (let attach = 1; !this.#stopping; attach++) {
      // ⚠ 每次都用**全新的** adapter。重連是新的 target、新的 execution
      // context，沿用舊實例只會把上一條連線的殘留狀態帶進來。
      // 埠也一樣每次重新解析 —— 玩家關掉遊戲再開時，客戶端可能挑到另一個埠。
      const opened = await this.#openWhenReady();
      if (opened === null) break;
      const { adapter, title, port } = opened;
      this.#adapter = adapter;

      try {
        this.#emit({ connected: true, title, port, error: null });
        this.#log(attach === 1 ? `✓ 接上「${title}」` : `✓ 重新接上「${title}」`);

        const lost = new Promise<string>((resolve) => adapter.onDisconnect(resolve));
        adapter.onOkPatchReport((r) => this.#onPageReport(r));
        adapter.onCostPatchReport((r) => this.#onCostReport(r));
        adapter.onPenaltyPatchReport((r) => this.#onPenaltyReport(r));

        // ⚠ 新的 target = 頁面上一支腳本都沒有。舊的 identifier 屬於上一條
        // 連線，留著會讓 #syncCosts 去拆一個不存在的東西。
        this.#costScriptId = null;
        await this.#syncCosts();
        // 罰則補丁是 evaluate 裝的，重載會被沖掉 —— 每次接上都要重裝。
        await this.#syncPenalty();
        // 牌組畫面上的「自訂 ↔ 官方」開關同理（腳本自己輪詢等玩家進 Edit）。
        adapter.onCostToggle((r) => this.#onCostToggle(r));
        await this.#syncCostToggle();
        // 人物篩選與最愛卡片同理（腳本自己輪詢等玩家進 Edit）。
        adapter.onCharaPicker((r) => this.#onCharaPickerReport(r));
        await this.#syncCharaPicker();
        // 首頁立繪同理（腳本自己輪詢等玩家進 Lobby／Library）。
        adapter.onLobbyStand((r) => this.#onLobbyStandReport(r));
        await this.#syncLobbyStand();
        // 隱藏地圖同理。⚠ 這時候遊戲多半還在標題畫面，Match 類別還沒載進來，
        // 所以裝不上很正常 —— 玩家進大廳後由配對頁那邊補裝（見 main.ts）。
        await this.#syncHiddenStages();
        // 迪城的快速比賽同理，而且它**自己會等**（腳本裡有輪詢），所以這裡
        // 裝一次就夠 —— 玩家進頻道時按鈕會自己出現。
        adapter.onLobbyReport((r) => this.#onLobbyReport(r));
        await this.#syncLobby();
        // 好友面板的贈送次數同理（腳本自己輪詢等玩家開面板）。⚠ 這支不必推
        // 任何狀態下去 —— 數字是伺服器送的，頁面自己問得到。
        await this.#syncPresent();
        // 商店的數量檔位同理（輪詢等玩家開確認框）。
        await this.#syncShop();
        // 暗房預覽同理（輪詢等玩家進暗房）。
        await this.#syncLot();
        // 返回鈕左邊的直連捷徑同理（輪詢等玩家進任一房間）。
        adapter.onNav((r) => this.#onNav(r));
        await this.#syncNav();
        // 渦戰裡的投降鈕同理（輪詢等玩家開打渦戰）。
        adapter.onRaidSurrender((r) => this.#onRaidSurrender(r));
        await this.#syncRaidSurrender();
        // 卡面替換同理（輪詢等卡面圖集載進來）。清單是空的就什麼都不裝。
        adapter.onCardArt((r) => this.#onCardArt(r));
        await this.#syncCardArt();
        // 開機資料檔的防護（輪詢等 Initialize 跑完；CDN 回錯沒載成的自己補抓）。
        adapter.onAssetRepair((r) => this.#onAssetRepair(r));
        await this.#syncAssetGuard();
        // 官方請求逾時把畫面鎖死時自己解開（聽 unhandledrejection，不輪詢）。
        adapter.onInputRescue((r) => this.#onInputRescue(r));
        await this.#syncInputRescue();
        // 牌組編輯的滾輪翻頁（輪詢等玩家進牌組編輯）。
        await this.#syncEditWheel();
        // 牌譜錄製（包 MainA 的 init，等下一場；正在打的那場走輪詢、標成中途接上）。
        adapter.onKifu((r) => this.#onKifu(r));
        await this.#syncKifu();
        // 記牌面板（同樣包 MainA 的 init 等下一場）。
        adapter.onCardCount((r) => this.#onCardCount(r));
        await this.#syncCardCount();
        // 物品欄＋渦房／任務房的物品捷徑（輪詢等面板類別載進來、等玩家進房）。
        await this.#syncItemPanel();
        // 任務地圖的寶箱標註（輪詢等玩家開任務地圖）＋學 HighLow 的開始星數。
        adapter.onQuestBonus((r) => this.#onQuestBonus(r));
        await this.#syncQuestTreasure();
        // 渦房的獎勵標記同理（輪詢等玩家進渦房）。公開渦的 TL 另外每 30 秒
        // 從 ulgg 拉一次，只在玩家人在渦房時拉。
        adapter.onRaidCodes((r) => this.#onRaidCodes(r.codes));
        adapter.onRaidAutoDelete((r) => this.#onRaidAutoDelete(r));
        adapter.onRaidAutoDeleteSetting((r) => this.#onRaidAutoDeleteSetting(r));
        adapter.onRaidDiscover((r) => this.#onRaidDiscover(r));
        adapter.onRaidBattle((r) => this.#onRaidBattle(toBattleRecord(r)));
        adapter.onRaidLearn((r) => this.#onRaidLearn(r));
        // 玩家按了渦房的更新鈕：頁面已經照官方重進渦房送了三則讀取，這邊跟著馬上重查雲端
        adapter.onRaidRefresh(() => void this.#refreshRaidPublic());
        adapter.onRaidStage(() => {
          void this.#reportStagesNow();
          void this.#pushRaidFeedNow();
        });
        adapter.onRaidTrack((r) => this.#onRaidTrack(r));
        await this.#syncRaidView();
        this.#startRaidPublicPoll();
        // 渦擊破結算的 OK 面板：包的是原型，連上就能裝。
        adapter.onRaidReward((r) => this.#onRaidReward(r));
        adapter.onRaidItemDelta((r) => this.#onRaidItemDelta(r));
        adapter.onRaidRewardMode((r) => this.#onRaidRewardMode(r));
        // 渦房的 History 鈕：紀錄在這邊，整理好交給同一支腳本的歷史面板
        adapter.onRaidHistory(() => void this.#showRaidHistory());
        await this.#syncRaidReward();
        // 畫面設定（解析度／畫面大小）＋ Option 的 plugin 分頁：腳本自己等 game 建好。
        adapter.onDisplaySettings((r) => this.#onDisplaySettings(r));
        adapter.onDisplayFullscreen((r) => void this.#onDisplayFullscreen(r));
        adapter.onDisplayWindow((r) => void this.#onDisplayWindow(r));
        await this.#syncDisplay();
        // 牌組庫的介面同理（也是輪詢等玩家進 Edit 畫面）。⚠ 這時候多半還沒有
        // 狀態可以裝 —— 托盤要先讀到帳號指紋才知道載哪一份庫，而那要等遊戲
        // 起來。真正裝上去的是托盤那邊的 `setDeckEditState()`。
        adapter.onDeckEditReport((r) => this.#onDeckEditReport(r));
        await this.#syncDeckEdit();
        // 房間偵測與開戰閘門。⚠ 這支**不需要等狀態**（它自己輪詢等場景），
        // 而且一定要在這裡裝：玩家可能一連上就人在任務房裡按 START。
        adapter.onRoomGateReport((r) => this.#onRoomGateReport(r));
        await this.#syncRoomGate();

        // ⚠ 不必等到進對戰。沒有 socket 也裝得上（回 waiting），頁面每 200ms
        // 自己補掛 —— 「先開插件再開遊戲」才是玩家實際的順序。
        await adapter.installOkPatch({
          hold: this.#status.agreed.readyEnabled,
          readyTint: this.#readyTint,
        });
        // 重新接上時協商結果可能已經是 3×，頁面卻是全新的 —— 這裡補上。
        await this.#syncSpeed();

        const runner = new ArbiterRunner(adapter.asPageBridge(), {
          config: {
            policy: this.#options.policy ?? "either",
            deadlineSeconds: this.#options.deadlineSeconds ?? DEFAULT_DEADLINE_SECONDS,
          },
          capSecondsFor: (hazard) => this.#capFor(hazard),
          onAnnounceReady: (ready) => this.#link?.client.announceReady(ready),
          onAnnounceForceEnd: () => {
            const reason: ForceReason = this.#status.hazard ? "hazard-cap" : "agreed-cap";
            this.#link?.client.announceForceEnd(reason);
          },
          // ⚠ 原始 room id 到這裡為止 —— 送出去的只有雜湊（§12）。
          // `null` = 離開對戰（回大廳，或去打任務／渦）→ 直接退出那間房，
          // 否則會沿用上一場的配對，讓 NPC 戰也拿到 both-ready。
          onRoomChange: (room) => {
            this.#link?.client.setRoom(room === null ? null : roomKey(room));
            // ⚠ 這一行是玩家唯一看得到「握手真的解除了」的證據。2026-08-20
            // 修的正是它沒發生：戰鬥打完了，側通道還停在上一場的房裡。
            // **不要寫房號**（§12），只講事件本身。
            if (room === null) this.#log("· 離開對戰 —— 已退出側通道的房間（握手解除）");
          },
          onModeChange: ({ pvp, rule }) => {
            this.#emit({ pvp, rule });
            // 只在**進**了非對戰時講一句。玩家看到「已配對」卻沒反應時，
            // 這一行是唯一告訴他原因的東西。
            if (!pvp && rule !== null) {
              this.#log(`· ${describeRule(rule)}—— 準備與秒數都不生效（只對真人對戰）`);
            }
          },
          /**
           * 遊戲重載把 patch 沖掉了 → 重裝。
           *
           * ⚠ 這條路**不會**觸發重連（CDP 連線還好好的），所以沒有別人會來救。
           * 節流是必要的：tick 每秒四次，不擋的話重載的那幾秒會連發十幾次
           * `Runtime.evaluate`，而每一次都在頁面上重跑一次安裝腳本。
           */
          onPatchLost: () => void this.#reinstall(adapter),
          // 托盤的「對戰中」與自動更新的「等對戰結束」都看這個；NPC 戰沒有 onStep，
          // 只靠下面那條的話打完永遠停在 true（見 RunnerOptions.onArmedChange）
          onArmedChange: (armed) => this.#emit({ armed }),
          onError: (err) => this.#emit({ error: err.message }),
          onStep: () => {
            const runnerNow = this.#runner;
            if (runnerNow === null) return;
            this.#emit({
              seat: runnerNow.seat,
              armed: runnerNow.armed,
              hazard: runnerNow.hazard,
              capSeconds: this.#capFor(runnerNow.hazard),
            });
          },
        });
        this.#runner = runner;
        await runner.start();
        this.#emit({ seat: runner.seat, armed: runner.armed });

        const reason = await Promise.race([lost, stopped.then(() => null)]);
        runner.stop();
        this.#runner = null;
        // ⚠ 模式也要清掉。留著「上一次是對戰」會讓重連後的第一段時間 UI 說
        // 功能生效中，而那時根本還沒問過頁面。
        this.#emit({
          connected: false,
          armed: false,
          seat: null,
          speedApplied: null,
          pvp: false,
          rule: null,
          // 埠也要清掉：關掉遊戲再開有可能換一個，留著舊的會讓玩家拿它去 CLI 用。
          port: null,
        });

        if (reason !== null) {
          // ⚠ 這裡**不要**試著拆攔截 —— 連線已經死了，evaluate 只會再拋一次錯。
          // 頁面那邊心跳 3 秒就過期，攔截自己會停手。
          this.#log(`⟳ 連線斷了（${reason}）—— 遊戲關掉了嗎？重新連…`);
          continue;
        }

        // ⚠ **一定要拆。** 留著的話頁面上會有一個沒有鑰匙的鎖。
        try {
          const gone = await adapter.uninstallOkPatch();
          this.#log(gone === "uninstalled" ? "✓ 攔截已拆除，遊戲回到原本行為" : "（本來就沒裝）");
          // 加速沒有心跳，不拆就會一直留在頁面上直到玩家自己重載遊戲。
          await adapter.uninstallSpeedPatch();
          // ⚠ 牌組庫的選單同理，而且症狀更難懂：插件關掉之後選單還開得起來，
          // 玩家點一副牌，回報送到一個已經不存在的 binding —— **什麼都不會
          // 發生，也沒有任何錯誤訊息**。連我們自己開的那條 game 連線一起收掉。
          await adapter.uninstallDeckEdit();
          await adapter.closeDeckSocket();
          // ⚠ 牌組畫面的「自訂 ↔ 官方」開關同理：留著的話旋鈕點了會動（樂觀
          // 更新），價格卻不會換 —— 那正是「看起來像壞掉」的那一種。
          // 價格本身不動：插件關掉時畫面停在哪一邊就是哪一邊，重載一次就乾淨。
          await adapter.uninstallCostToggle();
          // ⚠ 人物篩選同理：留著的話最愛鈕點了會動，卻沒人存。拆的時候把原版
          // 那 18 張放回來、refresh 還原。
          await adapter.uninstallCharaPicker();
          // ⚠ 首頁立繪同理：留著的話愛心點了會動、擺法按 OK 卻沒人存。拆的時候
          // 多出來的立繪拿掉、官方那張放回原位、Library 那一頁叫官方重畫。
          await adapter.uninstallLobbyStand();
          // ⚠ 直連捷徑同理：留著的話按鈕還在、點了卻沒人記錄，而且貼圖白占
          // 10 MB。拆的時候連貼圖一起卸。
          await adapter.uninstallNavPatch();
          // ⚠ 渦戰投降鈕同理：留著的話白旗還在、按了卻沒人記錄；拆的時候把
          // 官方 handler 掛回去、白旗藏回去。
          await adapter.uninstallRaidSurrenderPatch();
          // ⚠ 卡面替換同理：插件關掉就該看到官方卡面。拆的時候原本的格子放回去、
          // 多加的貼圖銷毀。
          await adapter.uninstallCardArtPatch();
          // 開機資料防護：只停輪詢，補進快取的資料留著（那本來就是遊戲該有的）。
          await adapter.uninstallAssetGuard();
          // 畫面解鎖：收監聽。
          await adapter.uninstallInputRescue();
          // 滾輪翻頁：停輪詢、收監聽。
          await adapter.uninstallEditWheel();
          // 牌譜：正在錄的那場先收尾送出，再還原 MainA 的 init／game_result。
          await adapter.uninstallKifu();
          // 記牌面板：拆監聽、收面板。
          await adapter.uninstallCardCount();
          // ⚠ 物品欄同理：留著的話捷徑還在、官方的好友與物品鈕藏著，開關卻沒人管了。
          // 拆的時候把兩顆官方鈕放回來、面板類別還原。
          await adapter.uninstallItemPanelPatch();
          // ⚠ 寶箱標註同理：留著的話卡面還畫在任務地圖上、開關卻沒人管了。
          await adapter.uninstallQuestTreasurePatch();
          // ⚠ 暗房預覽同理：插件關掉就該看到官方的預覽。拆的時候 create_preview
          // 與 socket.fetch 還給官方、勾選與持有數拆掉、調暗的卡恢復。
          await adapter.uninstallLotPatch();
          // ⚠ 渦房的獎勵標記同理：留著的話圖示還在、地圖渦還是我們的顏色，
          // 但托盤已經不會再推公開渦表。拆的時候把地圖渦換回官方貼圖。
          this.#stopRaidPublicPoll();
          await adapter.uninstallRaidViewPatch();
          // ⚠ 渦擊破結算同理：留著的話摘要面板還會開、模式切了卻沒人存。
          await adapter.uninstallRaidRewardPatch();
          // ⚠ 畫面設定同理：留著的話 plugin 分頁還在、改了卻沒人存。拆的時候
          // 緩衝、視窗大小、全螢幕全部還原成官方。
          await adapter.uninstallDisplayPatch();
          await adapter.resetShellDisplay();
        } catch (err) {
          this.#log(`✗ 拆不掉攔截：${describe(err)}（遊戲重載一次就會乾淨）`);
        }
      } catch (err) {
        this.#runner?.stop();
        this.#runner = null;
        this.#emit({ connected: false, error: describe(err), speedApplied: null });
        if (this.#stopping) break;
        await sleep(CONNECT_RETRY_MS);
      } finally {
        this.#stopRaidPublicPoll();
        this.#adapter = null;
        await adapter.disconnect();
      }
    }
  }

  /** 同一時間只重裝一次，而且兩次之間至少隔這麼久。 */
  #reinstalling = false;
  #lastReinstall = 0;

  async #reinstall(adapter: ReturnType<typeof createCdpAdapter>): Promise<void> {
    const now = Date.now();
    if (this.#reinstalling || now - this.#lastReinstall < REINSTALL_COOLDOWN_MS) return;
    this.#reinstalling = true;
    this.#lastReinstall = now;
    try {
      const status = await adapter.installOkPatch({
        hold: this.#status.agreed.readyEnabled,
        readyTint: this.#readyTint,
      });
      this.#log(`⟳ 遊戲重載過，攔截已重新裝上（${status}）`);
      this.#emit({ error: null });
      // ⚠ 要在下面那串補裝（尤其是 #syncRoomGate）之前叫，見 `onPageReload`。
      try {
        this.#options.onPageReload?.();
      } catch {
        // §9.1：訂閱者出錯不得讓插件或遊戲崩潰。
      }
      // ⚠ 重載把罰則補丁也沖掉了（它是 evaluate 裝的）。不補的話症狀是
      // 「牌組畫面的罰 C 突然變回原版」，而玩家不會把它跟重載連在一起。
      await this.#syncPenalty();
      // ⚠ 開關也是。症狀是「標題列那顆開關不見了」。
      await this.#syncCostToggle();
      // ⚠ 人物篩選也是。症狀是「[Chara] 鈕與最愛卡片鈕不見了」。
      await this.#syncCharaPicker();
      // ⚠ 首頁立繪也是。症狀是「首頁只剩一張、擺法變回官方的」。
      await this.#syncLobbyStand();
      // ⚠ 重載把加速也沖掉了。不補的話症狀是「打到一半突然變回原速」，
      // 而玩家完全不會把它跟「剛剛重載過」連在一起。
      await this.#syncSpeed();
      // ⚠ 隱藏地圖也是。症狀是「開房選單又只剩官方那 11 項」。
      await this.#syncHiddenStages();
      // ⚠ 大廳的快速比賽也是 `evaluate` 裝的。少了這一行，症狀是「按鈕有時候
      // 沒出現」—— 而「有時候」正好就是**我們自己重載過**的那些時候
      // （卡片價格要套用時會重載一次），所以它比看起來常見得多。
      await this.#syncLobby();
      // ⚠ 贈送次數也是。症狀是「那個數字有時候不見」，而「有時候」正好是
      // 我們自己重載過的那些時候。
      await this.#syncPresent();
      // ⚠ 商店的數量檔位也是。症狀是「下拉又只剩 1..20」。
      await this.#syncShop();
      // ⚠ 暗房預覽也是。症狀是「已有的娃娃又不暗了、勾選不見了」。
      await this.#syncLot();
      // ⚠ 直連捷徑也是。症狀是「返回鈕左邊那四顆不見了」。
      await this.#syncNav();
      // ⚠ 渦戰投降鈕也是。症狀是「這一場渦戰白旗不見了」。
      await this.#syncRaidSurrender();
      // ⚠ 卡面替換也是。症狀是「重載後卡面又變回官方的」—— 而套用自訂 COST
      // 時我們自己就會重載一次。
      await this.#syncCardArt();
      // ⚠ 開機資料防護也是，而且重載正是它要盯的那一刻（CDN 回錯就發生在開機）。
      // 症狀是「牌組編輯事件卡擠在左上角、直連圖示不見」。
      await this.#syncAssetGuard();
      // ⚠ 畫面解鎖也是。症狀是「又開始點不動、只能重載」。
      await this.#syncInputRescue();
      // ⚠ 滾輪翻頁也是。症狀是「重載之後牌組編輯滾滾輪沒反應」。
      await this.#syncEditWheel();
      // ⚠ 牌譜錄製也是。症狀是「重載之後打的都沒有牌譜」，而且一行錯誤都沒有。
      await this.#syncKifu();
      // ⚠ 記牌面板也是。症狀是「重載之後記牌面板不見了」。
      await this.#syncCardCount();
      // ⚠ 物品欄也是。症狀是「渦房的物品捷徑不見了、好友與物品鈕又回來了」。
      await this.#syncItemPanel();
      // ⚠ 寶箱標註也是。症狀是「任務地圖上的卡面不見了」。
      await this.#syncQuestTreasure();
      // ⚠ 渦房的獎勵標記也是。症狀是「清單上的碎片圖示不見了、地圖渦又變回
      // 紅藍兩色」。
      await this.#syncRaidView();
      // ⚠ 渦擊破結算的 OK 面板也是。症狀是「又回到一頁一頁按」。
      await this.#syncRaidReward();
      // ⚠ 畫面設定也是。症狀是「重載後畫面又糊了、Option 少了 plugin 分頁」。
      await this.#syncDisplay();
      // ⚠ 牌組庫的介面也是。少了這一行，症狀是「牌盒點不開了」，而玩家同樣
      // 不會把它跟「剛剛重載過」連在一起。
      await this.#syncDeckEdit();
      // ⚠⚠ 房間偵測與開戰閘門也是 —— 而且**這一支漏掉的代價最大**。2026-09-12
      // 實機：套用自訂 COST 時我們自己重載了一次遊戲，之後進任務房／渦房
      // 牌盒與牌組都還停在上一房，開戰閘門也不在 —— 頁面上 `__ulrRoomGate`
      // 整個是 undefined，而托盤一行錯誤都沒有（換房回報是頁面主動發的，
      // 頁面上沒有腳本就什麼都不會發生）。
      await this.#syncRoomGate();
    } catch (err) {
      // 連線多半也快死了 —— 那條路會走重連，這裡安靜退場就好。
      this.#emit({ error: `重裝攔截失敗：${describe(err)}` });
    } finally {
      this.#reinstalling = false;
    }
  }

  #onPageReport(report: OkPatchReport): void {
    if (report.type === "ok-patch-error") {
      this.#emit({ error: report.reason });
      return;
    }
    if (report.type === "ok-patch-rearmed") {
      this.#log(`⟳ 換場，攔截已重新掛上  座位=${report.seat ?? "(還不知道)"}`);
      return;
    }
    if (report.type === "ok-released") {
      // ⚠ `failsafe` 代表連心跳都沒發揮作用 —— 最後一道防線，不該常發生。
      const label: Record<string, string> = {
        arbiter: "仲裁放行",
        forced: "約定秒數到了（替你按的）",
        "phase-ended": "階段結束",
        "node-gone": "⚠ 心跳過期",
        failsafe: "⚠ 失效保護",
        reinstall: "換版",
        uninstall: "拆除",
      };
      const what = label[report.by] ?? report.by;
      this.#emit({ lastSend: what });
      this.#log(`→ 送出 OK（${what}，壓了 ${(report.heldMs / 1000).toFixed(1)}s）`);
    }
  }

  /**
   * 一直等到連得上為止。回傳分頁標題；被 `stop()` 打斷就回 `null`。
   *
   * ⚠ 沒有次數上限是刻意的：玩家什麼時候開遊戲、開幾次、中途關掉再開，
   * 都不該讓插件自己結束。
   */
  async #openWhenReady(): Promise<{
    adapter: ReturnType<typeof createCdpAdapter>;
    title: string;
    port: number;
  } | null> {
    const preferred = this.#preferredPort();
    const userDataDir = this.#options.userDataDir;

    for (let attempt = 1; !this.#stopping; attempt++) {
      // ⚠ **解析要在迴圈裡面。** 玩家的順序常常是「先開插件、再開遊戲」，
      // 而遊戲挑到哪個埠是它啟動時才決定的 —— 在迴圈外面解析一次，就等於
      // 用「遊戲還沒開」那一刻的答案connect一輩子。
      const resolved = await resolveDebugPort({ port: preferred, userDataDir });
      const port = resolved?.port ?? preferred;
      // 只看檔案、檔案又沒有活的埠：沒有東西可以連，跟連不上走同一條路。
      const adapter = port === undefined ? null : createCdpAdapter({ port });

      try {
        if (adapter === null || port === undefined) {
          throw new Error("客戶端沒有留下可以連的 DevToolsActivePort");
        }
        const session = await adapter.connect();
        // 桌面版重載的空檔只接得到外殼：畫面大小先套，不等遊戲（見 adapter 那支的說明）
        await adapter.applyDisplayToAttachedShell(this.#display).catch(() => null);
        await adapter.waitForGame();
        if (preferred !== undefined && port !== preferred) {
          // 這件事一定要講。玩家設定裡看到的是 preferred，而之後所有指令
          // （CLI 的 --port、arbiter、probe）要接的是這一個。
          this.#log(
            `ℹ :${preferred} 沒有回應，改用客戶端自己記下的 :${port}（DevToolsActivePort）`,
          );
        }
        return { adapter, title: session.title, port };
      } catch (err) {
        // 連不上就把這一輪的 adapter 收乾淨，不要留著等 GC。
        await adapter?.disconnect().catch(() => {});
        // 桌面版重載的空檔先接到了外殼，遊戲 iframe 剛冒出來 —— 馬上重挑就接得到。
        // 不睡、也不診斷埠（埠好好的，診斷只會印出一句錯的話）。
        if (err instanceof GameFrameAppearedError) continue;
        // ⚠ 不能安靜地等。埠打錯的症狀會是「跑起來之後什麼都沒發生」，
        // 而真正的原因只在第一行閃過去。
        if (attempt === 1) this.#emit({ connected: false, error: `等遊戲…（${describe(err)}）` });

        // 「沒人在聽」「這個埠根本綁不上」「被別的程式佔走了」在原始錯誤訊息裡
        // 長得一模一樣，但玩家要做的事完全不同（等 / 換埠 / 關掉那支程式）。
        //
        // ⚠ **算出來的話要放進 `error`，不能只寫進記錄。** 玩家看的是狀態列上
        // 那句話；只寫記錄等於沒講 —— 會去翻記錄的人本來就查得出來。
        //
        // 每 30 次（約一分鐘）重算一次而不是只算一次：埠的狀況會變（別的程式
        // 剛好在這段時間起來或關掉），而停在一句過期的診斷比不講更誤導。
        if (attempt === 1 || attempt % 30 === 0) {
          void explainDebugPort({ port: preferred, userDataDir })
            .then((hint) => {
              if (this.#status.connected) return; // 這幾毫秒內接上了，別蓋掉。
              this.#log(`ℹ ${hint}`);
              this.#emit({ error: hint });
            })
            .catch(() => {});
        }
        await sleep(CONNECT_RETRY_MS);
      }
    }
    return null;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 學到的渦獎勵 → 記錄檔一行。這邊沒有道具名（名字表在遊戲快取裡），印獎勵碼
 * `類別:id×數量`，對得回 探渦.py 與結算面板。
 */
function describeLearned(e: RaidLearnedEntry): string {
  const codes = (list: readonly { type: number; id: number; value: number }[]): string =>
    list.map((i) => `${i.type}:${i.id}×${i.value}`).join("+") || "-";
  const tiers = e.ranking
    .map((t) => `${t.from}${t.to === null ? "+" : `–${t.to}`} ${codes(t.items)}`)
    .join("、");
  return `排名 ${tiers || "-"}（看過 ${e.rankSeen} 人）`;
}

/**
 * rule 字串 → 玩家看得懂的名字。
 *
 * 認不出來的照原樣印出來，**不要吞掉** —— 遊戲改版多一種模式時，那一行就是
 * 唯一的線索（而症狀會是「這個模式底下插件突然不動了」）。
 */
/** 場景名 → 玩家看得懂的房名。認不出來的照原樣印。 */
function describeScene(scene: string): string {
  const names: Record<string, string> = {
    Match: "對戰大廳",
    Quest: "任務房",
    Raid: "渦房",
    Edit: "牌組編輯",
    Shop: "商店",
    Item: "道具",
    Lot: "暗房",
    Lot_Special: "暗房",
    Library: "圖書館",
    Option: "設定",
    TutorialNewMenu: "教學",
  };
  return names[scene] ?? scene;
}

function describeRule(rule: string): string {
  const names: Record<string, string> = {
    quest: "任務",
    raid: "渦",
    event: "活動",
    duel: "對戰",
    ranked: "排名戰",
  };
  const name = names[rule];
  return name === undefined ? `非對戰模式（${rule}）` : `${name}（對手是 NPC）`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
