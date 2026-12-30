/**
 * 遊戲用的字型在哪（牌譜播放器要用同一套字）
 * ============================================
 * 桌面版的字型包在它自己的 `resources\app.asar\fonts\` 裡。Electron 的 fs 與 file:// 都讀得進
 * asar，所以直接指過去就好 —— 不複製（四個檔將近 100 MB）、不下載、也不放進插件。
 *
 * 遊戲裝在哪：登錄檔的 SteamPath → `steamapps\libraryfolders.vdf` 列出的每個收藏庫。
 * 沒裝桌面版（只玩網頁版）就回空的，播放器用替代字。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";

/** 官方的字型名 → 檔名（遊戲原始碼 95043 模組那張表；font_medium 戰鬥畫面沒用到） */
export const GAME_FONTS: Readonly<Record<string, string>> = {
  BradleyGratis: "BradleyGratis.otf",
  font_light: "SourceHanSerif-Light.ttc",
  font_bold: "SourceHanSerif-Bold.ttc",
  font_heavy: "SourceHanSerif-Heavy.ttc",
};

/** 收藏庫資料夾清單（libraryfolders.vdf 裡每一行 `"path"  "E:\\SteamLibrary"`） */
export function parseSteamLibraries(vdf: string): string[] {
  return [...vdf.matchAll(/"path"\s+"([^"]+)"/g)].map((m) => m[1]!.replace(/\\\\/g, "\\"));
}

/** 這些收藏庫裡第一個有遊戲字型的 → 字型名對到完整路徑；都沒有回空的 */
export function fontFilesIn(
  libraries: readonly string[],
  exists: (path: string) => boolean,
): Record<string, string> {
  for (const lib of libraries) {
    const dir = win32.join(lib, "steamapps/common/UNLIGHTRevive/resources/app.asar/fonts");
    const found = Object.entries(GAME_FONTS)
      .map(([family, file]) => [family, win32.join(dir, file)] as const)
      .filter(([, path]) => exists(path));
    if (found.length > 0) return Object.fromEntries(found);
  }
  return {};
}

function steamLibraries(): string[] {
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    });
    const root = /SteamPath\s+REG_SZ\s+(.+)/.exec(out)?.[1]?.trim();
    if (root === undefined) return [];
    const vdf = readFileSync(join(root, "steamapps", "libraryfolders.vdf"), "utf8");
    return [root, ...parseSteamLibraries(vdf)];
  } catch {
    return []; // 沒裝 Steam、讀不到
  }
}

let cached: Record<string, string> | null = null;

/** 這台電腦上的遊戲字型。找到就記著；沒找到下次再找（可能剛裝好）。 */
export function gameFontFiles(): Record<string, string> {
  if (cached !== null) return cached;
  const found = fontFilesIn(steamLibraries(), existsSync);
  if (Object.keys(found).length > 0) cached = found;
  return found;
}
