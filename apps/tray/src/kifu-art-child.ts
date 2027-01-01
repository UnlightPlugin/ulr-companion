/**
 * 整理素材包（另一個行程，main.ts 用 utilityProcess 開）
 *
 * 要翻過每一場牌譜，一萬多場要 14 秒到一分鐘；放在主程序做，托盤會整個停住。做完就結束。
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KifuFileStore, writeKifuArtPack } from "@ulr/kifu";

export interface ArtChildJob {
  /** 牌譜存放區 */
  root: string;
  out: string;
  /** 玩家用模組換掉的卡面 */
  skipCards: string[];
}

const job = JSON.parse(process.argv[2]!) as ArtChildJob;
rmSync(job.out, { recursive: true, force: true });
mkdirSync(job.out, { recursive: true });
const r = writeKifuArtPack(new KifuFileStore(job.root), job.out, {
  skipCards: new Set(job.skipCards),
  dropVariants: true,
});
writeFileSync(join(job.out, "tables.json"), JSON.stringify(r.tableShas));
// utilityProcess 跑完不會自己結束；不叫這一行，主程序會永遠停在「整理素材中」
process.exit(0);
