/**
 * 給 ulgg 網頁用的牌譜解析器（瀏覽器版，打包成 window.UlrKifu）。
 * 只挑純函式進來；不要從 `@ulr/kifu` 的 index 匯入，那會把 node:fs 一起帶進來。
 */
import {
  kifuDuration,
  parseKifuText,
  type KifuTextureEntry,
} from "../../../packages/kifu/src/format.js";
import { applyHindsight } from "../../../packages/kifu/src/hindsight.js";
import { mergePerspectives } from "../../../packages/kifu/src/merge.js";
import { buildReplay } from "../../../packages/kifu/src/replay.js";
import { localizeSteps, VIEWER_TABLES } from "../../../packages/kifu/src/viewer-tables.js";

/** 上傳內容最後一行：這場用到的美術與資料表（見 packages/kifu/src/upload.ts 的 artLine）。 */
interface ArtLine {
  t: "art";
  game: string | null;
  tables: Record<string, string | null>;
  textures: string[];
}

/** pack/index.json：遊戲版本 → 圖的身分 → 貼圖檔的雜湊。`order` 是版本由新到舊。 */
interface PackIndex {
  order: string[];
  games: Record<string, Record<string, string>>;
}

function artOf(text: string): ArtLine | null {
  const line = text
    .trimEnd()
    .split("\n")
    .findLast((l) => l.startsWith('{"t":"art"'));
  return line === undefined ? null : (JSON.parse(line) as ArtLine);
}

async function json(url: string): Promise<unknown> {
  const res = await fetch(url);
  return res.ok ? ((await res.json()) as unknown) : null;
}

/**
 * 一份（或同一場的兩份）上傳內容 → 播放器要的資料。
 * @param text 解壓後的 JSONL
 * @param packBase 美術包網址（結尾不加斜線）；null＝沒有美術，只畫文字與色塊
 * @param otherText 同一場另一個座位的那份（沒有給 null）
 */
export async function open(text: string, packBase: string | null, otherText: string | null = null) {
  const rec = parseKifuText(text);
  if (rec.start === null) throw new Error("沒有開場資料");
  let replay = buildReplay(rec.start.meta, rec.events);
  let merged = false;
  if (otherText !== null) {
    const o = parseKifuText(otherText);
    if (o.start !== null) {
      const m = mergePerspectives(replay, buildReplay(o.start.meta, o.events));
      if (m.ok) {
        replay = m.replay;
        merged = true;
      }
    }
  }
  applyHindsight(replay);
  const tables: Record<string, unknown> = {};
  const textures: Record<string, unknown> = {};
  const fonts: Record<string, string> = {};
  const art = artOf(text);
  const index =
    packBase === null ? null : ((await json(`${packBase}/index.json`)) as PackIndex | null);
  if (packBase !== null && art !== null && index !== null) {
    // 先找同版本的，沒有才用別版的（介面圖很少改）
    const games = [art.game ?? "", ...index.order];
    const find = (id: string): string | null => {
      for (const g of games) if (index.games[g]?.[id] !== undefined) return index.games[g]![id]!;
      return null;
    };
    await Promise.all([
      ...VIEWER_TABLES.map(async (name) => {
        const sha = art.tables[name] ?? null;
        const v = sha === null ? null : await json(`${packBase}/tables/${sha}.json`);
        if (v !== null) tables[name] = v;
      }),
      ...art.textures.map(async (id) => {
        const sha = find(id);
        if (sha === null) return;
        const key = id.split("|")[0]!;
        const e = (await json(`${packBase}/textures/${sha}.json`)) as KifuTextureEntry | null;
        if (e === null) return;
        const sources = e.sources.map((s) => (s === null ? null : `${packBase}/blobs/${s}`));
        textures[key] = { sources, frames: e.frames, bitmapFont: e.bitmapFont ?? null };
      }),
    ]);
    const font = find("font:BradleyGratis.otf");
    if (font !== null) fonts.BradleyGratis = `${packBase}/blobs/${font}`;
  }
  localizeSteps(replay, tables, rec.start.meta.lang ?? "tcn");
  return { replay, merged, duration: kifuDuration(rec), gaps: rec.gaps, tables, textures, fonts };
}

export { buildReplay, mergePerspectives, parseKifuText };
