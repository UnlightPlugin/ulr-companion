/**
 * 素材貢獻的執行與托盤頁（「戰鬥 › 牌譜」的素材那一塊）
 *
 * 打開開關＝玩家確認有權提供這些素材（送審要附 `rights_confirmed`），沒開就完全不送。
 * 自動送一天最多一次，而且 UL.GG 真的缺檔才送：每一件都要站務人工審，待審件上限 32。
 */

import { rmSync } from "node:fs";
import { artFailText, isArtToken, uploadKifuArt } from "./kifu-art-upload.js";
import type { KifuUploadSettings } from "./kifu-upload-page.js";
import type { IpcHandle } from "./tray-context.js";

const DAY_MS = 24 * 3600_000;

export interface ArtPageState {
  available: boolean;
  enabled: boolean;
  hasToken: boolean;
  /** 正在做什麼；沒在做是 null */
  busy: string | null;
  /** 上一次的結果 */
  last: string | null;
  error?: string;
}

export interface KifuArtDeps {
  settings: KifuUploadSettings;
  /** 素材包放哪（每次重做，送完就刪） */
  dir: string;
  /** 整理素材包（另一個行程） */
  build: () => Promise<void>;
  log: (line: string) => void;
  now?: () => number;
  upload?: typeof uploadKifuArt;
}

export class KifuArtContributor {
  #d: KifuArtDeps;
  #busy: string | null = null;
  #last: string | null = null;
  #cancel = false;

  constructor(deps: KifuArtDeps) {
    this.#d = deps;
  }

  state(error?: string | null): ArtPageState {
    const s = this.#d.settings;
    return {
      available: true,
      enabled: s.art.enabled,
      hasToken: s.artToken !== null,
      busy: this.#busy,
      last: this.#last,
      ...(error ? { error } : {}),
    };
  }

  cancel(): void {
    this.#cancel = true;
  }

  /** 一場存好了：一天最多自動送一次。 */
  onSaved(): void {
    const now = (this.#d.now ?? Date.now)();
    if (now - this.#d.settings.art.triedAt >= DAY_MS) void this.run(true);
  }

  async run(auto: boolean): Promise<void> {
    const { settings, dir, log } = this.#d;
    const token = settings.artToken;
    if (this.#busy !== null || token === null || !settings.art.enabled) return;
    this.#busy = "整理素材中";
    this.#cancel = false;
    try {
      settings.setArt({ triedAt: (this.#d.now ?? Date.now)() });
      await this.#d.build();
      const r = await (this.#d.upload ?? uploadKifuArt)({
        dir,
        token,
        lastBody: settings.art.lastBody,
        onlyIfMissing: auto,
        cancelled: () => this.#cancel,
        progress: (n, total) => {
          if (n === 0) log(`· UL.GG 素材：對方缺 ${total} 個檔，開始上傳`);
          this.#busy = `上傳中 ${n}/${total}`;
        },
        waiting: (w) => {
          const sec = Math.round(w.waitMs / 1000);
          this.#busy = `${artFailText(w)}，${sec} 秒後再試`;
          log(`· UL.GG 素材：${this.#busy}（${w.op} HTTP ${w.status} ${w.reason}）`);
        },
      });
      const big = (n: number) => (n > 0 ? `；${n} 個檔太大，UL.GG 收不下` : "");
      if (r.state === "submitted") {
        settings.setArt({ lastBody: r.bodySha });
        this.#last = `送審了（補了 ${r.sent} 個檔${big(r.tooBig)}），等站務審查`;
      } else if (r.state === "nothing") this.#last = `沒有新的素材要送${big(r.tooBig)}`;
      else if (r.state === "cancelled") this.#last = "取消了，下次會從沒傳的接著傳";
      else {
        this.#last = `沒送成：${artFailText(r)}`;
        // 碼有問題就不要每天去撞
        if (r.status === 401 || r.status === 403) settings.setArt({ enabled: false });
      }
      log(
        `${r.state === "failed" ? "✗" : "·"} UL.GG 素材：${this.#last}${r.state === "failed" ? `（HTTP ${r.status} ${r.reason}）` : ""}`,
      );
    } catch (err) {
      this.#last = "沒送成：素材整理不出來";
      log(`✗ UL.GG 素材整理失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#busy = null;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 被防毒鎖住：下次整理前會再清
      }
    }
  }
}

const NONE: ArtPageState = {
  available: false,
  enabled: false,
  hasToken: false,
  busy: null,
  last: null,
};

export function registerKifuArtPage(
  ipc: IpcHandle,
  art: KifuArtContributor | null,
  settings: KifuUploadSettings | null,
): void {
  const state = (error?: string | null) => art?.state(error) ?? NONE;
  ipc.handle("ulr:kifu-art-state", () => state());
  ipc.handle("ulr:kifu-art-enable", (_e, on: unknown) => {
    if (typeof on === "boolean") settings?.setArt({ enabled: on });
    if (on === false) art?.cancel();
    return state();
  });
  ipc.handle("ulr:kifu-art-token", (_e, token: unknown) => {
    if (settings === null) return state();
    if (token === null) {
      art?.cancel();
      settings.clearArtToken();
      return state();
    }
    const t = typeof token === "string" ? token.trim() : "";
    if (!isArtToken(t)) return state("這不是素材碼：應該是 ula_ 開頭、後面 64 個字");
    return state(settings.setArtToken(t));
  });
  /** 不等做完（可能要十幾分鐘），畫面每 5 秒會來問進度 */
  ipc.handle("ulr:kifu-art-run", () => {
    void art?.run(false);
    return state();
  });
  ipc.handle("ulr:kifu-art-cancel", () => {
    art?.cancel();
    return state();
  });
}
