/** data URL 與副檔名（版本快照用）。 */

const EXT_BY_TYPE: Record<string, string> = {
  "image/avif": "avif",
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "application/json": "json",
};

export function extOf(url: string, type: string | null): string {
  if (type !== null) {
    const base = type.split(";")[0]!.trim().toLowerCase();
    const e = EXT_BY_TYPE[base];
    if (e !== undefined) return e;
  }
  if (url.startsWith("data:image/png")) return "png";
  const m = /\.([a-z0-9]{1,5})(?:\?|#|$)/i.exec(url);
  return m === null ? "bin" : m[1]!.toLowerCase();
}

export function decodeDataUrl(url: string): Uint8Array | null {
  const at = url.indexOf(",");
  if (!url.startsWith("data:") || at < 0) return null;
  const head = url.slice(5, at);
  const body = url.slice(at + 1);
  return head.endsWith(";base64")
    ? new Uint8Array(Buffer.from(body, "base64"))
    : new Uint8Array(Buffer.from(decodeURIComponent(body), "utf8"));
}
