/**
 * 牌譜上傳到 UL.GG：排隊、送出、重試（規格：docs/ulgg-kifu-upload.md）
 * ====================================================================
 * 一次送一場。排隊的東西落地在 `~/.ulr-companion/battle/ulgg/`，托盤重開接著送：
 *
 *     <牌譜檔名>.json    狀態：排隊中／傳好了／不傳了
 *     <牌譜檔名>.gz      第一次送出時的原始位元組，送完就刪
 *
 * ⚠ **重試一定要送同一包位元組。** UL.GG 用內容去重：插件更新後轉換器若有改，重新轉一次
 * 就會變成「同場版本衝突」。所以第一次送之前先存下來。
 *
 * ⚠ 網頁版與桌面版各開一個托盤時，兩個行程共用這個資料夾。`owner` 記這一場是誰排的，
 * 只送自己的 —— 兩邊的上傳碼可能是不同帳號。
 *
 * ⚠ 上傳碼不進記錄檔、不進錯誤訊息；記錄檔玩家會直接貼給別人看。
 *
 * 這支不 import electron（測試在 Node 裡跑）；接線在 kifu-upload-page.ts。
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareKifuUpload, type KifuUploadIssue } from "@ulr/kifu";

export const ULGG_UPLOAD_API = "https://ulgg.online/api/kifu_upload.php";
const REPLAY_URL = "https://ulgg.online/pages/kifu_mine.php?id=";
const TIMEOUT_MS = 20_000;

/** 兩場之間隔多久。UL.GG 每碼 60 秒最多 30 次。 */
const GAP_MS = 2500;
/** 連不上或 5xx：同一包等這麼久再送，用完就不送了。 */
const RETRY_WAITS_MS = [60, 120, 240, 480, 960].map((s) => s * 1000);

export const isUploadToken = (v: unknown): v is string =>
  typeof v === "string" && /^ulk_[0-9a-f]{64}$/.test(v);

// ── 送一次 ───────────────────────────────────────────────────────────────

export type SendResult =
  | { action: "done"; id: string; url: string; matched: boolean }
  /** `limited`：429，整條佇列等；不算這一場失敗 */
  | { action: "retry"; status: number; reason: string; waitMs: number; limited: boolean }
  /** 上傳碼或權限的問題，換哪一場都一樣 */
  | { action: "pause"; status: number; reason: string }
  | { action: "stop"; status: number; reason: string };

export async function sendKifu(
  body: Buffer,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<SendResult> {
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(ULGG_UPLOAD_API, {
      method: "POST",
      // 帶著上傳碼，不跟著轉址走
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "X-ULGG-Token": token,
        "Content-Type": "application/x-ndjson",
        "Content-Encoding": "gzip",
      },
      body: new Uint8Array(body),
    });
    // 讀到一半斷線也算沒送成：分不出對方收了沒，用同一包再送一次就知道
    text = await res.text();
  } catch {
    return { action: "retry", status: 0, reason: "network", waitMs: 0, limited: false };
  }
  const { status } = res;
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    // 反向代理的錯誤頁不是 JSON
  }
  // 原因會進記錄檔與畫面：只收代號，不收伺服器給的任意文字
  const given = data?.reason;
  const reason =
    typeof given === "string" && /^[a-z_]{1,40}$/.test(given) ? given : "unexpected_response";
  if (status === 200) {
    const id = data?.id;
    // 首版一律私人；回的不是私人就不當成功，免得畫面說「只有你看得到」
    if (
      data?.ok === true &&
      data.visibility === "private" &&
      typeof id === "string" &&
      /^k_[0-9a-f]{32}$/.test(id) &&
      data.url === REPLAY_URL + id
    )
      return { action: "done", id, url: data.url, matched: Number.isInteger(data.fight_id) };
    return { action: "stop", status, reason };
  }
  if (status === 429 || status >= 500) {
    const after = Number(res.headers.get("Retry-After"));
    const waitMs = after > 0 ? Math.min(after, 3600) * 1000 : 0;
    return { action: "retry", status, reason, waitMs, limited: status === 429 };
  }
  return { action: status === 401 || status === 403 ? "pause" : "stop", status, reason };
}

// ── 佇列 ─────────────────────────────────────────────────────────────────

export interface UploadRecord {
  v: 1;
  state: "pending" | "done" | "stopped";
  /** 哪一份配置排的 */
  owner: string;
  queuedAt: number;
  /** 失敗幾次（429 不算） */
  attempts: number;
  /** 這個時刻之後才再送 */
  nextAt: number;
  /** done */
  url?: string;
  matched?: boolean;
  /** stopped：UL.GG 的 `reason`、`network`，或本機檢查的原因 */
  reason?: string;
}

export interface UploadPause {
  status: number;
  reason: string;
}

export interface KifuUploaderOptions {
  dir: string;
  owner: string;
  /** 牌譜檔原文；讀不到就 throw */
  read: (file: string) => string;
  /** 沒有就不送 */
  token: () => string | null;
  /** 401／403 之後停住，記在設定裡，重開也不會再去撞 */
  paused: () => UploadPause | null;
  setPaused: (p: UploadPause | null) => void;
  log: (line: string) => void;
  now?: () => number;
  fetch?: typeof fetch;
}

export interface UploadQueueState {
  pending: number;
  sending: boolean;
  paused: UploadPause | null;
  /** 對方要求等到這個時刻（或剛連不上，先等一下）；沒有是 0。兩場之間固定的間隔不算 */
  waitUntil: number;
}

const FILE_RE = /^[0-9A-Za-z_-]+\.jsonl$/;

export class KifuUploader {
  #o: KifuUploaderOptions;
  #pending = new Map<string, UploadRecord>();
  /** 送完的不會再變，記起來省得一直讀檔 */
  #done = new Map<string, UploadRecord>();
  #sending: string | null = null;
  #waitUntil = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = true;

  constructor(opts: KifuUploaderOptions) {
    this.#o = opts;
    for (const f of this.#list()) {
      const r = this.#read(f);
      if (r?.state === "pending" && r.owner === opts.owner) this.#pending.set(f, r);
    }
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  // ── 落地 ──

  #list(): string[] {
    try {
      return readdirSync(this.#o.dir)
        .filter((f) => f.endsWith(".jsonl.json"))
        .map((f) => f.slice(0, -".json".length));
    } catch {
      return [];
    }
  }

  #path(file: string, ext: "json" | "gz"): string {
    if (!FILE_RE.test(file)) throw new Error("不是牌譜檔名");
    return join(this.#o.dir, `${file}.${ext}`);
  }

  #read(file: string): UploadRecord | null {
    try {
      const r = JSON.parse(readFileSync(this.#path(file, "json"), "utf8")) as UploadRecord;
      return r.v === 1 ? r : null;
    } catch {
      return null;
    }
  }

  #write(file: string, data: string | Buffer, ext: "json" | "gz"): void {
    mkdirSync(this.#o.dir, { recursive: true });
    const path = this.#path(file, ext);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  }

  #save(file: string, r: UploadRecord): void {
    this.#write(file, JSON.stringify(r), "json");
    if (r.state === "pending") {
      this.#pending.set(file, r);
      return;
    }
    this.#pending.delete(file);
    if (r.state === "done") this.#done.set(file, r);
    rmSync(this.#path(file, "gz"), { force: true });
  }

  // ── 對外 ──

  /**
   * 排進佇列，回真的排進去幾場。
   * @param manual 玩家自己選的：之前失敗的、另一個托盤排著的也重新排
   */
  add(files: readonly string[], manual: boolean): number {
    let n = 0;
    for (const file of files) {
      const old = this.recordOf(file);
      if (old?.state === "done" || this.#pending.has(file)) continue;
      if (old !== null && !manual) continue;
      const r: UploadRecord = {
        v: 1,
        state: "pending",
        owner: this.#o.owner,
        queuedAt: this.#now(),
        attempts: 0,
        nextAt: 0,
      };
      if (old === null) {
        // 兩個托盤接著同一個遊戲時會同時想排同一場：先建立檔案的那個送
        mkdirSync(this.#o.dir, { recursive: true });
        try {
          writeFileSync(this.#path(file, "json"), JSON.stringify(r), { flag: "wx" });
        } catch {
          continue;
        }
      }
      this.#save(file, r);
      n++;
    }
    this.kick();
    return n;
  }

  /** 還沒送的全部不送了。正在送的那一場收得到回應就照樣記下來。 */
  cancel(): number {
    const files = [...this.#pending.keys()];
    for (const file of files) {
      this.#pending.delete(file);
      if (!this.#mine(file)) continue;
      rmSync(this.#path(file, "gz"), { force: true });
      rmSync(this.#path(file, "json"), { force: true });
    }
    return files.length;
  }

  recordOf(file: string): UploadRecord | null {
    return this.#pending.get(file) ?? this.#done.get(file) ?? this.#read(file);
  }

  isSending(file: string): boolean {
    return this.#sending === file;
  }

  state(): UploadQueueState {
    return {
      pending: this.#pending.size,
      sending: this.#sending !== null,
      paused: this.#o.paused(),
      waitUntil: this.#waitUntil - this.#now() > GAP_MS ? this.#waitUntil : 0,
    };
  }

  start(): void {
    this.#stopped = false;
    this.kick();
  }

  /** 正在送的那一場不等：下次開起來會用同一包再送，UL.GG 認得出是同一場。 */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** 換了上傳碼、解除暫停、有新的進佇列之後叫。 */
  kick(): void {
    if (this.#stopped || this.#sending !== null) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const wait = this.nextDelay();
    if (wait === null) return;
    // setTimeout 超過 2^31 ms 會變成馬上執行
    this.#timer = setTimeout(() => void this.sendNext(), Math.min(wait, 3600_000));
  }

  /** 幾毫秒後該送下一場；沒有要送的是 null。 */
  nextDelay(): number | null {
    const next = this.#next();
    if (next === null || this.#o.token() === null || this.#o.paused() !== null) return null;
    return Math.max(0, this.#waitUntil - this.#now(), next[1].nextAt - this.#now());
  }

  #next(): [string, UploadRecord] | null {
    let best: [string, UploadRecord] | null = null;
    for (const e of this.#pending)
      if (
        best === null ||
        e[1].nextAt < best[1].nextAt ||
        (e[1].nextAt === best[1].nextAt && e[1].queuedAt < best[1].queuedAt)
      )
        best = e;
    return best;
  }

  /** 檔案還在，而且還是這個托盤排的（另一個托盤的玩家可能接手了）。 */
  #mine(file: string): boolean {
    const r = this.#read(file);
    return r?.state === "pending" && r.owner === this.#o.owner;
  }

  /** 送一場（到時候了才送）。計時器與測試叫的。 */
  async sendNext(): Promise<void> {
    if (this.#sending !== null || this.nextDelay() !== 0) return this.kick();
    const [file, rec] = this.#next()!;
    const token = this.#o.token()!;
    this.#sending = file;
    try {
      await this.#send(file, rec, token);
    } catch (err) {
      // 寫檔失敗（磁碟滿、被防毒鎖住）：先放著，不要原地空轉
      this.#waitUntil = this.#now() + RETRY_WAITS_MS[0]!;
      this.#o.log(`✗ 牌譜上傳的佇列寫不進去：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#sending = null;
      this.kick();
    }
  }

  async #send(file: string, rec: UploadRecord, token: string): Promise<void> {
    if (!this.#mine(file)) {
      this.#pending.delete(file);
      return;
    }
    const body = this.#body(file);
    if (typeof body === "string") {
      this.#save(file, { ...rec, state: "stopped", reason: body });
      this.#o.log(`✗ 這場牌譜不能上傳：${uploadReasonText(body)}（${file}）`);
      return;
    }
    const r = await sendKifu(body, token, this.#o.fetch);
    const now = this.#now();
    this.#waitUntil = now + GAP_MS;
    if (r.action === "done") {
      this.#save(file, { ...rec, state: "done", url: r.url, matched: r.matched });
      this.#o.log(`✓ 牌譜傳到 UL.GG 了（私人${r.matched ? "" : "，還沒對到對戰紀錄"}）`);
      return;
    }
    // 送的時候玩家按了取消
    if (!this.#pending.has(file)) return;
    if (r.action === "pause") {
      // 送出去之後玩家換過碼：這個結果是舊碼的
      if (this.#o.token() !== token) return;
      this.#o.setPaused({ status: r.status, reason: r.reason });
      this.#o.log(`✗ 牌譜上傳停住了：${uploadPauseText(r)}`);
      return;
    }
    if (r.action === "retry" && r.limited) {
      this.#waitUntil = now + Math.max(r.waitMs, RETRY_WAITS_MS[0]!);
      return;
    }
    const wait = RETRY_WAITS_MS[rec.attempts];
    if (r.action === "stop" || wait === undefined) {
      this.#save(file, { ...rec, state: "stopped", reason: r.reason });
      this.#o.log(`✗ 牌譜沒有上傳：${uploadReasonText(r.reason)}（HTTP ${r.status}）`);
      return;
    }
    // 多半是網站或網路的問題，後面排著的也先等
    this.#waitUntil = now + RETRY_WAITS_MS[0]!;
    this.#save(file, {
      ...rec,
      attempts: rec.attempts + 1,
      nextAt: now + Math.max(wait, r.waitMs),
    });
  }

  /** 要送的位元組；不能送回原因。 */
  #body(file: string): Buffer | KifuUploadIssue | "missing" {
    try {
      return readFileSync(this.#path(file, "gz"));
    } catch {
      // 第一次送
    }
    let text: string;
    try {
      text = this.#o.read(file);
    } catch {
      return "missing";
    }
    const r = prepareKifuUpload(text);
    if (!r.ok) return r.issue;
    this.#write(file, r.body, "gz");
    return r.body;
  }
}

// ── 給人看的說法 ─────────────────────────────────────────────────────────

const REASONS: Record<string, string> = {
  no_start: "開場沒錄到",
  format: "牌譜格式版本不對",
  rule: "目前只收亞歷山卓城",
  partial: "中途才開始錄",
  room_hash: "沒有場次鑰匙",
  players: "少了雙方的名字或戰績",
  gap: "錄到的內容有缺，或還沒收尾",
  no_result: "沒打完",
  one_turn: "第 1 回合就結束，UL.GG 不收",
  broken_line: "檔案有壞掉的行",
  too_large: "檔案太大",
  missing: "牌譜檔不見了",
  not_accepted: "UL.GG 不收：角色名稱要跟 UL.GG 綁定的完全一樣，而且同一場不能有不同內容",
  bad_format: "UL.GG 說格式不對",
  unsupported_format: "UL.GG 不認得這個格式版本",
  network: "連不上 UL.GG",
  unavailable: "UL.GG 暫時不能用",
  unexpected_response: "UL.GG 回了看不懂的內容",
};

export function uploadReasonText(reason: string): string {
  return REASONS[reason] ?? reason;
}

export function uploadPauseText(p: UploadPause): string {
  return p.status === 401
    ? "上傳碼不對或已經失效，請到 UL.GG 重新產生再貼上"
    : "UL.GG 拒絕了，請先確認網站的登入與綁定，再按「繼續」";
}
