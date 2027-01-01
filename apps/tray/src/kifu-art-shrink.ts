/**
 * 素材包裡太大的圖先壓小再送（玩家 2026-12-31：「能先自動縮小圖嗎」）
 * ====================================================================
 * UL.GG 的規格寫圖片 8 MiB，網站入口（nginx）卻只收 1 MB。快照存的是無失真 WebP，換成高品質的
 * 有失真壓縮就剩三成。**尺寸不變**，所以貼圖的切法不用改。
 *
 * ⚠ 只動超過上限的。UL.GG 靠內容雜湊認重複，全部重壓的話它已經有的也會被當成新圖。
 * ⚠ 壓過的要留著下次用同一份：編碼器會跟著 Electron 換版，重壓出來差一個位元組就又是一張新圖。
 *
 * 這支不 import electron；壓圖那一步由呼叫端給（kifu-art-encode.ts）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex, type KifuTextureEntry } from "@ulr/kifu";

/** 網站入口收得下的單檔大小 */
export const ART_FILE_LIMIT = 1024 * 1024;

/** 壓到 `limit` 以下，尺寸不變；做不到回 null */
export type ArtEncoder = (image: Buffer, limit: number) => Promise<Buffer | null>;

/**
 * 直接改 `dir` 裡的那一包，回壓了幾張。壓不了的留原樣（送的時候會被退、再跳過）。
 * @param cacheDir 壓過的放這裡，檔名是原圖的雜湊
 */
export async function shrinkArtPack(
  dir: string,
  cacheDir: string,
  encode: ArtEncoder,
): Promise<number> {
  const small = new Map<string, string>();
  for (const sha of readdirSync(join(dir, "blobs"))) {
    const path = join(dir, "blobs", sha);
    if (statSync(path).size <= ART_FILE_LIMIT) continue;
    const cached = join(cacheDir, sha);
    let bytes: Buffer | null = null;
    if (existsSync(cached)) bytes = readFileSync(cached);
    else {
      const original = readFileSync(path);
      // 字型也在 blobs 裡，只壓圖
      if (original.toString("latin1", 0, 4) === "RIFF")
        bytes = await encode(original, ART_FILE_LIMIT);
      if (bytes !== null) {
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(cached, bytes);
      }
    }
    if (bytes === null || bytes.length > ART_FILE_LIMIT) continue;
    const to = sha256Hex(bytes);
    writeFileSync(join(dir, "blobs", to), bytes);
    small.set(sha, to);
  }
  if (small.size === 0) return 0;

  // 圖的雜湊變了 → 指到它的貼圖要重寫 → 貼圖的雜湊也變 → 索引跟著改
  const moved = new Map<string, string>();
  for (const f of readdirSync(join(dir, "textures"))) {
    const e = JSON.parse(readFileSync(join(dir, "textures", f), "utf8")) as KifuTextureEntry;
    if (!e.sources.some((s) => s !== null && small.has(s))) continue;
    e.sources = e.sources.map((s) => (s === null ? null : (small.get(s) ?? s)));
    const text = canonicalJson(e);
    const to = sha256Hex(text);
    writeFileSync(join(dir, "textures", `${to}.json`), text);
    moved.set(f.replace(/\.json$/, ""), to);
  }
  const indexPath = join(dir, "index.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
    games: Record<string, Record<string, string>>;
  };
  for (const ids of Object.values(index.games))
    for (const [id, sha] of Object.entries(ids)) ids[id] = moved.get(sha) ?? sha;
  writeFileSync(indexPath, JSON.stringify(index));
  return small.size;
}
