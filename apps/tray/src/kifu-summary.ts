/**
 * 牌譜清單的一列（托盤「戰鬥 › 牌譜／戰績」）：讀一份牌譜整理成摘要。
 * 從 kifu-runtime 拆出來 —— 那支 import electron，這支是純函式、測得到。
 */

import {
  charaLabels,
  isPvpRule,
  kifuCost,
  kifuDuration,
  kifuThinkTimes,
  kifuUploadIssue,
  PUBLIC_DECKS,
  summarizeThink,
  type KifuDuration,
  type KifuRecord,
  type KifuThinkSummary,
  type KifuUploadIssue,
} from "@ulr/kifu";
import type { CardCountOpponent } from "@ulr/cdp-adapter";

export interface KifuListItem {
  file: string;
  startedAt: number;
  /** 這場打了多久；開場沒錄到的是 null */
  duration: KifuDuration | null;
  rule: string | null;
  /** 亞城打幾 C（其他模式 null） */
  cost: number | null;
  stage: string | null;
  stageName: string | null;
  side: string | null;
  me: string | null;
  opponent: string | null;
  /** 打到第幾回合 */
  turns: number | null;
  /** 我方視角：win／lose／draw；沒打完是 null */
  result: string | null;
  partial: boolean;
  /**
   * 沒打：沒出過牌、沒擲過骰、沒結束過任何回合（Moon 掛機開了就投降那種，只有開場與結果）。
   * 牌譜頁與戰績不列（玩家 2026-12-19：「可以過濾掉」）；對手紀錄照算（勝敗是真的）。
   */
  empty: boolean;
  /** 有版本快照（能照當時的美術播） */
  snapshot: boolean;
  bytes: number;
  /** 對手的角色卡 id（開場 room_config；武器、事件卡是隱藏資訊） */
  opponentCharas: number[];
  /** 自己的角色卡 id */
  myCharas: number[];
  /** 雙方出戰的角色，給人看的（「蕾塔 R1」） */
  myTeam: string[];
  opponentTeam: string[];
  /** 燒線（時間到都沒按 OK）幾次；對手不是真人的是 null */
  burns: { me: number; opponent: number } | null;
  /** 對手按 OK 平均花多久；對手不是真人的是 null */
  opponentThink: KifuThinkSummary | null;
  /**
   * 這一場的骰子實測（驗證骰率模型用，玩家 2026-11-08）：擲了幾顆、成功幾顆、
   * 「傷害＝攻擊成功數−防禦成功數」對得上幾次／比過幾次。
   * `atkN`／`atkSuc`、`defN`／`defSuc`：攻擊骰、防禦骰分開算（玩家 2026-12-19：「擲出的
   * 防禦骰總數、攻擊骰總數、正面機率」）。帶金骰的那一邊整邊不算（金骰的成功怎麼算沒對過）。
   */
  dice: KifuDice;
  /** 為什麼不能傳到 UL.GG；可以傳是 null */
  uploadIssue: KifuUploadIssue | null;
}

export interface KifuDice {
  n: number;
  suc: number;
  gold: number;
  dmgOk: number;
  dmgN: number;
  atkN: number;
  atkSuc: number;
  defN: number;
  defSuc: number;
  /**
   * 雙方分開（玩家 2026-12-19：「要統計雙方攻防骰率」）：`my*`＝我擲的、`op*`＝對手擲的。
   * 誰攻擊看擲骰前最近那則 `atkvalue(攻擊力, 座位)`；那一輪沒有的話這一擲只進上面的合計。
   */
  myAtkN: number;
  myAtkSuc: number;
  myDefN: number;
  myDefSuc: number;
  opAtkN: number;
  opAtkSuc: number;
  opDefN: number;
  opDefSuc: number;
}

/** @param tables 那一場當時的 `CharaCards`、`Characters`（角色名稱用） */
export function summarize(
  file: string,
  rec: KifuRecord,
  bytes: number,
  tables: Record<string, unknown> = {},
): KifuListItem {
  const meta = rec.start?.meta ?? null;
  const side = meta?.side ?? null;
  const oppSide = side === "A" ? "B" : side === "B" ? "A" : null;
  let turns: number | null = null;
  let result: string | null = null;
  const dice: KifuDice = {
    n: 0,
    suc: 0,
    gold: 0,
    dmgOk: 0,
    dmgN: 0,
    atkN: 0,
    atkSuc: 0,
    defN: 0,
    defSuc: 0,
    myAtkN: 0,
    myAtkSuc: 0,
    myDefN: 0,
    myDefSuc: 0,
    opAtkN: 0,
    opAtkSuc: 0,
    opDefN: 0,
    opDefSuc: 0,
  };
  /** 這一輪誰攻擊（`atkvalue` 的第 2 參數是座位），擲完骰就清掉 */
  let attacker: "A" | "B" | null = null;
  // 擲完骰之後的第一則戰鬥傷害（damage_* 第 4 參數 true）拿來對「攻擊成功數−防禦成功數」
  let pending: number | null = null;
  let acted = false;
  for (const [, dir, name, args] of rec.events) {
    if (dir !== "in") continue;
    if (name === "turn_end" || name === "diceroll" || name.startsWith("card_submit_")) acted = true;
    if (name === "turn_end" && typeof args[0] === "number") turns = args[0];
    if (name === "result") {
      const r = (args[0] as { result?: unknown } | null)?.result;
      result = typeof r === "string" ? r : null;
    }
    if (name === "atkvalue") attacker = args[1] === "A" || args[1] === "B" ? args[1] : null;
    if (name === "diceroll") {
      const iAttack = side === null || attacker === null ? null : attacker === side;
      attacker = null;
      const d = args[0] as {
        atkSuc?: unknown;
        defSuc?: unknown;
        atkArr?: unknown;
        defArr?: unknown;
      } | null;
      const atk: unknown[] = Array.isArray(d?.atkArr) ? d.atkArr : [];
      const def: unknown[] = Array.isArray(d?.defArr) ? d.defArr : [];
      const all = [...atk, ...def];
      const plain = all.filter((x) => x !== 7);
      dice.gold += all.length - plain.length;
      // 正面＝陣列裡的 1，**不用 atkSuc／defSuc**：技能直接加的成功（梅倫 +5 正面）只算進
      // atkSuc、陣列裡沒有（2026-12-19 實機：擲 16 顆、7 個 1、atkSuc 12）。骰率要的是真的擲出來的
      // （玩家：「要排除技能額外給的正面骰子」）。
      const ones = (arr: unknown[]) => arr.filter((x) => x === 1).length;
      if (!atk.includes(7)) {
        const s = ones(atk);
        dice.atkN += atk.length;
        dice.atkSuc += s;
        if (iAttack === true) {
          dice.myAtkN += atk.length;
          dice.myAtkSuc += s;
        } else if (iAttack === false) {
          dice.opAtkN += atk.length;
          dice.opAtkSuc += s;
        }
      }
      if (!def.includes(7)) {
        const s = ones(def);
        dice.defN += def.length;
        dice.defSuc += s;
        if (iAttack === false) {
          dice.myDefN += def.length;
          dice.myDefSuc += s;
        } else if (iAttack === true) {
          dice.opDefN += def.length;
          dice.opDefSuc += s;
        }
      }
      if (all.length === plain.length) {
        dice.n += plain.length;
        dice.suc += ones(plain);
      }
      // 傷害比對照用伺服器的成功數（含技能加的 —— 那才是實際打出去的）
      pending =
        typeof d?.atkSuc === "number" && typeof d.defSuc === "number" && all.length === plain.length
          ? Math.max(0, d.atkSuc - d.defSuc)
          : null;
    }
    if (
      (name === "damage_player" || name === "damage_opponent") &&
      args[3] === true &&
      pending !== null
    ) {
      dice.dmgN++;
      if (args[0] === pending) dice.dmgOk++;
      pending = null;
    }
  }
  const thinks = isPvpRule(meta?.rule ?? null) ? kifuThinkTimes(rec.events) : null;
  const opponentThink = thinks === null ? null : summarizeThink(thinks, "opponent");
  const ids = (v: unknown): number[] =>
    Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : [];
  const own = meta?.ownDeck as { chara_card_id?: unknown } | null | undefined;
  return {
    file,
    startedAt: rec.start?.startedAt ?? 0,
    duration: kifuDuration(rec),
    rule: meta?.rule ?? null,
    cost: meta === null ? null : kifuCost(meta),
    stage: meta?.stage ?? null,
    stageName: meta?.stage ? (PUBLIC_DECKS[meta.stage]?.name ?? null) : null,
    side,
    me: side ? (meta?.players[side]?.name ?? null) : null,
    opponent: oppSide ? (meta?.players[oppSide]?.name ?? null) : null,
    turns,
    result,
    partial: meta?.partial === true,
    empty: !acted,
    snapshot: rec.snap !== null,
    bytes,
    opponentCharas: ids(meta?.opponentCharaIds),
    myCharas: ids(own?.chara_card_id),
    myTeam: charaLabels(own?.chara_card_id, tables, meta?.lang ?? null),
    opponentTeam: charaLabels(meta?.opponentCharaIds, tables, meta?.lang ?? null),
    burns:
      thinks === null || opponentThink === null
        ? null
        : { me: summarizeThink(thinks, "me").timeouts, opponent: opponentThink.timeouts },
    opponentThink,
    dice,
    uploadIssue: kifuUploadIssue(rec),
  };
}

/**
 * 對手紀錄：名字 → 幾勝幾敗、上一場用的角色卡、亞城按 OK 平均幾秒（記牌面板開場時顯示）。
 * 只算打完的對戰（有結果的）；任務、渦的對手是 NPC，不算。
 */
export function opponentHistory(items: readonly KifuListItem[]): Record<string, CardCountOpponent> {
  const out: Record<string, CardCountOpponent> = {};
  const thinks = new Map<string, KifuThinkSummary[]>();
  const sorted = [...items].sort((a, b) => a.startedAt - b.startedAt);
  for (const k of sorted) {
    if (k.opponent === null || k.result === null) continue;
    if (k.rule !== null && !isPvpRule(k.rule)) continue;
    const o = (out[k.opponent] ??= { win: 0, lose: 0, draw: 0, lastCharas: [] });
    if (k.result === "win") o.win++;
    else if (k.result === "lose") o.lose++;
    else o.draw++;
    if (k.opponentCharas.length > 0) o.lastCharas = k.opponentCharas;
    if (k.rule === "ranked" && k.opponentThink !== null)
      thinks.set(k.opponent, [...(thinks.get(k.opponent) ?? []), k.opponentThink]);
  }
  for (const [name, list] of thinks) {
    const average = (phase: "move" | "attack" | "defense"): number | null => {
      const n = list.reduce((sum, t) => sum + t[phase].n, 0);
      const ms = list.reduce((sum, t) => sum + (t[phase].ms ?? 0) * t[phase].n, 0);
      return n === 0 ? null : Math.round(ms / n);
    };
    out[name]!.think = {
      move: average("move"),
      attack: average("attack"),
      defense: average("defense"),
      timeouts: list.reduce((sum, t) => sum + t.timeouts, 0),
    };
  }
  return out;
}
