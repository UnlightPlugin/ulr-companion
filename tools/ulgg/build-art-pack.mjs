/**
 * 把這台電腦存過的遊戲美術整理成 kifu-pack.zip，交給 UL.GG。
 *
 *     npm run ulgg:art-pack
 *
 * 要在**平常打遊戲、錄牌譜的那台電腦**跑：美術在 ~/.ulr-companion/battle/store，不進版控。
 * 只讀存放區，不碰遊戲、不連網路。輸出在 tools/ulgg/dist/（不進版控）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readCardNames, scanCardArtDir } from "../../apps/tray/src/card-art.ts";
import { writeKifuArtPack } from "../../packages/kifu/src/art-pack.ts";
import { KifuFileStore } from "../../packages/kifu/src/store.ts";

// 測試與別台電腦搬過來的存放區用：npm run ulgg:art-pack -- <battle 資料夾>
const battle = process.argv[2] ?? join(homedir(), ".ulr-companion", "battle");
const dist = fileURLToPath(new URL("./dist", import.meta.url));
const out = join(dist, "kifu-pack");
const zip = join(dist, "kifu-pack.zip");

const store = new KifuFileStore(battle);
if (store.listFiles().length === 0) {
  console.error(`✗ ${store.kifuDir} 裡沒有牌譜。這支要在平常打遊戲的那台電腦上跑。`);
  process.exit(1);
}

// 玩家用「卡面替換」換過的卡，快照存到的是玩家自己的圖，不能交出去
const mods = join(process.env.APPDATA ?? "", "ulr-companion", "mods");
const scan = scanCardArtDir(join(mods, "cards"), readCardNames(join(mods, "card-names.json")));
const skipCards = new Set(scan.files.map((f) => f.frame).filter((f) => f !== null));

rmSync(out, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(out, { recursive: true });
const r = writeKifuArtPack(store, out, { skipCards });
writeFileSync(join(dist, "kifu-pack-report.json"), JSON.stringify(r, null, 1));

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const part = (p) => `${p.have.length}/${p.have.length + p.missing.length}`;
console.log(`讀了 ${r.matches} 場、${r.games.length} 個遊戲版本`);
console.log(`立繪 ${part(r.stands)}、卡面 ${part(r.cards)}、場景 ${r.stages.length} 個`);
console.log(`貼圖 ${r.textures}、資料表 ${r.tables}、圖 ${r.blobs}，共 ${mb(r.bytes)}`);
if (skipCards.size > 0) console.log(`沒收：你用卡面替換換掉的 ${skipCards.size} 張`);
if (r.broken.length > 0) console.log(`⚠ 存放區有 ${r.broken.length} 個壞檔，跳過了`);
if (r.variants.length > 0) {
  console.log(
    `⚠ ${r.variants.length} 張卡面存到不只一種圖，用了最常見的那種。以前裝過卡面替換的話`,
  );
  console.log("  請先看過再交出去（把檔名加上 .webp 就能開）：");
  for (const v of r.variants) console.log(`    ${v.card}  blobs/${v.picked}`);
}

// Windows 內建的 bsdtar 會做 zip；Git Bash 的 tar 是 GNU 版、不會，所以指定路徑
const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
const packed =
  existsSync(tar) &&
  spawnSync(tar, ["-a", "-c", "-f", zip, "-C", dist, "kifu-pack"], { stdio: "inherit" }).status ===
    0;
console.log(packed ? `✓ ${zip}（${mb(statSync(zip).size)}）` : `✓ ${out}（請自己壓成 zip）`);
