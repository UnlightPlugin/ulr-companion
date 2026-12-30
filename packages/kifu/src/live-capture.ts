/**
 * 戰鬥中就把美術存下來（玩家 2026-12-30：「可以開始時就索取圖片嗎？一有新的也索取」）
 * ==================================================================================
 * 原本只在打完那一刻補快照。渦打 1 回合就結束，戰鬥場景收掉時貼圖已經被官方卸掉 ——
 * 3,855 場渦裡有 3,528 場因此沒有背景、立繪與介面圖。
 *
 * 現在開場就照官方的載入清單一張一張要，戰鬥中新載入的（技能特效、換角）一出現也要。
 *
 * - **不碰網路**：圖是從遊戲記憶體匯出的（見 cdp-adapter 的 buildKifuCaptureTextureExpression）。
 * - **同一個版本要過的不再要**：`known` 照遊戲版本記在存放區，所以只有改版後的頭幾場有事做。
 * - 一次一張、中間停一下，不擋戰鬥畫面。
 * - 巨型共用圖集（頭像、卡面）這裡不要：它們常駐，打完再照用到的格匯出就好。
 */

import type { KifuMeta, KifuTextureInfo } from "@ulr/cdp-adapter";
import { canonicalJson, isGeneratedTextureKey, type KifuTextureEntry } from "./format.js";
import { decodeDataUrl, extOf } from "./data-url.js";
import { sha256Hex, type KifuStore } from "./store.js";

/** 戰鬥中向頁面要一張圖。還沒載入回 null。 */
export type KifuCaptureTexture = (key: string, fresh: boolean) => Promise<KifuTextureInfo | null>;

const GAP_MS = 60;
/** 清單上的圖還沒載進來：隔這麼久再看一次 */
const RETRY_MS = 700;
/** 等了這麼多輪還沒載入的就算了（約 40 秒），打完再看 */
const MAX_ROUNDS = 60;
/** 連續失敗這麼多次＝頁面斷了，不再要 */
const MAX_ERRORS = 5;

/**
 * 遊戲版本：主程式檔名＋角色卡表。每次改版主程式檔名都會換。認不出版本回 null（不跨場記）。
 */
export function kifuGameVersion(meta: Pick<KifuMeta, "client" | "tables">): string | null {
  const main = meta.client.find((f) => f.startsWith("main."));
  if (main === undefined) return null;
  return sha256Hex(`${main}\n${meta.tables.CharaCards ?? ""}`).slice(0, 16);
}

/**
 * 一張貼圖的身分。載入清單上的要連網址一起看：`standchara_A` 這種名字固定，
 * 內容卻是這一場的角色。
 */
export function kifuTextureId(key: string, loader: ReadonlyMap<string, string>): string {
  const url = loader.get(key);
  return url === undefined ? key : `${key}|${url}`;
}

export function loaderUrls(meta: Pick<KifuMeta, "loader">): Map<string, string> {
  return new Map(meta.loader.map((a) => [a.key, a.url]));
}

/** 存一張貼圖（來源圖都是 data URL）。有來源拿不到就不存，回 null。 */
function putTexture(store: KifuStore, info: KifuTextureInfo): string | null {
  const sources: string[] = [];
  for (const u of info.sources) {
    const b = u === null ? null : decodeDataUrl(u);
    if (u === null || b === null) return null;
    const sha = sha256Hex(b);
    if (!store.hasBlob(sha)) store.putBlob(sha, extOf(u, null), b);
    sources.push(sha);
  }
  if (sources.length === 0) return null;
  const entry: KifuTextureEntry = {
    sources,
    paths: sources.map(() => "canvas"),
    frames: info.frames,
    ...(info.bitmapFont !== undefined ? { bitmapFont: info.bitmapFont } : {}),
  };
  const json = canonicalJson(entry);
  const sha = sha256Hex(json);
  if (!store.hasTexture(sha)) store.putTexture(sha, json);
  return sha;
}

/** 一場戰鬥的邊打邊存。 */
export class KifuLiveCapture {
  /** 這場拿得到的貼圖：key → 貼圖快照的 sha（含以前就存過的） */
  readonly textures = new Map<string, string>();
  readonly version: string | null;
  /** 這場新存了幾張 */
  added = 0;
  #store: KifuStore;
  #capture: KifuCaptureTexture;
  #loader: Map<string, string>;
  #known: Record<string, string>;
  #queue: { key: string; fresh: boolean }[] = [];
  #asked = new Set<string>();
  #stopped = false;
  #wake: (() => void) | null = null;
  #done: Promise<void>;

  constructor(store: KifuStore, meta: KifuMeta, capture: KifuCaptureTexture) {
    this.#store = store;
    this.#capture = capture;
    this.#loader = loaderUrls(meta);
    this.version = kifuGameVersion(meta);
    this.#known = this.version === null ? {} : (store.readKnown?.(this.version) ?? {});
    this.want([...this.#loader.keys()], false);
    this.#done = this.#run();
  }

  /** @param fresh 戰鬥中剛載入的（整張要）；不是的話太大張就留到打完 */
  want(keys: readonly string[], fresh: boolean): void {
    if (this.#stopped) return;
    for (const key of keys) {
      if (this.#asked.has(key) || isGeneratedTextureKey(key)) continue;
      this.#asked.add(key);
      const sha = this.#known[kifuTextureId(key, this.#loader)];
      if (sha !== undefined && this.#intact(sha)) this.textures.set(key, sha);
      // 剛載入的可能很快就被卸掉，排前面
      else if (fresh) this.#queue.unshift({ key, fresh });
      else this.#queue.push({ key, fresh });
    }
    this.#wake?.();
  }

  /** 不再要新的；回傳的 promise 等手上那一張存完。 */
  stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    return this.#done;
  }

  #intact(sha: string): boolean {
    const text = this.#store.hasTexture(sha) ? this.#store.readTexture?.(sha) : null;
    if (text === null || text === undefined) return false;
    const e = JSON.parse(text) as KifuTextureEntry;
    return e.sources.every((s) => s !== null && this.#store.hasBlob(s));
  }

  #sleep(ms: number | null): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return new Promise((ok) => {
      const t = ms === null ? null : setTimeout(ok, ms);
      this.#wake = () => {
        if (t !== null) clearTimeout(t);
        ok();
      };
    });
  }

  async #run(): Promise<void> {
    let misses = 0;
    let rounds = 0;
    let errors = 0;
    while (!this.#stopped) {
      const next = this.#queue.shift();
      if (next === undefined) {
        await this.#sleep(null);
        continue;
      }
      let info: KifuTextureInfo | null = null;
      try {
        info = await this.#capture(next.key, next.fresh);
        errors = 0;
      } catch {
        // 頁面忙：當作還沒載入。斷線不會有收尾的回報，靠連續失敗停下來
        if (++errors >= MAX_ERRORS) return;
      }
      if (info === null) {
        // 載入清單上的等它載進來；剛載入又不見的就是被卸掉了，下次出現再說
        if (next.fresh) this.#asked.delete(next.key);
        else if (rounds < MAX_ROUNDS) this.#queue.push(next);
        misses++;
        // 剩下的都還沒載入：整輪問過一遍再等，不要空轉
        if (misses >= this.#queue.length) {
          misses = 0;
          rounds++;
          await this.#sleep(RETRY_MS);
        }
        continue;
      }
      misses = 0;
      if (info.partial !== true) this.#save(info);
      await this.#sleep(GAP_MS);
    }
  }

  #save(info: KifuTextureInfo): void {
    try {
      const sha = putTexture(this.#store, info);
      if (sha === null) return;
      this.textures.set(info.key, sha);
      this.added++;
      this.remember(kifuTextureId(info.key, this.#loader), sha);
    } catch {
      // 寫檔失敗：打完那次快照會再試
    }
  }

  /** 這個版本記過的東西（`font:<檔名>` → 字型 blob 的 sha） */
  recall(id: string): string | null {
    return this.#known[id] ?? null;
  }

  remember(id: string, sha: string): void {
    if (this.version === null) return;
    // 另一個托盤也可能在寫同一份：先讀回來再加
    this.#known = { ...this.#known, ...this.#store.readKnown?.(this.version), [id]: sha };
    this.#store.writeKnown?.(this.version, this.#known);
  }
}
