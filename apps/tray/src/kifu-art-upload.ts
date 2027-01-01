/**
 * 遊戲素材送到 UL.GG 審查（規格：https://ulgg.online/pages/kifu_art_api.php，摘要在
 * docs/ulgg-kifu-upload.md「素材上傳」）
 * ================================================================================
 * 只給站方授權的貢獻者用，素材碼（`ula_`）跟玩家的上傳碼（`ulk_`）是兩回事。
 *
 *     missing  問哪些檔 UL.GG 沒有        put  一個一個補        submit  送審
 *
 * 內容就是 `writeKifuArtPack` 整理出來的那一包，這支只管送。沒做完沒關係：檔名是內容雜湊，
 * 下次重問一次 missing 就接得上，所以不另外記進度。
 *
 * ⚠ 素材碼不進記錄檔、不進錯誤訊息。
 *
 * 這支不 import electron；整理那一包在另一個行程（kifu-art-child.ts，可能要一分鐘），接線在 main.ts。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@ulr/kifu";

export const ULGG_ART_API = "https://ulgg.online/api/kifu_art.php";
const TIMEOUT_MS = 60_000;
/** 每碼每分鐘 120 次，留一點餘裕 */
const GAP_MS = 600;
const BATCH = 1024;
const MAX_INDEX = 2 * 1024 * 1024;
/** 連不上、429、5xx：最少等這麼久再送同一個，用完就停 */
const RETRY_WAITS_MS = [30, 60, 120, 240].map((s) => s * 1000);
const SHA_RE = /^[0-9a-f]{64}$/;

export const isArtToken = (v: unknown): v is string =>
  typeof v === "string" && /^ula_[0-9a-f]{64}$/.test(v);

type Kind = "tables" | "textures" | "blobs";
interface ArtObject {
  kind: Kind;
  sha: string;
}
interface ArtIndex {
  order: string[];
  games: Record<string, Record<string, string>>;
}

export type ArtUploadResult =
  /** `tooBig`：幾個檔超過對方入口的上限，沒送（用到的圖也從索引拿掉） */
  | { state: "submitted"; id: string; sent: number; tooBig: number; bodySha: string }
  /** 跟上次送審的一模一樣，或 UL.GG 什麼都不缺（除了收不下的） */
  | { state: "nothing"; tooBig: number }
  | { state: "cancelled" }
  | { state: "failed"; status: number; reason: string };

export interface ArtUploadOptions {
  /** `writeKifuArtPack` 的輸出資料夾 */
  dir: string;
  token: string;
  /** 上次送審的內容雜湊 */
  lastBody: string | null;
  /** 自動送的：UL.GG 什麼都不缺就不送審（待審件有上限） */
  onlyIfMissing: boolean;
  cancelled: () => boolean;
  progress?: (done: number, total: number) => void;
  /** 被退回、要等一下再送同一個。等的時候沒有別的動靜，不講出來看起來像卡住 */
  waiting?: (r: { status: number; reason: string; op: string; waitMs: number }) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** 對方回的不能重試，或重試用完了。 */
class ArtError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}
class Cancelled extends Error {}

const NOTE =
  "由 ULR Companion 從遊戲畫面的快照整理。已排除目前裝著的自訂卡面，以及同一張卡存到不只一種圖的卡面；不含玩家資料。超過 1 MB 的圖重新壓縮過，尺寸不變。";

export async function uploadKifuArt(o: ArtUploadOptions): Promise<ArtUploadResult> {
  const fetchFn = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let calls = 0;

  const call = async (
    query: string,
    type: string,
    body: string | Buffer,
  ): Promise<Record<string, unknown>> => {
    for (let attempt = 0; ; attempt++) {
      if (o.cancelled()) throw new Cancelled();
      if (calls++ > 0) await sleep(GAP_MS);
      let status = 0;
      let reason = "network";
      let after = 0;
      try {
        const res = await fetchFn(`${ULGG_ART_API}?${query}`, {
          method: "POST",
          // 帶著素材碼，不跟著轉址走
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { "X-ULGG-Art-Token": o.token, "Content-Type": type },
          body: typeof body === "string" ? body : new Uint8Array(body),
        });
        const text = await res.text();
        status = res.status;
        after = Number(res.headers.get("Retry-After")) || 0;
        let data: Record<string, unknown> | null = null;
        try {
          data = JSON.parse(text) as Record<string, unknown> | null;
        } catch {
          // 反向代理的錯誤頁不是 JSON
        }
        if (status === 200 && data?.ok === true) return data;
        // 原因會進記錄檔與畫面：只收代號，不收伺服器給的任意文字
        const given = data?.reason;
        reason =
          typeof given === "string" && /^[a-z_]{1,40}$/.test(given) ? given : "unexpected_response";
      } catch {
        status = 0;
        reason = "network";
      }
      // 507＝暫存滿了，要等站方處理，重試沒有用
      const again = status === 0 || status === 429 || (status >= 500 && status !== 507);
      const wait = RETRY_WAITS_MS[attempt];
      if (!again || wait === undefined) throw new ArtError(status, reason);
      const waitMs = Math.max(wait, Math.min(after, 3600) * 1000);
      o.waiting?.({ status, reason, op: /^op=([a-z]+)/.exec(query)![1]!, waitMs });
      await sleep(waitMs);
    }
  };

  try {
    const index = JSON.parse(readFileSync(join(o.dir, "index.json"), "utf8")) as ArtIndex;
    const { objects, tables, fonts } = listObjects(o.dir, index);

    // ── 1. 查缺 ──
    const missing: ArtObject[] = [];
    for (let i = 0; i < objects.length; i += BATCH) {
      const batch = objects.slice(i, i + BATCH);
      const asked = new Set(batch.map((x) => `${x.kind}/${x.sha}`));
      const r = await call("op=missing", "application/json", JSON.stringify({ objects: batch }));
      if (!Array.isArray(r.missing)) throw new ArtError(200, "unexpected_response");
      for (const m of r.missing as Partial<ArtObject>[]) {
        // 只補自己問過的：回來的名字會拿去組檔案路徑
        if (!asked.has(`${m?.kind}/${m?.sha}`)) throw new ArtError(200, "unexpected_response");
        missing.push({ kind: m.kind!, sha: m.sha! });
      }
    }
    // v1 不收新字型：對方沒有的就從索引拿掉
    const noFont = new Set(missing.filter((m) => fonts.has(m.sha)).map((m) => m.sha));
    for (const ids of Object.values(index.games))
      for (const [id, sha] of Object.entries(ids))
        if (id.startsWith("font:") && noFont.has(sha)) delete ids[id];
    const todo = missing.filter((m) => !noFont.has(m.sha));

    const tooBig = new Set<string>();
    const submitBody = () =>
      JSON.stringify({
        format: 1,
        source: "ULR-Companion",
        // 玩家在托盤打開開關時確認的（見 kifu-art-page.ts）
        rights_confirmed: true,
        note: NOTE,
        index,
        tables: tables.filter((sha) => !tooBig.has(sha)),
      });
    const nothingNew = (body: string) => o.onlyIfMissing || sha256Hex(body) === o.lastBody;
    const full = submitBody();
    if (todo.length === 0 && nothingNew(full)) return { state: "nothing", tooBig: 0 };
    if (Buffer.byteLength(full) > MAX_INDEX) throw new ArtError(0, "index_too_large");

    // ── 2. 補傳：先圖，再指到圖的貼圖 ──
    const rank: Record<Kind, number> = { blobs: 0, tables: 1, textures: 2 };
    todo.sort((a, b) => rank[a.kind] - rank[b.kind]);
    o.progress?.(0, todo.length);
    // 規格寫圖片 8 MiB，但網站入口可能更小（2026-12-31 是 1 MB）：收不下的跳過，不要卡住其他的
    let cap = Infinity;
    let sent = 0;
    const lacksImage = (sha: string) => blobsOf(o.dir, sha).some((s) => tooBig.has(s));
    for (const [i, { kind, sha }] of todo.entries()) {
      const bytes = readFileSync(filePath(o.dir, kind, sha));
      // 圖沒送成的貼圖不送，也不另外算一個
      const skip = kind === "textures" && lacksImage(sha);
      if (!skip && bytes.length >= cap) tooBig.add(sha);
      else if (!skip) {
        try {
          const r = await call(`op=put&kind=${kind}&sha=${sha}`, "application/octet-stream", bytes);
          if (r.sha !== undefined && r.sha !== sha) throw new ArtError(200, "unexpected_response");
          sent++;
        } catch (err) {
          if (!(err instanceof ArtError) || err.status !== 413) throw err;
          cap = bytes.length;
          tooBig.add(sha);
        }
      }
      o.progress?.(i + 1, todo.length);
    }
    // 索引只能指到對方有的，不然整件 422
    if (tooBig.size > 0)
      for (const ids of Object.values(index.games))
        for (const [id, sha] of Object.entries(ids))
          if (!id.startsWith("font:") && (tooBig.has(sha) || lacksImage(sha))) delete ids[id];

    // ── 3. 送審 ──
    const body = submitBody();
    if (sent === 0 && nothingNew(body)) return { state: "nothing", tooBig: tooBig.size };
    const r = await call("op=submit", "application/json", body);
    if (typeof r.id !== "string" || !SHA_RE.test(r.id))
      throw new ArtError(200, "unexpected_response");
    return {
      state: "submitted",
      id: r.id,
      sent,
      tooBig: tooBig.size,
      bodySha: sha256Hex(body),
    };
  } catch (err) {
    if (err instanceof Cancelled) return { state: "cancelled" };
    if (err instanceof ArtError) return { state: "failed", status: err.status, reason: err.reason };
    throw err;
  }
}

const filePath = (dir: string, kind: Kind, sha: string): string =>
  join(dir, kind, kind === "blobs" ? sha : `${sha}.json`);

/** 一個貼圖用到的圖檔 */
function blobsOf(dir: string, texture: string): string[] {
  const e = JSON.parse(readFileSync(filePath(dir, "textures", texture), "utf8")) as {
    sources: (string | null)[];
  };
  return e.sources.filter((s) => s !== null);
}

/** 索引真的用到的才列（整理時也會寫出沒被選上的圖）。 */
function listObjects(
  dir: string,
  index: ArtIndex,
): { objects: ArtObject[]; tables: string[]; fonts: Set<string> } {
  const blobs = new Set<string>();
  const textures = new Set<string>();
  const fonts = new Set<string>();
  for (const ids of Object.values(index.games))
    for (const [id, sha] of Object.entries(ids))
      (id.startsWith("font:") ? fonts : textures).add(sha);
  for (const sha of textures) for (const s of blobsOf(dir, sha)) blobs.add(s);
  const tables = (JSON.parse(readFileSync(join(dir, "tables.json"), "utf8")) as string[]).sort();
  const all = (kind: Kind, shas: Iterable<string>): ArtObject[] =>
    [...shas].sort().map((sha) => ({ kind, sha }));
  return {
    objects: [
      ...all("tables", tables),
      ...all("textures", textures),
      ...all("blobs", [...blobs, ...fonts]),
    ],
    tables,
    fonts,
  };
}

const REASONS: Record<number, string> = {
  0: "連不上 UL.GG",
  400: "UL.GG 說格式不對",
  401: "素材碼不對或已經失效",
  403: "UL.GG 拒絕了，請確認素材碼的授權",
  409: "UL.GG 上同名的檔內容不一樣，請聯絡站方",
  413: "檔案太大",
  415: "UL.GG 不收這種圖",
  422: "UL.GG 說內容對不起來",
  429: "送太快，UL.GG 要求等一下",
  507: "UL.GG 的待審區滿了，等站方處理後再送",
};

export function artFailText(r: { status: number; reason: string }): string {
  if (r.reason === "index_too_large") return "索引太大，超過 UL.GG 的上限";
  return REASONS[r.status] ?? (r.status >= 500 ? "UL.GG 暫時不能用" : "UL.GG 回了看不懂的內容");
}
