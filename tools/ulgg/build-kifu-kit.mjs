/**
 * 做給 ulgg 的牌譜交接包：文件、解析器、播放器、範例頁、一份去識別化的實戰樣本。
 *
 *     node tools/ulgg/build-kifu-kit.mjs <牌譜檔名>
 *
 * 輸出在 tools/ulgg/dist/ulgg-kifu-kit/（不進版控：樣本是真的對戰、pack 裡是遊戲美術）。
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import {
  gameVersion,
  parseLines,
  rejectReason,
  textureId,
  toUploadText,
} from "./kifu-kit/upload-form.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KIT = join(ROOT, "tools", "ulgg", "kifu-kit");
const OUT = join(ROOT, "tools", "ulgg", "dist", "ulgg-kifu-kit");
const BATTLE = join(homedir(), ".ulr-companion", "battle");

const file = process.argv[2];
if (!file) throw new Error("要給牌譜檔名（~/.ulr-companion/battle/kifu 底下的）");
const lines = parseLines(readFileSync(join(BATTLE, "kifu", file), "utf8"));
const why = rejectReason(lines);
if (why !== null) throw new Error(`這份不符合上傳條件：${why}`);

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
const text = toUploadText(lines);
for (const n of realNames) if (n && text.includes(n)) throw new Error("樣本裡還有真實玩家名稱");

rmSync(OUT, { recursive: true, force: true });
for (const d of ["tables", "textures", "blobs"])
  mkdirSync(join(OUT, "pack", d), { recursive: true });
writeFileSync(join(OUT, "sample.jsonl"), text);
writeFileSync(join(OUT, "sample.jsonl.gz"), gzipSync(text));
copyFileSync(join(ROOT, "docs", "ulgg-kifu-upload.md"), join(OUT, "README.md"));
copyFileSync(join(KIT, "demo.html"), join(OUT, "demo.html"));
copyFileSync(join(ROOT, "apps", "tray", "renderer", "kifu", "viewer.js"), join(OUT, "viewer.js"));

// 這一場用得到的美術與資料表。blob 去掉副檔名，網址只靠雜湊就拼得出來
const store = join(BATTLE, "store");
const blobFile = new Map(readdirSync(join(store, "blobs")).map((f) => [f.slice(0, 64), f]));
const blob = (sha) => {
  const f = blobFile.get(sha);
  if (f !== undefined) copyFileSync(join(store, "blobs", f), join(OUT, "pack", "blobs", sha));
};
const snap = lines.find((l) => l.t === "snap");
for (const sha of Object.values(snap?.tables ?? {}))
  copyFileSync(join(store, "tables", `${sha}.json`), join(OUT, "pack", "tables", `${sha}.json`));
for (const sha of Object.values(snap?.textures ?? {})) {
  const t = readFileSync(join(store, "textures", `${sha}.json`), "utf8");
  writeFileSync(join(OUT, "pack", "textures", `${sha}.json`), t);
  for (const s of JSON.parse(t).sources) if (s !== null) blob(s);
}
for (const sha of Object.values(snap?.fontFiles ?? {})) blob(sha);
const ids = {};
for (const [key, sha] of Object.entries(snap?.textures ?? {}))
  ids[textureId(key, start.meta.loader)] = sha;
for (const [name, sha] of Object.entries(snap?.fontFiles ?? {})) ids[`font:${name}`] = sha;
const game = gameVersion(start.meta);
writeFileSync(
  join(OUT, "pack", "index.json"),
  JSON.stringify({ order: [game], games: { [game]: ids } }),
);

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
