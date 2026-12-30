/**
 * 舊牌譜缺的美術，從附近場次借同一張
 * ==================================
 * 2026-12-30 以前只在打完那一刻存美術，渦有九成來不及（見 live-capture.ts）。同一張圖通常在
 * 別場存過：照檔名（＝時間）由近到遠找，先找同一個遊戲版本的，沒有才用別版的。
 *
 * 只在播放時補，不改牌譜檔。
 */

import type { KifuRecord } from "./format.js";
import { kifuGameVersion, kifuTextureId, loaderUrls } from "./live-capture.js";
import type { KifuFileStore } from "./store.js";

/** 技能特效不找：播放器不畫，而且多半哪一場都沒存到，會讓每次都找到底。 */
const isEffect = (key: string): boolean => /_effect$/.test(key);

/** 往前往後各找幾場。第一次讀一場約 0.7 ms，之後走快取。 */
const REACH = 800;

interface NearSnap {
  version: string | null;
  /** 貼圖身分 → sha */
  ids: Map<string, string>;
}

/** 翻過的場次。寫好的快照不會再變；還沒有快照的不記（可能正在打）。 */
const cache = new WeakMap<KifuFileStore, Map<string, NearSnap>>();

function nearSnap(store: KifuFileStore, file: string): NearSnap | null {
  let m = cache.get(store);
  if (m === undefined) cache.set(store, (m = new Map()));
  const hit = m.get(file);
  if (hit !== undefined) return hit;
  const near = store.readSnap(file);
  if (near === null) return null;
  const loader = loaderUrls(near.meta);
  const ids = new Map<string, string>();
  for (const [key, sha] of Object.entries(near.snap.textures))
    if (!isEffect(key)) ids.set(kifuTextureId(key, loader), sha);
  const out = { version: kifuGameVersion(near.meta), ids };
  m.set(file, out);
  return out;
}

/** @returns 貼圖 key → 貼圖快照的 sha（只有借到的） */
export function borrowTextures(
  store: KifuFileStore,
  file: string,
  rec: KifuRecord,
): Map<string, string> {
  const out = new Map<string, string>();
  if (rec.start === null) return out;
  const meta = rec.start.meta;
  const loader = loaderUrls(meta);
  const have = rec.snap?.textures ?? {};
  const want = new Map<string, string>();
  for (const key of [...loader.keys(), ...(rec.end?.textures ?? [])]) {
    if (have[key] === undefined && !isEffect(key)) want.set(key, kifuTextureId(key, loader));
  }
  if (want.size === 0) return out;

  const version = kifuGameVersion(meta);
  const otherVersion = new Map<string, string>();
  const files = store.listFiles();
  const at = files.indexOf(file);
  for (let d = 1; d <= REACH && out.size < want.size; d++) {
    for (const f of [files[at - d], files[at + d]]) {
      if (f === undefined) continue;
      const near = nearSnap(store, f);
      if (near === null) continue;
      const into = near.version === version ? out : otherVersion;
      for (const [key, id] of want) {
        const sha = near.ids.get(id);
        if (sha !== undefined && !into.has(key)) into.set(key, sha);
      }
    }
  }
  for (const [key, sha] of otherVersion) if (!out.has(key)) out.set(key, sha);
  return out;
}
