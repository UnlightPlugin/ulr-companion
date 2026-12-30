/**
 * 給 ulgg 的瀏覽器版解析器（tools/ulgg/kifu-kit）打包得起來。
 *
 * 2026-12-30 併進「借圖」之後，`viewer-data.ts` 牽到讀檔的模組，交接包就建不出來了，
 * 而平常的檢查不會跑到那支腳本。
 */

import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("瀏覽器版不牽到 node 的模組", async () => {
  const out = await build({
    entryPoints: [
      fileURLToPath(new URL("../../../tools/ulgg/kifu-kit/ulr-kifu.entry.ts", import.meta.url)),
    ],
    bundle: true,
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
  expect(out.errors).toEqual([]);
});
