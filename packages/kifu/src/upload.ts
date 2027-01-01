/**
 * 本機牌譜 → UL.GG 的上傳內容（規格：docs/ulgg-kifu-upload.md）
 * ==============================================================
 * 純轉換與資格檢查，不碰網路；排隊與送出在托盤的 `kifu-upload.ts`。
 *
 * ⚠ **同一場每次轉出來要一模一樣。** UL.GG 用解壓後的內容去重：內容差一個字就變成「同場
 * 版本衝突」（422）。所以重複的行一律取第一份 —— 牌譜是追加寫的，第一份之後不會再變。
 */

import { gzipSync } from "node:zlib";
import {
  KIFU_FILE_FORMAT,
  parseKifuText,
  type KifuEndLine,
  type KifuEventsLine,
  type KifuLine,
  type KifuRecord,
  type KifuSnapLine,
  type KifuStartLine,
} from "./format.js";
import { kifuTextureId, loaderUrls } from "./live-capture.js";

/** 不能上傳的原因。`broken_line`、`too_large` 要轉換時才知道，其他看牌譜就知道。 */
export type KifuUploadIssue =
  | "no_start"
  | "format"
  | "rule"
  | "partial"
  | "room_hash"
  | "players"
  | "gap"
  | "no_result"
  | "one_turn"
  | "broken_line"
  | "too_large";

const MIB = 1024 * 1024;
export const KIFU_UPLOAD_MAX_GZIP = 512 * 1024;
const MAX_TEXT = 4 * MIB;
const MAX_LINE = MIB;
const MAX_EVENTS = 80_000;
const MAX_TEXTURES = 2048;
const MAX_TEXTURE_ID = 2048;

/** 這一場 UL.GG 收不收（首版只收亞城）。收就回 null。 */
export function kifuUploadIssue(rec: KifuRecord): KifuUploadIssue | null {
  if (rec.start === null) return "no_start";
  if (rec.start.format !== KIFU_FILE_FORMAT) return "format";
  const m = rec.start.meta;
  if (m.rule !== "ranked") return "rule";
  if (m.partial !== false || (m.attachTurn ?? 1) !== 1) return "partial";
  if (m.side !== "A" && m.side !== "B") return "players";
  if (!/^[0-9a-f]{16}$/.test(m.roomHash ?? "")) return "room_hash";
  // UL.GG 靠名字＋BP＋勝平敗對到自己的對戰紀錄，缺一個就不收
  for (const side of ["A", "B"]) {
    const p = m.players[side];
    if (typeof p?.name !== "string" || p.name === "") return "players";
    if (![p.bp, p.win, p.draw, p.lose].every((n) => Number.isInteger(n))) return "players";
  }
  if (rec.end === null || rec.gaps.length > 0 || rec.end.lastSeq !== rec.lastSeq) return "gap";
  if (rec.events.length > MAX_EVENTS) return "too_large";

  let begun = false;
  let turn2 = false;
  let result = false;
  for (const [, dir, name, args] of rec.events) {
    if (dir !== "in") continue;
    if (name === "game_start") begun = true;
    else if (name === "turn_end") {
      if (begun && Number.isInteger(args[0]) && Number(args[0]) >= 2) turn2 = true;
    } else if (name === "result") {
      const r = (args[0] as { result?: unknown } | null | undefined)?.result;
      if (r !== "win" && r !== "lose" && r !== "draw") continue;
      result = true;
      // 第 1 回合就結束的 UL.GG 不收（問過也送過，2026-12-31 回 422）
      if (begun && !turn2) return "one_turn";
    }
  }
  if (!begun) return "partial";
  return result ? null : "no_result";
}

/** 遊戲主程式的檔名，每次改版都會換。美術包也用它分版本。 */
export function kifuGameFile(meta: Pick<KifuStartLine["meta"], "client">): string | null {
  return meta.client.find((f) => f.startsWith("main.")) ?? null;
}

/**
 * 這場要用到哪些美術與資料表。
 *
 * ⚠ 不給圖的雜湊：帶半透明的圖從畫布匯出時，不同電腦編出來的位元組可能不同，雜湊對不起來。
 * 資料表是原文，雜湊可以跨電腦比。
 */
function artLine(start: KifuStartLine, end: KifuEndLine | null, snap: KifuSnapLine | null): object {
  const { meta } = start;
  const loader = loaderUrls(meta);
  const keys = new Set([
    ...loader.keys(),
    ...(end?.textures ?? []),
    ...Object.keys(snap?.textures ?? {}),
  ]);
  const textures = [...keys]
    .filter((k) => !k.endsWith("_effect"))
    .map((k) => kifuTextureId(k, loader))
    .sort();
  return { t: "art", game: kifuGameFile(meta), tables: snap?.tables ?? meta.tables, textures };
}

/** 去掉 UL.GG 用不到的欄位，重複的只留第一份，批次照 seq 排。 */
export function toKifuUploadText(lines: readonly KifuLine[]): string {
  const start = lines.find((l): l is KifuStartLine => l.t === "start");
  if (start === undefined) throw new Error("牌譜沒有開場");
  const end = lines.find((l): l is KifuEndLine => l.t === "end") ?? null;
  const snap = lines.find((l): l is KifuSnapLine => l.t === "snap") ?? null;
  const events = new Map<number, KifuEventsLine>();
  for (const l of lines) if (l.t === "ev" && !events.has(l.seq)) events.set(l.seq, l);

  const { loader: _loader, baseURL: _baseURL, client: _client, ...meta } = start.meta;
  const out: object[] = [{ ...start, meta }];
  out.push(...[...events.values()].sort((a, b) => a.seq - b.seq));
  if (end !== null)
    out.push({ t: "end", endedAt: end.endedAt, reason: end.reason, lastSeq: end.lastSeq });
  out.push(artLine(start, end, snap));
  return `${out.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

export type KifuUploadBody = { ok: true; body: Buffer } | { ok: false; issue: KifuUploadIssue };

/** 牌譜檔的原文 → 可以直接當 POST body 的 gzip。 */
export function prepareKifuUpload(text: string): KifuUploadBody {
  const lines: KifuLine[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      lines.push(JSON.parse(line) as KifuLine);
    } catch {
      return { ok: false, issue: "broken_line" };
    }
  }
  const issue = kifuUploadIssue(parseKifuText(text));
  if (issue !== null) return { ok: false, issue };

  const out = toKifuUploadText(lines);
  const art = JSON.parse(out.trimEnd().split("\n").at(-1)!) as { textures: string[] };
  const tooLarge =
    Buffer.byteLength(out) > MAX_TEXT ||
    out.split("\n").some((l) => Buffer.byteLength(l) > MAX_LINE) ||
    art.textures.length > MAX_TEXTURES ||
    art.textures.some((id) => Buffer.byteLength(id) > MAX_TEXTURE_ID);
  if (tooLarge) return { ok: false, issue: "too_large" };
  const body = gzipSync(Buffer.from(out, "utf8"));
  if (body.length > KIFU_UPLOAD_MAX_GZIP) return { ok: false, issue: "too_large" };
  return { ok: true, body };
}
