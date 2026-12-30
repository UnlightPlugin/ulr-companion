/**
 * 具名配置的規則（純函式，無 I/O）
 * ==================================
 * 多開的骨架。一份配置 = 「一個遊戲客戶端要怎麼接」，玩家在設定頁維護一張
 * 清單，按「開新實例」就再開一個托盤視窗綁另一份 —— MAA 的「切換配置」是
 * 同一個形狀，理由也一樣：**埠寫在命令列的話，一般玩家永遠開不了第二個。**
 *
 * ⚠ **這個檔案不 import electron。** 落地在 `profiles.ts`，規則在這裡。
 * 分開的理由跟 `arbiter-link/protocol.ts` 一樣：這裡面有三條「錯了會安靜地
 * 壞掉」的規則，而它們必須測得到 ——
 *
 * 1. **同一種客戶端只能有一份**（同種的兩份會接上同一個遊戲，見 `kindTaken`）
 * 2. **最後一份刪不掉**（清單空了視窗沒有東西可綁，而且沒有 UI 救得回來）
 * 3. `--port`／`--kind` 對不上任何配置時要開**臨時配置**，不是拒絕啟動
 */

import type { LinkPrefs } from "@ulr/arbiter-link";
import { DEFAULT_LINK_TARGET, normalizePrefs } from "@ulr/arbiter-link";
import { DEFAULT_STAGE_PICK, normalizeStagePick, RANDOM_STAGE } from "@ulr/arbiter-engine";
import type { StagePick } from "@ulr/arbiter-engine";
import { DEFAULT_KIFU_RECORD_MODES, normalizeKifuRecordModes } from "@ulr/kifu";
import type { KifuRecordModes } from "@ulr/kifu";
import {
  browserProfileDir,
  DEFAULT_BONUS_CLIMB,
  DEFAULT_BONUS_ITEM_ORDER,
  DEFAULT_BONUS_ITEM_PLACE,
  DEFAULT_CHARA_PICKER_MODE,
  DEFAULT_DISPLAY_STATE,
  DEFAULT_RAID_REWARD_MODE,
  desktopUserDataDir,
  isBonusItemOrder,
  isBonusItemPlace,
  isCharaPickerMode,
  isCharaRarityView,
  isQuestPanelMode,
  isRaidRewardMode,
  isRenderMode,
  isSizeMode,
  legacyRaidDiscoverRules,
  normalizeBonusClimb,
  normalizeRaidDiscoverRules,
  normalizeTint,
} from "@ulr/cdp-adapter";
import type {
  BonusClimbConfig,
  BonusItemOrder,
  BonusItemPlace,
  CharaPickerMode,
  CharaRarityView,
  DisplayState,
  QuestPanelMode,
  RaidDiscoverAction,
  RaidRewardMode,
} from "@ulr/cdp-adapter";

/**
 * 客戶端種類。不影響接線方式（三種都是 CDP），影響的是
 * **`DevToolsActivePort` 去哪裡找、以及畫面上叫它什麼**。
 *
 * ⚠ **瀏覽器是照種類分的，不是一個籠統的「網頁版」。** Chrome 與 Edge 各有
 * 自己的 profile 目錄與首選埠（`@ulr/cdp-adapter` 的 `BrowserFamily`），所以
 * 兩個瀏覽器可以同時各掛一個帳號。合成一種的話有兩個安靜的壞法：兩份配置
 * 撞同一個 user-data-dir（後開的那個瀏覽器只會在前一個裡開分頁，
 * `--remote-debugging-port` 整個被忽略），而埠回退會從**同一個**
 * `DevToolsActivePort` 讀，於是 Edge 那份配置接到 Chrome 的遊戲去 ——
 * 畫面上一切正常，只是你改的是另一個帳號的牌組。
 *
 * ⚠ 舊設定檔的 `"web"` 一律遷成 `"chrome"`（見 `normalizeProfile`）——
 * 那時候那條路開的就是 `findBrowser()` 挑到的第一個，而它幾乎一定是 Chrome，
 * 目錄也是 `~\ulr-cdp-profile`。遷成 Edge 的話既有使用者會接不上。
 */
export type ClientKind = "desktop" | "chrome" | "edge";

/** 畫面上叫它什麼。托盤、配置表、狀態頁共用同一份措辭。 */
export function clientLabel(kind: ClientKind): string {
  return kind === "chrome" ? "Chrome" : kind === "edge" ? "Edge" : "桌面版";
}

/** 這一種是不是瀏覽器（相對於桌面版那個 Electron 客戶端）。 */
export function isBrowserKind(kind: ClientKind): boolean {
  return kind === "chrome" || kind === "edge";
}

/** COST 規則的來源。詳見 {@link Profile.costRuleMode}。 */
export type CostRuleMode = "default" | "file" | "off";

/**
 * 新裝、以及**所有舊設定檔沒選過規則的人**都是這個。
 *
 * ⚠ 這個常數改成 `off` 就等於把「裝上去就有規則」整個關掉 —— 它不是隨手挑的
 * 預設值，是這個功能的全部。
 */
export const DEFAULT_COST_RULE_MODE: CostRuleMode = "default";

/**
 * 自動配對開房時要用的設定。**現在只剩一格：這一場開在哪。**
 *
 * ⚠ **一定要記在設定檔裡。** 這是玩家的偏好，而自動配對是「按一顆按鈕就開打」
 * 的功能 —— 每次重開插件都要重選一次的話，那顆按鈕就不是一顆按鈕了。
 *
 * ⚠ **沒有房名這一格。** 房名是系統照「規則名 + 檔位」組的（`buildRoomName`），
 * 因為自動配對要取代亞歷山卓城的快速比賽，而那邊的房名長這樣：
 * `Quickmatch [COST:57]` —— 大廳裡的人一眼就看得出那是哪一檔。讓玩家自己取的話
 * 那個資訊就沒了，而它正是這個功能能不能取代亞城的關鍵。
 *
 * ⚠ **沒有「對戰規則」與「牌組Cost限制 ±N」這兩格。** 插件開的房固定 3vs3、
 * 固定不設 ±N（`@ulr/arbiter-engine` 的 `ROOM_MULTI` 與 `ROOM_DECK_COST_BAND`）。
 * 3vs3 那格還特別貴 —— 它**進配對鍵**，留著等於把本來就不多的人潮劈成兩半。
 *
 * ⚠ **也沒有「約定 COST 檔位」了（WP-18）。** 檔位改成**照牌組算**：落在官方
 * 三檔裡就用那一檔，落在外面就用這副牌自己那一檔（`bandForTotal`）。玩家自己
 * 填一個數字是「約戰」的用法，而這個功能是快速比賽 —— 亞城不讓人填，按下去
 * 伺服器就照你的牌組把你放進某一檔。填得跟對手不一樣還會**物理上配不到人**
 * （那個數字進配對鍵），而畫面上兩邊都只寫著「排隊中」。
 */
export interface MatchPrefs {
  /**
   * 這一場開在哪 —— `arcadia`（插件從亞城池抽）、`official`（伺服器抽），
   * 或是一個三位數的地點代號（`000`~`009`、`011`~`014`）。
   *
   * ⚠ **指定一張不等於就開在那張。** 開房的只有 host，所以任何一方指定的地圖
   * 對另一邊都是單方面的。協商規則見 `@ulr/arbiter-engine` 的 `negotiateStage`：
   * 亞城隨機 ＞ 官方隨機 ＞ 指定的地圖，兩邊各指一張時擲骰子。
   */
  stage: StagePick;
  /**
   * `stage` 用的是哪一套代號。**一律寫 2**（2026-09-23 改版後那一套）。
   *
   * ⚠ 這一格存在的理由是 `"014"`：改版前它是「官方隨機」，改版後是聖域的凱旋門。
   * 沒有這一格的設定檔分不出是哪一個，只能照舊的意思搬（見 {@link normalizeStage}）。
   */
  stageCodes: 2;
}

/** 新裝就是這樣：亞城池抽地點。 */
export const DEFAULT_MATCH_PREFS: MatchPrefs = {
  stage: DEFAULT_STAGE_PICK,
  stageCodes: 2,
};

/**
 * 2026-09-23 改版前的地點代號 → 現在的。隱藏地圖整段往後挪了一格（見
 * `@ulr/cdp-adapter` 的 `HIDDEN_STAGES`），`014` 是當時的「官方隨機」。
 */
const LEGACY_STAGE_CODES: Readonly<Record<string, StagePick>> = {
  "010": "011",
  "011": "012",
  "012": "013",
  "013": "014",
  "014": "official",
};

/**
 * 設定檔裡那一格 → 現在的選擇。
 *
 * ⚠ **要搬，不能直接丟。** 直接丟的話每個既有使用者升級之後都會被拉回預設。
 * 沒有 `stageCodes: 2` 的設定檔是改版前寫的：`014` 對應 `official`（他明確說過
 * 「不要插件替我抽」），`010`〜`013` 是當時的隱藏地圖，搬到同一張圖現在的代號。
 */
function normalizeStage(raw: unknown, codes: unknown): StagePick {
  if (codes !== 2 && typeof raw === "string") {
    const moved = LEGACY_STAGE_CODES[raw];
    if (moved !== undefined) return moved;
  }
  if (raw === RANDOM_STAGE) return "official";
  return normalizeStagePick(raw);
}

export function normalizeMatchPrefs(raw: unknown): MatchPrefs {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_MATCH_PREFS };
  const r = raw as Record<string, unknown>;
  return {
    // ⚠ 舊設定檔的 `roomName`、`multi`、`bandOn`/`band`、`limitOn`/`limit` 刻意
    // **不搬過來**（連讀都不讀）。它們現在全都是系統決定的，留一個沒人用的欄位
    // 在設定檔裡只會讓下一個讀這支的人以為它還有效。
    //
    // ⚠ 這對**填過約定檔位的人是一次行為改變**：他下次排隊排的是牌組算出來的
    // 那一檔。那是刻意的（見 `MatchPrefs` 的說明），而且是**唯一**誠實的做法
    // —— 悄悄沿用舊值的話，他會排在一條沒有 UI 顯示、也沒有 UI 改得掉的隊伍上。
    stage: normalizeStage(r["stage"], r["stageCodes"]),
    stageCodes: 2,
  };
}

export interface Profile {
  /** 穩定識別。改名不會換 id —— 命令列參數帶的是它。 */
  id: string;
  name: string;
  /**
   * 這個實例的資料夾名（`%APPDATA%\ulr-companion\<dataDir>`，`main.ts` 的 userData
   * 分離＋單一實例鎖都靠它）。玩家看不到。
   *
   * ⚠ 2026-10-10 以前配置有一格「遊戲埠」，而它同時是實例身分（資料夾叫
   * `port-59222`）。埠拿掉之後**舊配置沿用那個資料夾名**，不搬檔：搬的話正在跑的
   * 舊版會抓著檔案（EBUSY），而且新舊兩版會分到不同的鎖、同時接上同一個遊戲。
   * 新建的配置是 `profile-<id>`。
   */
  dataDir: string;
  /**
   * 命令列 `--port` 明確指定的埠。**只活在那一次啟動、不落地**（臨時配置才有）。
   * 沒有的話引擎只讀 `DevToolsActivePort` —— 標準作業流程是 `--remote-debugging-port=0`。
   */
  cliPort?: number;
  /**
   * 中間人在哪。**要跟對手指到同一個**，所以存下來的配置一律是雲端。
   *
   * ⚠ **畫面上不給改**（玩家 2026-10-04），設定檔裡寫了別的也會被讀回雲端
   * （見 `normalizeProfile()`）。唯一的例外是命令列的 `--link`，只活在那一次
   * 啟動裡、不落地 —— 開發時雙開測試用 `--link local`。
   *
   * 一個字串而不是埠號，因為它有兩種可能：`local` = 同一台電腦上的另一個插件
   * （雙開）；`wss://…` = 雲端的中間人，那才配得到真正的對手。解析在
   * `parseLinkTarget()`。
   */
  link: string;
  kind: ClientKind;
  prefs: LinkPrefs;
  /**
   * 準備中把 OK 鈕染成什麼顏色。`null` = 不染色（官方原本的樣子），預設。
   *
   * ⚠ **跟 `prefs` 分開放。** `prefs` 是 `LinkPrefs`，那是會送給對手協商的
   * 東西；顏色只改我自己畫面上的一個像素，對手看不到也拿不到好處。混在一起
   * 的話，改個顏色就會觸發一次協商廣播。
   */
  readyTint: number | null;
  /**
   * COST 規則從哪裡來。
   *
   * | 值        | 意思                                                          |
   * | --------- | ------------------------------------------------------------- |
   * | `default` | 插件附的那一份（會自己更新，見 `rule-feed.ts`）。**預設值**    |
   * | `file`    | 玩家自己選的檔（`costRulePath`）                               |
   * | `off`     | 不套用，遊戲顯示原版數字                                       |
   *
   * ⚠ **舊設定檔沒有這一欄，一律遷成 `default`（選過檔的人是 `file`）。**
   * 這是一次行為改變：升級之後，從來沒選過規則的人會**開始看到自訂數字**。
   * 那是刻意的 —— 自訂 COST 要成為一個環境，就不能要求每個人先做一次設定，
   * 而「先自己去選一份規則檔」正是絕大多數人不會做的那一步。
   *
   * ⚠ `off` 一定要是一個**明確的值**，不能用「路徑是 null」代表。兩者混在
   * 一起的話，玩家按「停用」之後下次開機又會被預設規則套回去，而畫面上寫著
   * 「已停用」。
   */
  costRuleMode: CostRuleMode;
  /**
   * 自訂 COST 規則檔的路徑。`null` = 沒選過檔。
   *
   * ⚠ 這一格**只在 `costRuleMode === "file"` 時有意義**。留著路徑不清掉是
   * 刻意的：玩家從自己的檔切到預設、再切回來時不必重選一次。
   *
   * ⚠ 存**路徑**而不是規則內容。理由有兩個：規則檔有 700 個鍵，塞進設定檔
   * 會讓它膨脹到幾十 KB 且每次存檔都重寫；而且玩家在外面改了那個檔之後，
   * 存路徑的話重開就是新的，存內容的話會安靜地跑舊規則。
   *
   * 代價是檔案被刪或搬走時要處理 —— `main.ts` 載入失敗時會清成 `null`
   * 並在記錄裡講一句，不是安靜地當作沒選。
   */
  costRulePath: string | null;
  /**
   * 遊戲畫面上套不套自訂 COST（迪特赫姆的價格／罰則、牌組編輯的 COST 開關）。
   * 預設**關閉**（玩家 2026-10-11 訂的）。
   *
   * ⚠ 跟 `costRuleMode: "off"` 不是同一件事。那個是「沒有規則」，自動配對也跟著
   * 不能用；這一格關著時規則照樣載著給配對用，只是不交給遊戲畫面 —— 迪城與牌組
   * 編輯都是官方價，牌組編輯標題列那顆「自訂 ↔ 官方」開關也不畫。
   */
  customCostInGame: boolean;
  /**
   * 把隱藏地圖（010~013）加進遊戲自己的開房選單。預設**關閉**。
   *
   * ⚠ 一定要記在配置裡。補丁是 `Runtime.evaluate` 裝的，**遊戲一重載就沒了**
   * —— 不記的話玩家隔天開遊戲會發現選單又只剩官方那 11 項，而他不會把這件事
   * 跟「重載過」連在一起，只會覺得功能壞了。
   *
   * ⚠ 這是**每一份配置各自的**，跟 `launchAtLogin` 那種全域選項不同：兩個
   * 客戶端可以一個開一個關。
   */
  hiddenStages: boolean;
  /**
   * 自動配對的開房設定（房名、地點、上限…）。
   *
   * ⚠ 跟 `prefs`（會送給對手協商的那些）分開放：這裡的東西**只影響我這一邊
   * 怎麼開房**，對手看到的是開好的房。地點是唯一會被協商的，而協商發生在
   * 配對成立之後，不是在這裡。
   */
  match: MatchPrefs;
  /**
   * 「編輯 COST」裡按一下上下鍵動多少（解析度）。
   *
   * ⚠ 預設是 **1**，不是 0.01。`step` 同時決定上下鍵與滾輪的幅度，而 COST 幾乎
   * 都是整數 —— 0.01 的意思是「把一張卡從 13 調到 14 要按一百次」。要小數的
   * 場合真的有（壓 C 邊界那種 x.99），所以做成可調而不是寫死。
   *
   * ⚠ 一定要記在配置裡。這是每次開編輯器都會用到的東西，每次都要重設一遍的
   * 偏好等於沒有這個功能。
   */
  editStep: number;
  /**
   * 「最小單位」檢查用的值。**0 = 不檢查**，預設。
   *
   * ⚠ 這**不是規則檔的欄位**，是編輯器的工具設定 —— 完整理由見
   * {@link normalizeEditUnit}。作者要讓別人知道自己用什麼單位，寫進**描述**。
   */
  editUnit: number;
  /**
   * 切了牌組之後**等幾秒才寫進伺服器**。預設 3。
   *
   * ## 為什麼要有這個等待
   *
   * 寫進伺服器是一來一回再讀回來對過，實測一秒以上。玩家在選單裡連按 ◀▶
   * 找牌組時，每一下都寫的話他等的是「按幾下 × 一秒」，而且那些只是路過的
   * 牌組每一副都真的躺到伺服器上過。等他停住才寫，這兩件事同時消失。
   *
   * ⚠ **這不影響他眼睛看到的東西。** 人在牌組編輯畫面時，點下去是即時換的
   * （只寫客戶端記憶體，一次網路都不跑）—— 等的只有伺服器那一份。
   *
   * ⚠ **也不影響開戰。** 按下開戰／開始任務時會攔下來立刻寫完再放行
   * （`patch-room-gate.ts`），所以等待秒數設多長都不會用錯牌組上場。
   *
   * ⚠ 舊設定檔沒有這一欄 → 3 秒（`DEFAULT_APPLY_DELAY_SECONDS`）。
   */
  applyDelaySeconds: number;
  /**
   * 牌組庫存到雲端、同一個角色在不同電腦上同步（`deck-sync.ts`）。預設**開**。
   *
   * 玩家 2026-09-13：「使用的牌組要存到雲端，不同電腦登入同個角色時，要同步。用角色 ID。」
   * 雲端上的鍵是角色 id 的雜湊、文件裡沒有玩家名字。舊設定檔沒有這一欄 → 開。
   */
  deckCloudSync: boolean;
  /**
   * 牌組替換模式（2026-09-24 玩家要的三選一）：
   *
   * ```
   *   plugin    四房各存自訂牌組，全部經過 Deck1 切換；Deck2／Deck3 收進庫裡清空，
   *             所以每一張卡都能放進任何一副（三副共用一個卡池）
   *   official  四房各有自己的官方三牌組（庫裡那一房的前三副），進房時三格一起換；
   *             三副合起來受卡池限制，跟官方一樣
   *   off       插件不碰牌組
   * ```
   *
   * 舊設定檔沒有這一欄 → `plugin`（改版前唯一的行為）。
   */
  deckMode: DeckMode;
  /**
   * 牌組編輯畫面 [Chara] 鈕：角色一覽裡每個角色用哪一張卡代表（`L1`..`L5`、
   * `R` = 最高等 R 卡），`off` = 不畫那顆鈕。手上沒有那一張就挑最接近的。
   *
   * 玩家 2026-09-26 訂的預設：L5。舊設定檔沒有這一欄 → L5。
   * 最愛卡片**不在這裡** —— 那個跟著帳號走、跟牌組一起上雲（`DeckLibrary.favorites`）。
   */
  charaPicker: CharaPickerMode;
  /**
   * 牌組編輯 Character 分頁的 [L/R] 鈕：`all` 都畫、`L` 只畫 L 卡、`R` 只畫 R 卡。
   * 玩家 2026-12-17：「偏好會記住」—— 在遊戲裡按一下就存到這裡。舊設定檔沒有 → `all`。
   */
  charaRarity: CharaRarityView;
  /**
   * 渦擊破結算的 OK 面板怎麼演：`all` 官方原樣一頁一頁按、`once` 一張摘要
   * 一顆 OK、`none` 不演（記錄檔照記）。預設 `once`。
   *
   * 只在托盤切（2026-10-05 起遊戲裡的摘要面板不再有切換鈕；回寫的那條路還留著，
   * 沒人送了）。舊設定檔沒有這一欄 → `once`。
   */
  raidRewardMode: RaidRewardMode;
  /**
   * 插件互傳渦狀態（上傳自己清單上的渦、查別人傳的）。預設**開**。
   *
   * 玩家 2026-09-13：ulgg 當主力、網站掛點時靠插件玩家互傳。雲端上只有渦碼的
   * 雜湊（見 `@ulr/arbiter-link/raid-share`），所以預設開不會把渦碼散出去。
   */
  raidShare: boolean;
  /**
   * 分享自己打渦用的隊伍（`raidShare` 也開著才真的傳）。預設**開**。
   *
   * 玩家 2026-09-13：「預設開啟分享使用的隊伍，因為在對戰房也是看得到其他房間使用的
   * 牌組的。要關閉分享的話自己去插件面板關閉。」雲端上渦碼與名字都只有雜湊。
   */
  raidTeamShare: boolean;
  /** 自動刪除 HP 歸零的渦。預設關。 */
  raidAutoDelete: boolean;
  /**
   * 關著的時候，死渦面板上要不要出現「自動刪除死渦」那顆鈕。預設開。
   * 在遊戲裡關掉自動刪除會一起關掉這個 —— 之後只能在插件視窗重新打開（玩家訂的）。
   */
  raidAutoDeletePrompt: boolean;
  /**
   * 渦房的物品捷徑：藏 FRIENDLIST／ITEM 兩顆鈕，改放回 AP 的水與渦探知機（一點就用）。
   * 預設關 —— 會藏掉官方的鈕，要的人自己開（玩家 2026-09-26：「這功能是可開關的」）。
   */
  raidItemShortcut: boolean;
  /**
   * 渦房更新鈕左邊的「History」（歷史獎勵面板）要不要畫。預設開。
   * 關掉只是不畫鈕，渦獎勵照樣記進 raid-outcomes.json（玩家 2026-10-13：要能在插件面板設）。
   */
  raidHistoryButton: boolean;
  /** 發現渦時不播開場動畫（每一種渦都一樣）。預設關（玩家 2026-10-17：跟公開分開）。 */
  raidDiscoverSkipOpening: boolean;
  /**
   * 發現渦之後照「BOSS × 碎片」做什麼（公開／僅限好友／刪除；沒寫＝不動）。鍵見
   * cdp-adapter 的 `raidDiscoverRuleKey`。預設空（玩家 2026-10-17）。
   */
  raidDiscoverRules: Record<string, RaidDiscoverAction>;
  /**
   * 規則表整個開／關。關掉時規則留著、只是不推下去（玩家 2026-10-17：「有時候要先暫時關閉」）。
   * 跳過開場不歸它管。預設關（玩家 2026-10-17：兩個開關預設都關）。
   */
  raidDiscoverRulesOn: boolean;
  /**
   * 任務房的水沙捷徑：FRIENDLIST 上方疊水與沙漏（一點就用）。
   * 預設關，跟渦房那個一樣。跟通行證捷徑分開開關（玩家 2026-09-26：「兩者分開」）。
   */
  questStackShortcut: boolean;
  /** 任務房的通行證捷徑：下方中間放通行證、標名字。預設關。 */
  questPassShortcut: boolean;
  /** 任務地圖的寶箱標註：每格旁邊畫寶箱實際是什麼。預設關（官方原樣）。 */
  questTreasureMarks: boolean;
  /**
   * 錄牌譜：每場戰鬥的事件流＋當時版本的資料表與美術存在 ~/.ulr-companion/battle。
   * 預設開（純觀測、不改遊戲行為）。
   */
  kifuRecord: boolean;
  /** 哪些場要錄（玩家 2026-12-30）：任務可只錄 BOSS，迪城與渦可只錄打 2 回合以上。預設全錄。 */
  kifuModes: KifuRecordModes;
  /** 記牌面板：戰鬥中顯示公牌還剩什麼。所有模式都開，預設開（玩家 2026-10-23）。 */
  cardCounter: boolean;
  /**
   * 任務踩到寶箱時的「獲得寶箱」面板：`show` 照官方、`auto` 看一下就自動按 OK、
   * `hide` 不顯示直接關。預設 `show`。
   */
  questRewardPanel: QuestPanelMode;
  /**
   * 任務結束的兩個確認框（任務成功／失敗、結束時拿到的新任務）。跟寶箱面板分開
   * （玩家 2026-10-08：「任務結束的兩個確認框，功能和寶箱確認框選項分開」）。預設 `show`。
   */
  questEndPanel: QuestPanelMode;
  /** 任務打完怪物跳過結算、直接回任務地圖（有獎勵遊戲的照官方）。預設關。 */
  questSkipResult: boolean;
  /** 迪城的水捷徑：FRIENDLIST 上方疊精靈／古代／魔女（一點就用）。預設關，跟另外兩房一樣。 */
  dietItemShortcut: boolean;
  /**
   * 迪城的 GEM UP：大廳那張加成圖＋倒數，上面多一行百分比。
   * 預設開 —— 只是顯示、沒有加成時什麼都不畫（玩家 2026-09-26：在迪城和小號互刷賺 GEM）。
   */
  dietGemUp: boolean;
  /** 迪城對戰按投降不跳確認框，直接投降。預設關（照官方跳確認）。玩家 2026-10-05。 */
  dietSurrenderNoConfirm: boolean;
  /**
   * 迪城對戰對手投降時不跳「對手投降了」框、略過結算，直接進獎勵遊戲。
   * 預設關（照官方）。玩家 2026-10-10：和小號互刷時小號那邊不必有人按 ok。
   */
  dietSurrenderWinSkip: boolean;
  /**
   * 對戰的投降鈕放在 MENU 外面（MENU 正下方）。預設關（留在 MENU 裡）。
   * ⚠ 放在迪特赫姆那一頁，但**渦、亞城也算**（玩家 2026-10-05）—— 渦的是插件自己那顆。
   */
  surrenderOutside: boolean;
  /**
   * 獎勵遊戲的物品捷徑：猜錯時畫一顆建議用的道具（石楠／四葉草／跳越星），
   * 一點就用。預設關，跟另外三房一樣（玩家 2026-09-27：「物品捷徑功能開關」）。
   */
  bonusItemShortcut: boolean;
  /** 獎勵遊戲差距大於 3（或小石楠用完）時先用哪一種。預設石楠5。 */
  bonusItemOrder: BonusItemOrder;
  /**
   * 獎勵遊戲的捷徑畫在哪：`above` 按鈕左上、`cover` 直接蓋在「使用物品」上
   * （玩家 2026-10-03）。開關另外看 `bonusItemShortcut`；預設上方 —— 原本就畫在那。
   */
  bonusItemPlace: BonusItemPlace;
  /**
   * 獎勵遊戲的 High／Low 跟「下一個卡片」「得到卡片」一起顯示，不必先按下一個卡片
   * （玩家 2026-10-06）。預設關。
   */
  bonusHighLow: boolean;
  /** 獎勵遊戲跳過擲骰動畫：骰子直接停在結果、其餘動畫快轉（玩家 2026-10-06）。預設關。 */
  bonusFast: boolean;
  /** 獎勵遊戲猜錯後用道具救起來，接下來的演出快轉（玩家 2026-10-08）。預設關。 */
  bonusRescueFast: boolean;
  /**
   * 獎勵遊戲按得到卡片／結束遊戲之後不看第二次結算，直接回房間（迪城、任務、渦）。
   * 有升級時照官方（玩家 2026-10-06）。預設關。
   */
  bonusSkipEnd: boolean;
  /**
   * 獎勵遊戲自動爬星：照勾選的目標替玩家爬（下一個卡片、High／Low、猜錯用道具、到了收下）。
   * 勝場、敗場各一組目標（玩家 2026-10-11）。預設關、什麼都沒勾。
   */
  bonusClimb: BonusClimbConfig;
  /**
   * 畫面設定：`render` 繪製解析度（off／auto／x2／x3）、`size` 畫面大小
   * （x1／x1.25／x1.5／x2／fullscreen）。預設關、×1 —— 跟官方一樣。
   *
   * 玩家在遊戲的 Option › plugin 分頁改的，改了會回寫到這裡。舊設定檔沒有這一欄
   * → 預設值。
   */
  display: DisplayState;
}

/** 牌組替換模式，見 {@link Profile.deckMode}。 */
export type DeckMode = "plugin" | "official" | "off";

export const DECK_MODES: readonly DeckMode[] = ["plugin", "official", "off"] as const;

/** 預設是插件模式 —— 改版前唯一的行為，已經在用的人不該被換掉。 */
export const DEFAULT_DECK_MODE: DeckMode = "plugin";

export function isDeckMode(value: unknown): value is DeckMode {
  return typeof value === "string" && (DECK_MODES as readonly string[]).includes(value);
}

/** 等候套用的預設秒數。 */
export const DEFAULT_APPLY_DELAY_SECONDS = 3;
/** 玩家設得到的範圍。0 = 不等，切了就寫。 */
export const MIN_APPLY_DELAY_SECONDS = 0;
export const MAX_APPLY_DELAY_SECONDS = 30;

/**
 * 夾一個合法的等候秒數。
 *
 * ⚠ 認不得的值一律回預設 **3**，不是 0 —— 0 的意思是「每切一下就寫一次
 * 伺服器」，那正是這個功能要消滅的行為。壞掉的設定檔不該把玩家送回那裡。
 */
export function normalizeApplyDelaySeconds(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < MIN_APPLY_DELAY_SECONDS) return DEFAULT_APPLY_DELAY_SECONDS;
  // 半秒為單位就夠了 —— 這是個「感覺」的設定，不是需要毫秒精度的東西。
  const rounded = Math.round(n * 2) / 2;
  return Math.min(rounded, MAX_APPLY_DELAY_SECONDS);
}

/**
 * 上下鍵的幅度只收這幾個 —— 但**不是下拉選單的全部**：畫面另外讓玩家自己打
 * 一個數字（見編輯 COST 那一頁）。這幾個只是快速鍵。
 */
export const EDIT_STEPS = [1, 0.5, 0.1, 0.05, 0.01] as const;
export const DEFAULT_EDIT_STEP = 1;

/**
 * 「最小單位」的快速鍵。同樣**不是全部** —— 畫面讓作者自己打一個數字。
 *
 * 為什麼是這幾個：它們都**除得盡 1**（2×0.5、4×0.25、5×0.2、10×0.1），所以
 * 一份用它們定價的表湊得出整數。0.33 那種除不盡的也填得進去（自己打），
 * 檢查照樣跑 —— 只是那時 `0.33 × 3 = 0.99`，畫面會誠實地說這件事。
 */
export const EDIT_UNITS = [1, 0.5, 0.25, 0.2, 0.1] as const;

/**
 * 檢查用的最小單位。**0 = 不檢查**，那也是預設。
 *
 * ⚠ 這是**編輯器的工具設定，不是規則檔的欄位**。規則檔裡沒有這個東西，理由
 * 有兩層：
 *
 * 1. 它是**作者端的約束**，不是比賽規則。兩份規則把這一場的每張卡定成一樣的
 *    價就是打得起來，跟作者宣告自己用 0.5 還是 0.01 無關 —— 寫進規則檔會讓
 *    它進 contentHash，於是「顆粒度改了但價格一格沒動」的兩版看起來是不同的
 *    規則（docs/match-making.md §2 整節在反對的那件事）。
 * 2. 真要讓別人知道，作者寫進**描述**就好（「編輯描述」那一頁）—— 那是給人
 *    看的自由文字，引擎永遠不解析它。
 *
 * 所以這個值跟著**玩家**走而不是跟著規則走：換一份規則來編要自己重設。
 *
 * ⚠ 跟 `editStep`（上下鍵幅度）**是兩個不同的東西**，不要合併。幅度是「我想
 * 按幾下」，單位是「這份表允許出現什麼值」—— 作者完全可能用 0.01 的幅度去微調
 * 一張最小單位 0.5 的表（然後靠檢查抓回來）。
 */
export function normalizeEditUnit(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return 0;
  // 夾到兩位小數：COST 值本身就只到兩位（`toCentiCost` 對三位小數會拋例外），
  // 一個三位小數的單位會讓每一格都判成不合，而那個結果沒有意義。
  const rounded = Math.round(n * 100) / 100;
  return rounded <= 0 ? 0 : rounded;
}

/**
 * 夾一個合法的幅度。
 *
 * ⚠ **0 與負數一定要擋掉。** `<input step="0">` 在 Chromium 裡等於「上下鍵完全
 * 不動」，而那看起來就是鍵盤壞了；負數則會讓上鍵變成往下。壞值一律退回 1。
 *
 * 上限 100：再大就不是「調價格」而是誤觸了。夾到兩位小數的理由跟價格一樣 ——
 * 三位小數的 step 會產生 `toCentiCost` 收不下的值。
 */
export function normalizeEditStep(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return DEFAULT_EDIT_STEP;
  const rounded = Math.round(n * 100) / 100;
  return rounded <= 0 ? DEFAULT_EDIT_STEP : rounded;
}

export interface ProfileStore {
  profiles: Profile[];
  /** 最後一次開的那份。下次不帶參數啟動就用它。 */
  lastUsedId: string | null;
  /**
   * 隨 Windows 開機啟動。
   *
   * ⚠ 這是**整個程式**的設定，不是某一份配置的。放在配置裡的話，玩家會遇到
   * 「我在小號那份關掉了，主帳號那份又把它打開」。
   */
  launchAtLogin: boolean;
  /** 啟動時不要跳視窗，只留托盤圖示。 */
  startMinimized: boolean;
  /**
   * 進階：同時管兩個遊戲客戶端（多開）。**預設關閉。**
   *
   * ⚠ 這是給**完全不知道有多開這回事**的玩家設計的。關著的時候整套多開的
   * 概念都不出現：沒有「配置」那一頁、托盤沒有「開新實例」、狀態列與視窗
   * 標題不寫埠號。一個玩家裝完就是一個視窗管一個遊戲，不必知道埠是什麼。
   *
   * 打開之後「配置」才出現，而且**放在設置的最後一格（關於的下面）** ——
   * 它是整個介面裡優先級最低的東西：只有已經知道自己要多開的人才會去找它。
   */
  multiProfile: boolean;
}

/** 三種客戶端，新增配置時照這個順序挑還沒有的那一種。 */
export const CLIENT_KINDS: readonly ClientKind[] = ["desktop", "chrome", "edge"] as const;

/**
 * 這份配置已經有別份是同一種客戶端了嗎。
 *
 * ⚠ **同一種客戶端只能有一份配置。** 引擎找遊戲靠的是那種客戶端的
 * `DevToolsActivePort`（`userDataDirFor`），同種的兩份讀的是同一個檔，會接上
 * **同一個**遊戲 —— 每段注入裝兩次、補丁互拆（`main.ts` 關卡 2 講的那個病）。
 * 這條取代了以前的「兩份不能用同一個埠」。
 */
export function kindTaken(store: ProfileStore, kind: ClientKind, exceptId?: string): boolean {
  return store.profiles.some((p) => p.kind === kind && p.id !== exceptId);
}

/** 資料夾名只收英數、底線、連字號 —— 它會被接進路徑。 */
function normalizeDataDir(raw: unknown): string | null {
  return typeof raw === "string" && /^[\w-]{1,64}$/.test(raw) ? raw : null;
}

/**
 * 這種客戶端把 `DevToolsActivePort` 寫在哪裡。
 *
 * ⚠ **這是「埠變了還找得回來」的唯一依據，也是唯一防止接錯客戶端的東西。**
 * 每一種客戶端各有各的 user-data-dir，所以各有各的檔案；拿桌面版的目錄去救
 * Chrome 的連線、或拿 Chrome 的去救 Edge 的，救回來的會是另一個帳號的遊戲。
 * 所以它跟著 `kind` 走，不是一個全域常數。
 */
export function userDataDirFor(kind: ClientKind): string {
  if (kind === "chrome") return browserProfileDir("chrome");
  if (kind === "edge") return browserProfileDir("edge");
  return desktopUserDataDir();
}

let counter = 0;
export function newId(): string {
  counter += 1;
  return `p${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 埠要是合法的 TCP 埠。壞掉的值一律退回預設，不讓實例開不起來。 */
export function clampPort(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/**
 * 命令列 `--link` 的值。空的、壞的一律回預設（**雲端**）。
 *
 * ⚠ 存下來的配置不走這支 —— 那邊一律是雲端，見 `normalizeProfile()`。
 */
export function normalizeLink(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_LINK_TARGET;
  const trimmed = raw.trim();
  return trimmed === "" ? DEFAULT_LINK_TARGET : trimmed;
}

/**
 * 認一個客戶端種類。認不出來一律回 `desktop`（新裝的預設，不會接錯東西）。
 *
 * ⚠ **`"web"` 是舊設定檔的值，要遷成 `chrome`。** 見 {@link ClientKind}。
 */
export function normalizeKind(raw: unknown): ClientKind {
  if (raw === "chrome" || raw === "edge" || raw === "desktop") return raw;
  return raw === "web" ? "chrome" : "desktop";
}

export function normalizeProfile(raw: unknown): Profile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r["id"] === "string" && r["id"].length > 0 ? r["id"] : newId();
  const kind = normalizeKind(r["kind"]);
  const raw2 = typeof r["name"] === "string" ? r["name"].trim() : "";
  /**
   * ⚠ **舊的自動名「網頁版」要換成瀏覽器的名字。** 名稱是玩家可以自己改的
   * 自由文字，所以原則上不該動 —— 但「網頁版」是**我們**當初填進去的預設值，
   * 不是他打的。留著它，升級之後配置表會出現一列叫「網頁版」、種類卻寫
   * 「Chrome」的東西，而那正是這次改動要消滅的那個含糊說法。
   *
   * 自己取過名字的人（任何其他字串）完全不受影響。
   */
  const legacyAutoName = raw2 === "網頁版" && r["kind"] === "web";
  // 舊配置沒有 `dataDir`：照它當時的埠找回原本那個資料夾（見 `Profile.dataDir`）。
  const legacyPort = clampPort(r["port"], 0);
  return {
    id,
    name: raw2 === "" || legacyAutoName ? clientLabel(kind) : raw2,
    dataDir:
      normalizeDataDir(r["dataDir"]) ?? (legacyPort > 0 ? `port-${legacyPort}` : `profile-${id}`),
    // `cliPort` 刻意不讀：它只屬於命令列開的那一次（見 `resolveProfile`）。
    // ⚠ **存下來的中間人一律讀成雲端**，`link` 與舊的 `linkPort` 都不看。
    //
    // 畫面上已經沒有那一格（玩家 2026-10-04）—— 照讀的話，以前填過 `local`
    // 或別的網址的人就永遠改不回來，停在一個配不到對手的中間人上，而狀態列
    // 只會寫「還沒配到對手」，那句話在對手真的沒裝插件時也是同一句。
    //
    // 開發者要本機的話用命令列 `--link local`（見 `resolveProfile()`）。
    link: DEFAULT_LINK_TARGET,
    kind,
    prefs: normalizePrefs(r["prefs"] as Partial<LinkPrefs> | undefined),
    readyTint: normalizeTint(typeof r["readyTint"] === "number" ? r["readyTint"] : null),
    costRulePath: normalizeCostRulePath(r["costRulePath"]),
    costRuleMode: normalizeCostRuleMode(r["costRuleMode"], r["costRulePath"]),
    // 舊設定檔沒有這一欄 → 關（玩家訂的預設）。
    customCostInGame: r["customCostInGame"] === true,
    // ⚠ `=== true` 而不是「有值就算」：舊設定檔沒有這一欄，那時候的預設就該是
    // 關閉。插件裝上去不該改變玩家在遊戲裡看到的選單。
    hiddenStages: r["hiddenStages"] === true,
    match: normalizeMatchPrefs(r["match"]),
    // 舊設定檔沒有這一欄 → 1。那也是新裝的預設。
    editStep: normalizeEditStep(r["editStep"]),
    // 舊設定檔沒有這一欄 → 0（不檢查）。插件裝上去不該憑空替作者宣告一個單位。
    editUnit: normalizeEditUnit(r["editUnit"]),
    // 舊設定檔沒有這一欄 → 3 秒。
    applyDelaySeconds: normalizeApplyDelaySeconds(r["applyDelaySeconds"]),
    // 舊設定檔沒有這一欄 → 開（玩家訂的預設）。
    deckCloudSync: r["deckCloudSync"] !== false,
    // 舊設定檔沒有這一欄 → 插件模式（改版前唯一的行為）。
    deckMode: isDeckMode(r["deckMode"]) ? r["deckMode"] : DEFAULT_DECK_MODE,
    // 舊設定檔沒有這一欄 → L5（玩家訂的預設）。
    charaPicker: isCharaPickerMode(r["charaPicker"]) ? r["charaPicker"] : DEFAULT_CHARA_PICKER_MODE,
    // 舊設定檔沒有這一欄 → 都畫。
    charaRarity: isCharaRarityView(r["charaRarity"]) ? r["charaRarity"] : "all",
    // 舊設定檔沒有這一欄 → once（一張摘要）。
    raidRewardMode: isRaidRewardMode(r["raidRewardMode"])
      ? r["raidRewardMode"]
      : DEFAULT_RAID_REWARD_MODE,
    // 舊設定檔沒有這三欄 → 互傳開、自動刪除關、遊戲內提示開。
    raidShare: r["raidShare"] !== false,
    // 舊設定檔沒有這一欄 → 開（玩家訂的預設）。
    raidTeamShare: r["raidTeamShare"] !== false,
    raidAutoDelete: r["raidAutoDelete"] === true,
    raidAutoDeletePrompt: r["raidAutoDeletePrompt"] !== false,
    // 舊設定檔沒有這一欄 → 關（官方原樣）。
    raidItemShortcut: r["raidItemShortcut"] === true,
    // 舊設定檔沒有這一欄 → 開。
    raidHistoryButton: r["raidHistoryButton"] !== false,
    // 2026-10-15 版是兩個開關（渦一～三跳過＋公開、渦四／妖精僅限好友）→ 換成跳過開關＋規則
    raidDiscoverSkipOpening:
      typeof r["raidDiscoverSkipOpening"] === "boolean"
        ? r["raidDiscoverSkipOpening"]
        : r["raidDiscoverPublic"] === true,
    raidDiscoverRules:
      r["raidDiscoverRules"] !== undefined
        ? normalizeRaidDiscoverRules(r["raidDiscoverRules"])
        : legacyRaidDiscoverRules(
            r["raidDiscoverPublic"] === true,
            r["raidDiscoverFriends"] === true,
          ),
    // 沒有這一欄 → 關（玩家 2026-10-17：兩個開關預設都關）。只有 10-15 版開過舊開關的照舊開著，
    // 不然換版之後自動公開會安靜停掉
    raidDiscoverRulesOn:
      typeof r["raidDiscoverRulesOn"] === "boolean"
        ? r["raidDiscoverRulesOn"]
        : r["raidDiscoverPublic"] === true || r["raidDiscoverFriends"] === true,
    // 舊設定檔沒有這三欄 → 關（官方原樣）。
    questStackShortcut: r["questStackShortcut"] === true,
    questPassShortcut: r["questPassShortcut"] === true,
    questTreasureMarks: r["questTreasureMarks"] === true,
    // 舊設定檔沒有這兩欄 → 開（玩家 2026-10-23：記牌全模式都開、可在托盤關）
    kifuRecord: r["kifuRecord"] !== false,
    kifuModes: normalizeKifuRecordModes(r["kifuModes"]),
    cardCounter: r["cardCounter"] !== false,
    // 舊設定檔沒有這兩欄 → 照官方。
    questRewardPanel: isQuestPanelMode(r["questRewardPanel"]) ? r["questRewardPanel"] : "show",
    questEndPanel: isQuestPanelMode(r["questEndPanel"]) ? r["questEndPanel"] : "show",
    questSkipResult: r["questSkipResult"] === true,
    // 舊設定檔沒有這兩欄 → 水捷徑關（官方原樣）、GEM UP 開（純顯示）。
    dietItemShortcut: r["dietItemShortcut"] === true,
    dietGemUp: r["dietGemUp"] !== false,
    dietSurrenderNoConfirm: r["dietSurrenderNoConfirm"] === true,
    dietSurrenderWinSkip: r["dietSurrenderWinSkip"] === true,
    surrenderOutside: r["surrenderOutside"] === true,
    // 舊設定檔沒有這三欄 → 關（官方原樣）、石楠5 優先、畫在上方。
    bonusItemShortcut: r["bonusItemShortcut"] === true,
    bonusItemOrder: isBonusItemOrder(r["bonusItemOrder"])
      ? r["bonusItemOrder"]
      : DEFAULT_BONUS_ITEM_ORDER,
    bonusItemPlace: isBonusItemPlace(r["bonusItemPlace"])
      ? r["bonusItemPlace"]
      : DEFAULT_BONUS_ITEM_PLACE,
    // 舊設定檔沒有這一欄 → 關（官方原樣）。
    bonusHighLow: r["bonusHighLow"] === true,
    bonusFast: r["bonusFast"] === true,
    bonusRescueFast: r["bonusRescueFast"] === true,
    bonusSkipEnd: r["bonusSkipEnd"] === true,
    bonusClimb: normalizeBonusClimb(r["bonusClimb"]),
    // 舊設定檔沒有這一欄 → 關、×1（官方原樣）。
    display: normalizeDisplay(r["display"]),
  };
}

function normalizeDisplay(raw: unknown): DisplayState {
  const o = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    render: isRenderMode(o["render"]) ? o["render"] : DEFAULT_DISPLAY_STATE.render,
    size: isSizeMode(o["size"]) ? o["size"] : DEFAULT_DISPLAY_STATE.size,
  };
}

/**
 * 舊設定檔的遷移在這裡。**只有兩種來源**：
 *
 * - 有 `costRuleMode` → 照它（那是新版寫的）
 * - 沒有 → 看舊的 `costRulePath`：選過檔的人是 `file`，其餘 `default`
 *
 * ⚠ 沒選過檔的人遷成 `default` 而不是 `off`，那是這次改動的**全部重點**
 * （見 {@link Profile.costRuleMode}）。想回原版數字的人在畫面上按一次「停用」，
 * 那時才會寫進 `off` —— 而寫進去之後就不會再被預設值蓋掉。
 */
function normalizeCostRuleMode(raw: unknown, legacyPath: unknown): CostRuleMode {
  if (raw === "default" || raw === "file" || raw === "off") return raw;
  return typeof legacyPath === "string" && legacyPath.trim() !== ""
    ? "file"
    : DEFAULT_COST_RULE_MODE;
}

/** 空字串一律當成「沒選」，避免 UI 出現一個看不見的假選擇。 */
function normalizeCostRulePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

export function defaultProfile(kind: ClientKind = "desktop"): Profile {
  const id = newId();
  return {
    id,
    name: clientLabel(kind),
    dataDir: `profile-${id}`,
    link: DEFAULT_LINK_TARGET,
    kind,
    prefs: normalizePrefs(undefined),
    // 預設不染色 —— 玩家指定「官方原本的白色」是預設值。
    readyTint: null,
    // ⚠ **預設就套用插件附的那一份規則**（不是「不套用」）。理由見
    // `costRuleMode` —— 這是 v1.1 起刻意改掉的立場。
    costRulePath: null,
    costRuleMode: DEFAULT_COST_RULE_MODE,
    // 規則載著給配對用，但遊戲畫面預設不套（見 `customCostInGame`）。
    customCostInGame: false,
    // 同理，預設不動遊戲的開房選單。
    hiddenStages: false,
    match: { ...DEFAULT_MATCH_PREFS },
    // 整數 —— COST 幾乎都是整數，要小數的人自己調。
    editStep: DEFAULT_EDIT_STEP,
    // 不檢查。這是作者才會用到的東西，而大多數人不編規則。
    editUnit: 0,
    // 停三秒才寫伺服器。見 `applyDelaySeconds`。
    applyDelaySeconds: DEFAULT_APPLY_DELAY_SECONDS,
    deckCloudSync: true,
    deckMode: DEFAULT_DECK_MODE,
    charaPicker: DEFAULT_CHARA_PICKER_MODE,
    charaRarity: "all",
    raidRewardMode: DEFAULT_RAID_REWARD_MODE,
    raidShare: true,
    raidTeamShare: true,
    raidAutoDelete: false,
    raidAutoDeletePrompt: true,
    raidItemShortcut: false,
    raidHistoryButton: true,
    raidDiscoverSkipOpening: false,
    raidDiscoverRules: {},
    raidDiscoverRulesOn: false,
    questStackShortcut: false,
    questPassShortcut: false,
    questTreasureMarks: false,
    kifuRecord: true,
    kifuModes: { ...DEFAULT_KIFU_RECORD_MODES },
    cardCounter: true,
    questRewardPanel: "show",
    questEndPanel: "show",
    questSkipResult: false,
    dietItemShortcut: false,
    dietGemUp: true,
    dietSurrenderNoConfirm: false,
    dietSurrenderWinSkip: false,
    surrenderOutside: false,
    bonusItemShortcut: false,
    bonusItemOrder: DEFAULT_BONUS_ITEM_ORDER,
    bonusItemPlace: DEFAULT_BONUS_ITEM_PLACE,
    bonusHighLow: false,
    bonusFast: false,
    bonusRescueFast: false,
    bonusSkipEnd: false,
    bonusClimb: DEFAULT_BONUS_CLIMB,
    display: { ...DEFAULT_DISPLAY_STATE },
  };
}

export function emptyStore(): ProfileStore {
  return {
    profiles: [defaultProfile("desktop")],
    lastUsedId: null,
    launchAtLogin: false,
    startMinimized: false,
    multiProfile: false,
  };
}

/**
 * 把讀進來的東西整理成一份能用的清單。
 *
 * **壞掉、缺欄位、空清單一律回一份可用的預設，絕不拋例外。** 這裡拋例外的
 * 代價是托盤根本開不起來，而玩家看不到任何原因（沒有視窗可以顯示錯誤）。
 */
export function normalizeStore(raw: unknown): ProfileStore {
  if (typeof raw !== "object" || raw === null) return emptyStore();
  const r = raw as Record<string, unknown>;

  const profiles = (Array.isArray(r["profiles"]) ? r["profiles"] : [])
    .map(normalizeProfile)
    .filter((p): p is Profile => p !== null);
  // 一份都沒有的話清單是不能用的 —— 視窗會沒有東西可綁。
  if (profiles.length === 0) return emptyStore();

  const ids = new Set(profiles.map((p) => p.id));
  const lastUsedId = typeof r["lastUsedId"] === "string" ? r["lastUsedId"] : null;
  return {
    profiles,
    lastUsedId: lastUsedId !== null && ids.has(lastUsedId) ? lastUsedId : null,
    launchAtLogin: r["launchAtLogin"] === true,
    startMinimized: r["startMinimized"] === true,
    // ⚠ `=== true` 而不是「有值就算」：舊的設定檔沒有這個欄位，那時候的預設
    // 就該是關閉。多開是使用者要**明確打開**的東西，不是繼承來的。
    multiProfile: r["multiProfile"] === true,
  };
}

/**
 * 新增一份（`source` 有給就是「複製」）。
 *
 * ⚠ **同一種客戶端只能有一份**（見 {@link kindTaken}）。新增的當下就挑一種還沒
 * 有的，不要把衝突留到玩家按「開新實例」才爆。三種都有了就**不新增**（回傳原樣）。
 * 複製也一樣：設定照抄，客戶端換成還沒有的那一種。
 */
export function addTo(store: ProfileStore, source?: Profile): ProfileStore {
  // 第二份預設是 Chrome（不是 Edge）—— 那是絕大多數人裝著的瀏覽器，也是舊版
  // 「網頁版」實際會開的那一個。要 Edge 的人在種類那一格改一下就好。
  const wanted = source?.kind ?? (store.profiles.length === 0 ? "desktop" : "chrome");
  const kind = kindTaken(store, wanted) ? CLIENT_KINDS.find((k) => !kindTaken(store, k)) : wanted;
  if (kind === undefined) return store;

  const fresh = defaultProfile(kind);
  const base = source === undefined ? fresh : { ...source, kind };
  const baseName =
    source === undefined ? fresh.name : renameForKind(source.name, source.kind, kind);

  const names = new Set(store.profiles.map((p) => p.name));
  const stem = source === undefined || kind !== source.kind ? baseName : `${baseName} 複本`;
  let name = stem;
  for (let i = 2; names.has(name); i++) name = `${stem} ${i}`;

  const created: Profile = { ...base, id: fresh.id, dataDir: fresh.dataDir, name };
  return { ...store, profiles: [...store.profiles, created] };
}

/**
 * 刪一份。**最後一份刪不掉** —— 清單空了視窗就沒有東西可綁，
 * 而那個狀態沒有任何 UI 可以救回來。
 */
export function removeFrom(store: ProfileStore, id: string): ProfileStore {
  if (store.profiles.length <= 1) return store;
  return {
    ...store,
    profiles: store.profiles.filter((p) => p.id !== id),
    lastUsedId: store.lastUsedId === id ? null : store.lastUsedId,
  };
}

/**
 * 換客戶端種類時，**沒有自己取過名字的那些要跟著改名**。
 *
 * 沒有這條的話，玩家按「新增配置」（自動叫「Chrome 2」）再把種類改成 Edge，
 * 配置表上就會出現一列「名稱：Chrome 2／客戶端：Edge」—— 而托盤選單、視窗
 * 標題、狀態列顯示的都是**名稱**。那正是這一輪要消滅的那種含糊：他之後看著
 * 「Chrome 2」，記不起來那到底接的是哪個瀏覽器。
 *
 * ⚠ **自己取過名字的一律不動**（「小號」「打渦的」…）。那是玩家的字，插件
 * 沒有立場改它 —— 只有我們自己填的預設值（`clientLabel()`，含 `addTo` 加的
 * 數字後綴）才在這裡被換掉。
 */
function renameForKind(name: string, from: ClientKind, to: ClientKind): string {
  if (from === to) return name;
  const old = clientLabel(from);
  if (name === old) return clientLabel(to);
  const suffixed = /^(.*) (\d+)$/.exec(name);
  return suffixed !== null && suffixed[1] === old ? `${clientLabel(to)} ${suffixed[2]}` : name;
}

/**
 * 改一份，其餘照舊。`prefs` 是合併的，不是整份換掉。
 *
 * ⚠ 改成**別份已經在用的客戶端種類**時，種類那一格不收（其餘照改）——
 * 理由見 {@link kindTaken}。`dataDir` 也不收：那是實例身分，改了等於換一個實例。
 */
export function updateIn(
  store: ProfileStore,
  id: string,
  patch: Partial<Omit<Profile, "id">>,
): ProfileStore {
  const { dataDir: _ignored, ...rest } = patch;
  patch =
    rest.kind !== undefined && kindTaken(store, normalizeKind(rest.kind), id)
      ? (({ kind: _taken, ...keep }) => keep)(rest)
      : rest;
  return {
    ...store,
    profiles: store.profiles.map((p) => {
      if (p.id !== id) return p;
      // ⚠ 只在**這次沒有一起改名**時才自動改 —— 玩家同時改了名字的話，
      // 他打的那個字永遠優先。
      const name =
        patch.kind !== undefined && patch.name === undefined
          ? renameForKind(p.name, p.kind, normalizeKind(patch.kind))
          : p.name;
      const merged = { ...p, name, ...patch, id, prefs: { ...p.prefs, ...(patch.prefs ?? {}) } };
      return normalizeProfile(merged) ?? p;
    }),
  };
}

/**
 * 這個實例要用哪一份配置。
 *
 * 優先序：`--profile <id>` → `--port <n>`（臨時配置）→ `--kind <chrome|edge|desktop>`
 * → **清單第一份**。
 *
 * ⚠ **不看「上次用的那份」。** 那個行為在多開的人身上很方便，但在其他人身上
 * 是「我只是想開插件，它卻綁到我上次測試用的網頁版」—— 而畫面上只寫「等遊戲…」，
 * 完全看不出來是綁錯了客戶端。不帶參數的啟動要是**可預測的**：
 * 清單第一份（新安裝就是桌面版）。
 *
 * 要開別份的人本來就有明確的入口 —— 托盤的「開新實例」帶的是 `--profile <id>`，
 * 不受這條影響。`lastUsedId` 仍然記著（`profiles.json` 裡看得到最後開的是哪一份，
 * 玩家回報問題時有用），只是不再拿來決定啟動。
 *
 * ⚠ `--port` 是給**固定埠啟動的客戶端**的（它們不寫 DevToolsActivePort）。不要當作
 * 錯誤：直接臨時建一份不落地的配置給他用，比拒絕啟動有用得多。
 */
export function resolveProfile(
  store: ProfileStore,
  argv: readonly string[],
): { profile: Profile; ephemeral: boolean } {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
  };
  /**
   * `--link` 蓋過配置裡的中間人，**只在這一次啟動**。
   *
   * ⚠ 任何一條路選到的配置都要吃 —— 畫面上的那一格拿掉之後，這是開發時
   * 雙開測試（`--link local`）唯一的入口。不落地：`profiles.json` 讀回來
   * 一律是雲端，下次不帶參數開就回到正常。
   */
  const linkFlag = flag("link") ?? flag("link-port");
  const pick = (r: { profile: Profile; ephemeral: boolean }) =>
    linkFlag === undefined ? r : { ...r, profile: { ...r.profile, link: normalizeLink(linkFlag) } };
  return pick(resolveProfileOnly(store, flag));
}

function resolveProfileOnly(
  store: ProfileStore,
  flag: (name: string) => string | undefined,
): { profile: Profile; ephemeral: boolean } {
  const wantId = flag("profile");
  if (wantId !== undefined) {
    const hit = store.profiles.find((p) => p.id === wantId);
    if (hit !== undefined) return { profile: hit, ephemeral: false };
  }

  // `--port <n>`：明確敲那個埠（固定埠啟動的客戶端不寫 DevToolsActivePort，只能這樣接）。
  // 配置已經沒有埠可以對了，所以一律是臨時配置；資料夾照埠分，同一個埠開兩次還是擋得住。
  const wantPort = flag("port");
  if (wantPort !== undefined) {
    const port = clampPort(wantPort, 0);
    if (port > 0) {
      const kind = normalizeKind(flag("kind") ?? "desktop");
      return {
        profile: {
          ...defaultProfile(kind),
          name: "臨時",
          dataDir: `temp-port-${port}`,
          cliPort: port,
        },
        ephemeral: true,
      };
    }
  }

  /**
   * `--kind chrome` / `--kind edge` / `--kind desktop`：不指名哪一份，只說
   * 「要接哪一種客戶端」，拿清單裡第一份那種。
   *
   * ⚠ 這條是為了**開發時的 `npm run tray`**（`scripts/run-tray.mjs` 不帶參數時
   * 預設補 `--kind chrome`）。
   *
   * ⚠ `--kind web` 仍然收，遷成 `chrome`（見 {@link ClientKind}）—— 外面還有
   * 舊的捷徑與筆記帶著它，而讓它變成「看不懂的值」等於安靜地綁到桌面版去。
   *
   * 清單裡沒有那種客戶端時照 `--port` 的規矩：開一份臨時的，不是拒絕啟動。
   */
  const wantKind = flag("kind");
  if (
    wantKind === "chrome" ||
    wantKind === "edge" ||
    wantKind === "desktop" ||
    wantKind === "web"
  ) {
    const kind = normalizeKind(wantKind);
    const hit = store.profiles.find((p) => p.kind === kind);
    if (hit !== undefined) return { profile: hit, ephemeral: false };
    return { profile: { ...defaultProfile(kind), dataDir: `temp-${kind}` }, ephemeral: true };
  }

  // `profiles` 保證非空（`normalizeStore` 會補一份），所以那個 ?? 只是給型別看的。
  return { profile: store.profiles[0] ?? defaultProfile("desktop"), ephemeral: false };
}
