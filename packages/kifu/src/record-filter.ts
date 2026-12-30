/**
 * 哪些場要錄（玩家 2026-12-30：任務可選只錄 BOSS、迪城與渦可選只錄打 2 回合以上，或都不錄）
 * ==========================================================================================
 * 純函式。亞城（ranked）與活動一律錄：場次少，而且牌譜主要就是為了看亞城。
 */

import type { KifuEvent, KifuMeta } from "@ulr/cdp-adapter";

export type KifuQuestMode = "all" | "boss" | "none";
export type KifuTurnMode = "all" | "turn2" | "none";

export interface KifuRecordModes {
  quest: KifuQuestMode;
  /** 迪城 */
  duel: KifuTurnMode;
  raid: KifuTurnMode;
}

export const DEFAULT_KIFU_RECORD_MODES: Readonly<KifuRecordModes> = {
  quest: "all",
  duel: "all",
  raid: "all",
};

/** 設定檔／畫面送來的東西；認不得的欄位照預設（全錄）。 */
export function normalizeKifuRecordModes(value: unknown): KifuRecordModes {
  const o = (value ?? {}) as Record<string, unknown>;
  const turn = (v: unknown): KifuTurnMode => (v === "turn2" || v === "none" ? v : "all");
  return {
    quest: o.quest === "boss" || o.quest === "none" ? o.quest : "all",
    duel: turn(o.duel),
    raid: turn(o.raid),
  };
}

/** 官方 `Chara.isBoss(charaIndex)` 的界線（docs/official-cost-rule.md）。 */
const BOSS_CARD_ID = 20000;

export function isBossBattle(meta: Pick<KifuMeta, "opponentCharaIds">): boolean {
  return meta.opponentCharaIds.some((id) => typeof id === "number" && id >= BOSS_CARD_ID);
}

/** `wait`＝要打到第 2 回合才知道，先留在記憶體。 */
export type KifuRecordDecision = "record" | "skip" | "wait";

export function decideKifuRecord(meta: KifuMeta, modes: KifuRecordModes): KifuRecordDecision {
  if (meta.rule === "quest") {
    if (modes.quest === "none") return "skip";
    return modes.quest === "all" || isBossBattle(meta) ? "record" : "skip";
  }
  if (meta.rule !== "duel" && meta.rule !== "raid") return "record";
  const mode = modes[meta.rule];
  if (mode === "none") return "skip";
  // 中途才接上而且已經過了第 1 回合：不必再等
  return mode === "all" || (meta.attachTurn ?? 1) >= 2 ? "record" : "wait";
}

/** 這批事件裡進到第 2 回合了沒（`turn_end` 的參數是接下來的回合數）。 */
export function reachedTurn2(events: readonly KifuEvent[]): boolean {
  return events.some(
    ([, dir, name, args]) =>
      dir === "in" && name === "turn_end" && typeof args[0] === "number" && args[0] >= 2,
  );
}
