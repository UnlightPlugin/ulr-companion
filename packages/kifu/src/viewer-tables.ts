/**
 * 播放器要的資料表，與步驟文字的在地化。
 *
 * ⚠ 給 ulgg 的瀏覽器版也用這支（tools/ulgg/kifu-kit）：不能匯入會牽到 node:fs 的模組
 * （store、borrow、live-capture、viewer-data）。
 */

import type { Replay } from "./replay.js";

/** 播放器要用的資料表。 */
export const VIEWER_TABLES = [
  "Characters",
  "State",
  "Feats",
  "PassiveSkills",
  "CharaCards",
  "EventCards",
  "BattleUITexts",
] as const;

/** 角色卡 id → 「蕾塔 R1」（當時版本的表；怪物只有名字，查不到的寫 #id，空格跳過）。 */
export function charaLabels(
  ids: unknown,
  tables: Record<string, unknown>,
  lang: string | null,
): string[] {
  if (!Array.isArray(ids)) return [];
  const cards = Array.isArray(tables.CharaCards)
    ? (tables.CharaCards as { id?: unknown; chara?: unknown; filename?: unknown }[])
    : [];
  const chars = (tables.Characters ?? {}) as Record<string, Record<string, unknown>>;
  return ids
    .filter((id): id is number => typeof id === "number")
    .map((id) => {
      const card = cards.find((c) => c.id === id);
      const name = chars[String(card?.chara)]?.[`name_${lang ?? "tcn"}`];
      if (typeof name !== "string") return `#${id}`;
      const lv = /^cc.*_(r?)0*(\d+)$/.exec(String(card?.filename));
      return lv === null ? name : `${name} ${lv[1] === "r" ? "R" : "L"}${lv[2]}`;
    });
}

/**
 * 步驟文字裡的代號換成**當時版本**的名稱：技能（Feats 的 effect_image → name）、狀態
 * （State 的 *_clip 開頭「[中毒]」）、換角（第幾位 → 角色名）。表沒有的照舊顯示代號。
 */
export function localizeSteps(replay: Replay, tables: Record<string, unknown>, lang: string): void {
  const feats = Array.isArray(tables.Feats) ? (tables.Feats as Record<string, unknown>[]) : [];
  const featName = new Map<string, string>();
  for (const f of feats) {
    const name = f[`name_${lang}`];
    if (typeof name !== "string") continue;
    for (const k of [f.effect_image, f.texture])
      if (typeof k === "string" && !featName.has(k)) featName.set(k, name);
  }
  const state = (tables.State ?? {}) as Record<string, Record<string, unknown>>;
  const stateName = (key: string): string => {
    const base = key.replace(/_\d+$/, "");
    const clip = state[base]?.[`${lang}_clip`];
    const m = typeof clip === "string" ? /^\[([^\]]+)\]/.exec(clip) : null;
    const turns = /_(\d+)$/.exec(key);
    return m ? `${m[1]}${turns ? `（${turns[1]} 回合）` : ""}` : key;
  };
  const chars = (tables.Characters ?? {}) as Record<string, Record<string, unknown>>;
  for (const s of replay.steps) {
    if (s.kind === "skill") {
      s.text = s.text.replace(/(發動 |技能效果 )([A-Za-z0-9_]+)/, (all, p: string, key: string) => {
        const n = featName.get(key) ?? featName.get(key.replace(/_(player|opponent)$/, ""));
        return n ? `${p}${n}` : all;
      });
    } else if (s.kind === "state") {
      s.text = s.text.replace(/狀態 (\S+)$/, (_all, key: string) => `狀態 ${stateName(key)}`);
    } else if (s.kind === "change" && s.side !== null) {
      const main = s.state.sides[s.side].charas.find((c) => c?.main);
      const n = main?.chara ? chars[main.chara]?.[`name_${lang}`] : null;
      if (typeof n === "string") s.text = s.text.replace(/（第 \d+ 位）/, `（${n}）`);
    }
  }
}
