/**
 * 用看不見的空白視窗把圖壓成 WebP（Node 沒有 WebP 編碼器，`nativeImage` 只會 PNG／JPEG）
 *
 * 一張不到一秒。視窗第一次用到才開，`close()` 收掉。
 */

import { BrowserWindow } from "electron";
import type { ArtEncoder } from "./kifu-art-shrink.js";

/** 0.95 肉眼看不出差別、約剩三成；真的還是太大才往下 */
const QUALITIES = [0.95, 0.9, 0.8];
const TIMEOUT_MS = 30_000;

export function openArtEncoder(): { encode: ArtEncoder; close: () => void } {
  let win: BrowserWindow | null = null;
  const encode: ArtEncoder = async (image, limit) => {
    if (win === null) {
      win = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      await win.loadURL("about:blank");
    }
    const work = win.webContents.executeJavaScript(`(async () => {
      const bytes = Uint8Array.from(atob("${image.toString("base64")}"), (c) => c.charCodeAt(0));
      const bm = await createImageBitmap(new Blob([bytes]));
      const c = new OffscreenCanvas(bm.width, bm.height);
      c.getContext("2d").drawImage(bm, 0, 0);
      for (const quality of ${JSON.stringify(QUALITIES)}) {
        const b = await c.convertToBlob({ type: "image/webp", quality });
        if (b.type !== "image/webp" || b.size > ${limit}) continue;
        const r = new FileReader();
        return await new Promise((done) => {
          r.onload = () => done(r.result.split(",")[1]);
          r.onerror = () => done(null);
          r.readAsDataURL(b);
        });
      }
      return null;
    })()`) as Promise<string | null>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((done) => {
      timer = setTimeout(() => done(null), TIMEOUT_MS);
    });
    try {
      const b64 = await Promise.race([work, late]);
      return b64 === null ? null : Buffer.from(b64, "base64");
    } catch {
      return null; // 圖解不開
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    encode,
    close: () => {
      win?.destroy();
      win = null;
    },
  };
}
