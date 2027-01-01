/**
 * 牌譜上傳的設定與托盤頁（「戰鬥 › 牌譜」的 UL.GG 那一塊）
 * ==========================================================
 * 設定放在這份配置自己的 userData（`ulgg-upload.json`），不放共用的 `profiles.json`：
 *
 * - 上傳碼用系統保護（Windows 的 DPAPI）加密，而那把鑰匙跟著 userData 走，別份配置解不開
 * - 整份 profile 每次狀態變動都會推給畫面，上傳碼不該跟著出去
 * - 複製配置時不會連「自動上傳」一起複製
 *
 * 畫面只能問「有沒有存」，拿不到上傳碼本身。
 *
 * 這支不 import electron：加解密由 main.ts 傳進來。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isArtToken } from "./kifu-art-upload.js";
import {
  isUploadToken,
  uploadPauseText,
  uploadReasonText,
  type KifuUploader,
  type UploadPause,
} from "./kifu-upload.js";
import type { IpcHandle, TrayContext } from "./tray-context.js";

/** Electron 的 safeStorage 要用到的那三支。 */
export interface SecretBox {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

interface SettingsFile {
  /** 打完自動上傳 */
  enabled: boolean;
  /** 加密過的上傳碼（base64） */
  token: string | null;
  paused: UploadPause | null;
  /** 素材貢獻（kifu-art-page.ts）的素材碼，一樣加密 */
  artToken: string | null;
  art: ArtSettings;
}

export interface ArtSettings {
  /** 有新素材就送審。打開＝玩家確認有權提供 */
  enabled: boolean;
  /** 上次動手是什麼時候 */
  triedAt: number;
  /** 上次送審的內容雜湊 */
  lastBody: string | null;
}

export class KifuUploadSettings {
  #path: string;
  #box: SecretBox;
  #data: SettingsFile = {
    enabled: false,
    token: null,
    paused: null,
    artToken: null,
    art: { enabled: false, triedAt: 0, lastBody: null },
  };
  #token: string | null = null;
  #artToken: string | null = null;

  constructor(path: string, box: SecretBox) {
    this.#path = path;
    this.#box = box;
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SettingsFile>;
      const token = typeof raw.token === "string" ? this.#open(raw.token, isUploadToken) : null;
      this.#token = token;
      const artToken =
        typeof raw.artToken === "string" ? this.#open(raw.artToken, isArtToken) : null;
      this.#artToken = artToken;
      this.#data = {
        // 預設關：只認明確存過的 true
        enabled: raw.enabled === true,
        token: token === null ? null : raw.token!,
        paused: typeof raw.paused?.status === "number" ? raw.paused : null,
        artToken: artToken === null ? null : raw.artToken!,
        art: {
          enabled: raw.art?.enabled === true,
          triedAt: typeof raw.art?.triedAt === "number" ? raw.art.triedAt : 0,
          lastBody: typeof raw.art?.lastBody === "string" ? raw.art.lastBody : null,
        },
      };
    } catch {
      // 還沒設定過
    }
  }

  /** 解不開（換了 Windows 帳號、userData 重建過）就當沒有，請玩家重貼。 */
  #open(sealed: string, valid: (v: unknown) => v is string): string | null {
    try {
      const t = this.#box.decryptString(Buffer.from(sealed, "base64"));
      return valid(t) ? t : null;
    } catch {
      return null;
    }
  }

  #save(patch: Partial<SettingsFile>): void {
    this.#data = { ...this.#data, ...patch };
    mkdirSync(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.#data, null, 1)}\n`);
    renameSync(tmp, this.#path);
  }

  get enabled(): boolean {
    return this.#data.enabled;
  }
  get token(): string | null {
    return this.#token;
  }
  get paused(): UploadPause | null {
    return this.#data.paused;
  }

  setEnabled(enabled: boolean): void {
    this.#save({ enabled });
  }
  setPaused(paused: UploadPause | null): void {
    this.#save({ paused });
  }

  /** 存上傳碼；回錯誤訊息，成功回 null。系統不能加密時不存，不退回明文。 */
  setToken(token: string): string | null {
    if (!isUploadToken(token)) return "這不是上傳碼：應該是 ulk_ 開頭、後面 64 個字";
    if (!this.#box.isEncryptionAvailable()) return "這台電腦的系統加密不能用，上傳碼沒有存";
    this.#save({ token: this.#box.encryptString(token).toString("base64"), paused: null });
    this.#token = token;
    return null;
  }

  get art(): Readonly<ArtSettings> {
    return this.#data.art;
  }
  get artToken(): string | null {
    return this.#artToken;
  }
  setArt(patch: Partial<ArtSettings>): void {
    this.#save({ art: { ...this.#data.art, ...patch } });
  }
  /** 存素材碼；回錯誤訊息，成功回 null。 */
  setArtToken(token: string): string | null {
    if (!this.#box.isEncryptionAvailable()) return "這台電腦的系統加密不能用，素材碼沒有存";
    this.#save({ artToken: this.#box.encryptString(token).toString("base64") });
    this.#artToken = token;
    return null;
  }
  clearArtToken(): void {
    this.#save({ artToken: null, art: { ...this.#data.art, enabled: false } });
    this.#artToken = null;
  }

  /** 忘掉上傳碼，自動上傳一起關。 */
  clearToken(): void {
    this.#save({ token: null, enabled: false, paused: null });
    this.#token = null;
  }
}

/** 畫面上 UL.GG 那一塊要的東西。 */
export interface UploadPageState {
  /** 命令列開的臨時配置不能上傳 */
  available: boolean;
  enabled: boolean;
  hasToken: boolean;
  pending: number;
  sending: boolean;
  paused: string | null;
  waitUntil: number;
  /** 剛剛那個動作的錯誤 */
  error?: string;
}

/** 清單每一列的上傳狀態。 */
export interface UploadRowState {
  state: "pending" | "sending" | "done" | "stopped";
  url: string | null;
  matched: boolean;
  why: string | null;
}

export interface KifuUpload {
  settings: KifuUploadSettings;
  uploader: KifuUploader;
}

export function uploadRow(up: KifuUpload | null, file: string): UploadRowState | null {
  const r = up?.uploader.recordOf(file) ?? null;
  if (r === null) return null;
  return {
    state: up?.uploader.isSending(file) === true ? "sending" : r.state,
    url: r.url ?? null,
    matched: r.matched === true,
    why: r.reason === undefined ? null : uploadReasonText(r.reason),
  };
}

function pageState(up: KifuUpload | null, error?: string | null): UploadPageState {
  const q = up?.uploader.state();
  return {
    available: up !== null,
    enabled: up?.settings.enabled ?? false,
    hasToken: (up?.settings.token ?? null) !== null,
    pending: q?.pending ?? 0,
    sending: q?.sending ?? false,
    paused: q?.paused ? uploadPauseText(q.paused) : null,
    waitUntil: q?.waitUntil ?? 0,
    ...(error ? { error } : {}),
  };
}

/** 一場錄完存好了：玩家開著自動上傳才排。只收亞城。 */
export function onKifuSaved(
  up: KifuUpload | null,
  saved: { path: string | null; meta: { rule: string | null; partial: boolean } },
): void {
  if (up === null || !up.settings.enabled || up.settings.token === null) return;
  if (saved.path === null || saved.meta.rule !== "ranked" || saved.meta.partial) return;
  up.uploader.add([basename(saved.path)], false);
}

/**
 * @param listed 存著的牌譜檔名（畫面不能指定任意路徑）
 */
export function registerKifuUploadPage(
  ipc: IpcHandle,
  ctx: Pick<TrayContext, "log">,
  up: KifuUpload | null,
  listed: () => string[],
): void {
  ipc.handle("ulr:kifu-upload-state", () => pageState(up));

  ipc.handle("ulr:kifu-upload-enable", (_e, on: unknown) => {
    if (up === null || typeof on !== "boolean") return pageState(up);
    up.settings.setEnabled(on);
    // 關掉就是不想再送了，排著的也不送
    const dropped = on ? 0 : up.uploader.cancel();
    ctx.log(
      on
        ? "· 亞城打完會自動把牌譜傳到 UL.GG"
        : `· 自動上傳牌譜已關閉${dropped > 0 ? `，排著的 ${dropped} 場也取消了` : ""}`,
    );
    return pageState(up);
  });

  ipc.handle("ulr:kifu-upload-token", (_e, token: unknown) => {
    if (up === null) return pageState(up);
    if (token === null) {
      up.uploader.cancel();
      up.settings.clearToken();
      ctx.log("· UL.GG 上傳碼已清除");
      return pageState(up);
    }
    const error = up.settings.setToken(typeof token === "string" ? token.trim() : "");
    if (error === null) {
      ctx.log("· UL.GG 上傳碼已存好");
      up.uploader.kick();
    }
    return pageState(up, error);
  });

  /** 補傳玩家選的那幾場。 */
  ipc.handle("ulr:kifu-upload-files", (_e, files: unknown) => {
    if (up === null || up.settings.token === null || !Array.isArray(files)) return pageState(up);
    const have = new Set(listed());
    const n = up.uploader.add(
      files.filter((f): f is string => have.has(f)),
      true,
    );
    if (n > 0) ctx.log(`· 排了 ${n} 場牌譜要傳到 UL.GG`);
    return pageState(up);
  });

  ipc.handle("ulr:kifu-upload-cancel", () => {
    const n = up?.uploader.cancel() ?? 0;
    if (n > 0) ctx.log(`· 取消了 ${n} 場還沒傳的牌譜`);
    return pageState(up);
  });

  /** 403 之後玩家確認過網站了。401 要換碼才會好，不過再試一次也無妨。 */
  ipc.handle("ulr:kifu-upload-resume", () => {
    if (up === null) return pageState(up);
    up.settings.setPaused(null);
    up.uploader.kick();
    return pageState(up);
  });
}
