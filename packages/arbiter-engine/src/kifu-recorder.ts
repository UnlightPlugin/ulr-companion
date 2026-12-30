/**
 * 牌譜錄製（Node 這一半）
 * ======================
 * 頁面錄製器（cdp-adapter 的 patch-kifu）送三種回報，這裡把它們交給存放區（`@ulr/kifu`），
 * 一場結束之後排隊補版本快照。
 *
 * 快照排成一條佇列一場一場來：連打的時候上一場的快照還沒做完，下一場就結束了 ——
 * 兩場同時對頁面要檔，第二場就看不到第一場剛存好的、同一張圖會搬兩次。
 *
 * **美術在戰鬥中就開始存**（live-capture.ts）：渦打 1 回合就結束，打完才要已經被卸掉了。
 * 打完那次快照只補戰鬥中沒拿到的與巨型圖集。
 *
 * **要不要錄**在開場時照當時的設定決定（record-filter.ts）。「2 回合以上」的那種先留在記憶體，
 * 進到第 2 回合才開始寫檔 —— 不寫了再刪，托盤當掉也不會留下半份。
 *
 * 失敗一律只寫記錄：牌譜本體（事件）在戰鬥中就已經落地了，快照沒做成只是那場重播時
 * 少了當時的美術（同版本的其他場存了的話還是看得到）。
 */

import type {
  CdpAdapter,
  KifuEventsReport,
  KifuMeta,
  KifuReport,
  KifuStartReport,
} from "@ulr/cdp-adapter";
import {
  decideKifuRecord,
  DEFAULT_KIFU_RECORD_MODES,
  KifuLiveCapture,
  KifuSnapshotCache,
  reachedTurn2,
  snapshotMatch,
  type KifuPage,
  type KifuRecordModes,
  type KifuStore,
} from "@ulr/kifu";

/** 模式代號 → 記錄檔裡的說法 */
const RULE_NAMES: Record<string, string> = {
  duel: "對戰",
  ranked: "排名戰",
  quest: "任務",
  raid: "渦",
  event: "活動",
};

export interface KifuSaved {
  key: string;
  /** 存放區裡的檔案（`KifuFileStore` 才有） */
  path: string | null;
  meta: KifuMeta;
  events: number;
  reason: string;
}

export interface KifuRecorderOptions {
  store: KifuStore;
  log: (line: string) => void;
  /** 一場存好（含快照）之後叫。托盤拿來更新清單。 */
  onSaved?: (saved: KifuSaved) => void;
}

/** 用 adapter 實作快照要的四件事。 */
export function kifuPageOf(adapter: CdpAdapter): KifuPage {
  return {
    readTable: (name) => adapter.kifuReadTable(name),
    textureInfo: (keys, used) => adapter.kifuTextureInfo(keys, used),
    hashUrls: (urls) => adapter.kifuHashUrls(urls),
    readUrl: async (url) => {
      const b = await adapter.kifuReadUrl(url);
      return b === null ? null : new Uint8Array(b);
    },
    fontFiles: () => adapter.kifuFontFiles(),
    captureTexture: (key, fresh) => adapter.kifuCaptureTexture(key, fresh),
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class KifuRecorder {
  #opts: KifuRecorderOptions;
  #metas = new Map<string, KifuMeta>();
  #counts = new Map<string, number>();
  #cache = new KifuSnapshotCache();
  #queue: Promise<void> = Promise.resolve();
  #modes: KifuRecordModes = { ...DEFAULT_KIFU_RECORD_MODES };
  /** 不錄的那幾場（後面的回報全部丟掉） */
  #skipped = new Set<string>();
  /** 等第 2 回合的那幾場 */
  #held = new Map<string, { start: KifuStartReport; events: KifuEventsReport[] }>();
  #live = new Map<string, KifuLiveCapture>();

  constructor(opts: KifuRecorderOptions) {
    this.#opts = opts;
  }

  /** 哪些場要錄。已經開打的那場照開場時的設定。 */
  setModes(modes: KifuRecordModes): void {
    this.#modes = { ...modes };
  }

  /** 換了一個頁面（重連、重載）：美術網域換了，網址快取作廢。 */
  resetSession(): void {
    this.#cache = new KifuSnapshotCache();
    // 舊頁面上那場不會再有收尾的回報
    for (const live of this.#live.values()) void live.stop();
    this.#live.clear();
    this.#held.clear();
    this.#skipped.clear();
  }

  /** 等排著的快照都做完（測試與關閉用）。 */
  idle(): Promise<void> {
    return this.#queue;
  }

  /**
   * 收一則頁面回報。`page` 是結束時拿來補快照的；給 null 就只存事件、不補快照
   * （例如已經斷線）。
   */
  handle(report: KifuReport, page: KifuPage | null): void {
    const { store, log } = this.#opts;
    try {
      if (report.type === "kifu-start") {
        const decision = decideKifuRecord(report.meta, this.#modes);
        if (decision === "skip") {
          this.#skipped.add(report.key);
          return;
        }
        if (page?.captureTexture !== undefined) {
          const capture = page.captureTexture.bind(page);
          this.#live.set(report.key, new KifuLiveCapture(store, report.meta, capture));
        }
        if (decision === "wait") {
          this.#held.set(report.key, { start: report, events: [] });
          return;
        }
        this.#begin(report);
        return;
      }
      if (this.#skipped.has(report.key)) {
        if (report.type === "kifu-end") this.#skipped.delete(report.key);
        return;
      }
      if (report.type === "kifu-textures") {
        const live = this.#live.get(report.key);
        live?.want(report.added, true);
        live?.want(report.seen, false);
        return;
      }
      const held = this.#held.get(report.key);
      if (held !== undefined) {
        if (report.type === "kifu-end") {
          this.#held.delete(report.key);
          void this.#takeLive(report.key)?.stop();
          return;
        }
        held.events.push(report);
        if (!reachedTurn2(report.events)) return;
        this.#held.delete(report.key);
        this.#begin(held.start);
        for (const e of held.events) this.#append(e);
        return;
      }
      if (report.type === "kifu-events") {
        this.#append(report);
        return;
      }
      store.end(report);
      const live = this.#takeLive(report.key);
      const meta = this.#metas.get(report.key);
      const events = this.#counts.get(report.key) ?? 0;
      this.#metas.delete(report.key);
      this.#counts.delete(report.key);
      if (meta === undefined) {
        void live?.stop();
        log(`· 牌譜收尾了一場沒看到開場的（${events} 則事件）—— 多半是托盤在戰鬥中途重開過`);
        return;
      }
      log(`● 牌譜存好了（${events} 則事件）`);
      const path = store.pathOf?.(report.key) ?? null;
      const saved: KifuSaved = { key: report.key, path, meta, events, reason: report.reason };
      if (page === null) {
        void live?.stop();
        this.#opts.onSaved?.(saved);
        return;
      }
      const cache = this.#cache;
      // 馬上停：場景已經收了，再問也只是佔著頁面
      const stopped = live?.stop();
      this.#queue = this.#queue.then(async () => {
        const t0 = Date.now();
        try {
          await stopped;
          const res = await snapshotMatch(page, store, meta, report, cache, live);
          store.writeSnapshot(report.key, res.snap);
          const kb = Math.round(res.bytes / 1024);
          const early = live?.added ?? 0;
          const miss = res.snap.missing.length;
          log(
            `· 版本快照：${res.added === 0 ? "這個版本的資料與美術都存過了" : `新存 ${res.added} 個檔（${kb} KB）`}${early > 0 ? `（戰鬥中先存了 ${early} 張圖）` : ""}，${Date.now() - t0} ms${miss > 0 ? `；${miss} 項沒存到（${res.snap.missing.slice(0, 3).join("；")}${miss > 3 ? "…" : ""}）` : ""}`,
          );
        } catch (err) {
          log(`✗ 版本快照失敗：${describe(err)}（牌譜本身已經存好了）`);
        }
        this.#opts.onSaved?.(saved);
      });
    } catch (err) {
      log(`✗ 牌譜寫檔失敗：${describe(err)}`);
    }
  }

  #takeLive(key: string): KifuLiveCapture | null {
    const live = this.#live.get(key) ?? null;
    this.#live.delete(key);
    return live;
  }

  #append(report: KifuEventsReport): void {
    this.#opts.store.append(report);
    this.#counts.set(report.key, (this.#counts.get(report.key) ?? 0) + report.events.length);
  }

  #begin(report: KifuStartReport): void {
    const m = report.meta;
    this.#metas.set(report.key, m);
    this.#counts.set(report.key, 0);
    this.#opts.store.begin(report);
    const rule = m.rule === null ? "?" : (RULE_NAMES[m.rule] ?? m.rule);
    this.#opts.log(
      `● 牌譜開始錄（${rule}、地點 ${m.stage ?? "?"}、座位 ${m.side ?? "?"}${m.partial ? `，第 ${m.attachTurn ?? "?"} 回合才接上，前面沒錄到` : ""}）`,
    );
  }
}
