/**
 * 做給 ulgg 的牌譜交接包：文件、解析器、播放器、範例頁、一份去識別化的實戰樣本。
 *
 *     npx tsx tools/ulgg/build-kifu-kit.mjs <牌譜檔名>
 *
 * 輸出在 tools/ulgg/dist/ulgg-kifu-kit/（不進版控：樣本是真的對戰、pack 裡是遊戲美術）。
 * 全部的美術另外用 build-art-pack.mjs 出。
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { writeKifuArtPack } from "../../packages/kifu/src/art-pack.ts";
import { parseKifuText } from "../../packages/kifu/src/format.ts";
import { KifuFileStore } from "../../packages/kifu/src/store.ts";
import { kifuUploadIssue, toKifuUploadText } from "../../packages/kifu/src/upload.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KIT = join(ROOT, "tools", "ulgg", "kifu-kit");
const OUT = join(ROOT, "tools", "ulgg", "dist", "ulgg-kifu-kit");

const file = process.argv[2];
if (!file) throw new Error("要給牌譜檔名（~/.ulr-companion/battle/kifu 底下的）");
const store = new KifuFileStore(join(homedir(), ".ulr-companion", "battle"));
const raw = readFileSync(join(store.kifuDir, file), "utf8");
const why = kifuUploadIssue(parseKifuText(raw));
if (why !== null) throw new Error(`這份不符合上傳條件：${why}`);
const lines = raw
  .split("\n")
  .filter((l) => l.trim() !== "")
  .map((l) => JSON.parse(l));

// 樣本去識別化：名字、戰績、頭像、場次鑰匙換掉；戰鬥內容不動
const start = lines.find((l) => l.t === "start");
const realNames = Object.values(start.meta.players).map((p) => p.name);
start.meta.players = Object.fromEntries(
  Object.keys(start.meta.players).map((s) => [
    s,
    { name: `範例玩家${s}`, level: 100, bp: 1500, win: 10, lose: 10, draw: 0, avatar: [] },
  ]),
);
start.meta.roomHash = "0123456789abcdef";
start.key = `sample-${start.meta.side}`;
const text = toKifuUploadText(lines);
for (const n of realNames) if (n && text.includes(n)) throw new Error("樣本裡還有真實玩家名稱");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "sample.jsonl"), text);
writeFileSync(join(OUT, "sample.jsonl.gz"), gzipSync(text));
copyFileSync(join(ROOT, "docs", "ulgg-kifu-upload.md"), join(OUT, "README.md"));
copyFileSync(join(KIT, "demo.html"), join(OUT, "demo.html"));
copyFileSync(join(ROOT, "apps", "tray", "renderer", "kifu", "viewer.js"), join(OUT, "viewer.js"));

// 這一場用得到的美術與資料表
writeKifuArtPack(store, join(OUT, "pack"), { files: [file] });

await build({
  entryPoints: [join(KIT, "ulr-kifu.entry.ts")],
  outfile: join(OUT, "ulr-kifu.js"),
  bundle: true,
  format: "iife",
  globalName: "UlrKifu",
  platform: "browser",
  target: "es2022",
  charset: "utf8",
});
console.log(`${OUT}\n樣本 ${text.length} 字元，gzip ${gzipSync(text).length} bytes`);
