/**
 * 雙方每次按 OK 花多久（玩家 2026-12-31：「看誰燒線？拖太久沒按 OK？」）
 * ======================================================================
 * 全部從已經錄下的事件時刻算，舊牌譜也有。
 *
 * - **攻擊／防禦**：一次只輪一邊。先手從 `phase_start`、後手從 `phase_defense_start` 開始，
 *   伺服器的 `timer_stop` 就是那一邊按了 OK（或時間到）。
 * - **移動**：雙方同時想，`timer_stop` 是**比較晚的那一邊**。我的時刻有 `player_ready`；
 *   `timer_stop` 比我晚的話就是對手的時刻，不然只知道對手比我早（`exact: false`）：落在他最後一次
 *   動牌與我按下之間。`ms` 給**他最後一次動牌**的時刻（下限，畫成「≥X 秒」；玩家 2027-01-01：
 *   排完牌多半就按了，比取中間準）；整個階段沒動牌的是 0（畫成「比你早」，不算進平均）。
 *   整個不算的話，平均只剩他比我慢的那幾次，會冤枉人。
 * - `timerPause`～`timerResume`（事件卡、特效）倒數是停的，不算。
 *
 * 對手的時刻是「伺服器通知到我這邊」的時刻，含網路延遲（零點幾秒）。
 */

import type { KifuEvent } from "@ulr/cdp-adapter";

export interface KifuThink {
  phase: "move" | "attack" | "defense";
  who: "me" | "opponent";
  /** 花了多久（扣掉倒數暫停）。`exact` 是 false 時是下限（他最後一次動牌），0＝不知道 */
  ms: number;
  /** false＝對手比我早按，不知道確切時刻 */
  exact: boolean;
  /** 時間到都沒按。我方看有沒有送出 OK；對手看是不是燒到底 */
  timeout: boolean;
  /** 移動階段比對方先按 OK；攻防是輪流的、或我方燒線看不出來的是 null */
  first: boolean | null;
  /** 按下去的時刻（牌譜的時間戳）。對手比我早按的是倒數停下來（我按下）的時刻 */
  at: number;
  /** 輪到他、開始想的時刻 */
  from: number;
  /**
   * 想到什麼時候（播放器畫「還在想」用）。通常跟 `at` 一樣；對手比我早按的只知道他最後一次動牌，
   * 就到那時為止（沒動過牌＝`from`，不畫）
   */
  until: number;
}

/**
 * 燒到底是 31 秒（2026-12-31 量我方沒送 OK 的 820 次：全部落在 30.5～31.5 秒）。
 * ⚠ 被減秒的那一手（拖時間的狀態）會提早結束，對手那邊認不出來，只會少算、不會冤枉人。
 */
const FULL_MS = 30_400;
/** 我按了之後伺服器多久內停倒數，算「對手早就按了」 */
const ECHO_MS = 400;

export function kifuThinkTimes(events: readonly KifuEvent[]): KifuThink[] {
  const out: KifuThink[] = [];
  let open: { phase: KifuThink["phase"]; who: "me" | "opponent" | "both"; from: number } | null =
    null;
  let ready: number | null = null;
  let paused = 0;
  let pausedAt: number | null = null;
  /** 我按下之前暫停了多久 */
  let pausedAtReady = 0;
  /** 對手這一手最後一次動牌花掉的時間、那一刻 */
  let moved = 0;
  let movedAt: number | null = null;

  const start = (phase: KifuThink["phase"], who: "me" | "opponent" | "both", from: number) => {
    open = { phase, who, from };
    ready = null;
    paused = 0;
    pausedAt = null;
    pausedAtReady = 0;
    moved = 0;
    movedAt = null;
  };

  let side: "attack" | "defense" | null = null;
  for (const [t, dir, name, args] of events) {
    if (dir === "out") {
      if (name === "player_ready" && open !== null && ready === null) {
        ready = t;
        pausedAtReady = paused;
      }
      continue;
    }
    if (name === "endDrawPhase") start("move", "both", t);
    else if (name === "phase_start") {
      side = args[0] === "AttackPhaseA" ? "attack" : args[0] === "DefensePhaseA" ? "defense" : null;
      if (side === "attack") start("attack", "me", t);
      else if (side === "defense") start("attack", "opponent", t);
      else open = null;
    } else if (name === "phase_defense_start") {
      if (side !== null) start("defense", side === "attack" ? "opponent" : "me", t);
    } else if (name === "card_submit_opponent" || name === "card_rotate_opponent") {
      if (open !== null) {
        moved = Math.max(0, t - (open as { from: number }).from - paused);
        movedAt = t;
      }
    } else if (name === "timerPause") pausedAt ??= t;
    else if (name === "timerResume") {
      if (pausedAt !== null) paused += t - pausedAt;
      pausedAt = null;
    } else if (name === "timer_stop" && open !== null) {
      const { phase, who, from }: { phase: KifuThink["phase"]; who: string; from: number } = open;
      open = null;
      if (pausedAt !== null) paused += t - pausedAt;
      const all = Math.max(0, t - from - paused);
      const iWasFirst = who === "both" && ready !== null ? t - ready > ECHO_MS : null;
      if (who !== "opponent") {
        const at = ready ?? t;
        const ms = ready === null ? all : Math.max(0, ready - from - pausedAtReady);
        out.push({
          phase,
          who: "me",
          ms,
          exact: true,
          timeout: ready === null,
          first: iWasFirst,
          at,
          from,
          until: at,
        });
      }
      if (who !== "me") {
        // 移動階段我壓到時間到才停的話，對手不是早就按了就是也沒按，分不出來
        const exact = who === "opponent" || iWasFirst === true;
        out.push({
          phase,
          who: "opponent",
          ms: exact ? all : Math.min(moved, all),
          exact,
          timeout: exact && all >= FULL_MS,
          first: iWasFirst === null ? null : !iWasFirst,
          at: t,
          from,
          until: exact ? t : (movedAt ?? from),
        });
      }
    }
  }
  return out;
}

export interface KifuThinkAverage {
  n: number;
  /** 平均；一次都沒有是 null */
  ms: number | null;
  /** 有幾次只知道下限（平均也就只是下限） */
  guessed: number;
}

export interface KifuThinkSummary {
  /** 各階段的平均 */
  move: KifuThinkAverage;
  attack: KifuThinkAverage;
  defense: KifuThinkAverage;
  /** 最久的一次（只看確切的）；沒有是 null */
  maxMs: number | null;
  timeouts: number;
  /** 移動階段先按 OK 幾次 */
  first: number;
}

export function summarizeThink(
  list: readonly KifuThink[],
  who: KifuThink["who"],
): KifuThinkSummary {
  const mine = list.filter((x) => x.who === who);
  const average = (phase: KifuThink["phase"]): KifuThinkAverage => {
    // 比我早按、又整個階段沒動牌的：連下限都沒有，不算
    const xs = mine.filter((x) => x.phase === phase && (x.exact || x.ms > 0));
    return {
      n: xs.length,
      ms: xs.length === 0 ? null : xs.reduce((sum, x) => sum + x.ms, 0) / xs.length,
      guessed: xs.filter((x) => !x.exact).length,
    };
  };
  const exact = mine.filter((x) => x.exact).map((x) => x.ms);
  return {
    move: average("move"),
    attack: average("attack"),
    defense: average("defense"),
    maxMs: exact.length === 0 ? null : Math.max(...exact),
    timeouts: mine.filter((x) => x.timeout).length,
    first: mine.filter((x) => x.first === true).length,
  };
}
