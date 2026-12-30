/**
 * 本機牌譜 → 上傳內容。規格見 docs/ulgg-kifu-upload.md，兩邊要一起改。
 * 插件之後做上傳功能時以這支為準。
 */

/** 這份能不能上傳；不能回原因，可以回 null。 */
export function rejectReason(lines) {
  const start = lines.find((l) => l.t === "start");
  if (start === undefined) return "no_start";
  if (start.meta.partial) return "partial";
  if (start.meta.rule !== "ranked" && start.meta.rule !== "duel") return "rule";
  if (typeof start.meta.roomHash !== "string") return "no_room_hash";
  const end = lines.find((l) => l.t === "end");
  if (end === undefined) return "no_end";
  const seqs = new Set(lines.filter((l) => l.t === "ev").map((l) => l.seq));
  for (let i = 0; i <= end.lastSeq; i++) if (!seqs.has(i)) return "gap";
  const names = lines.filter((l) => l.t === "ev").flatMap((l) => l.ev.map((e) => e[2]));
  if (!names.includes("result")) return "no_result";
  // 一開場就投降的（掛機互刷）沒有可看的內容
  if (!names.includes("turn_end")) return "no_turn";
  return null;
}

export function parseLines(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 寫到一半的行
    }
  }
  return out;
}

/**
 * 貼圖的身分：載入清單上的是 `名稱|網址`，其他只有名稱。`standchara_A` 這種名稱固定，
 * 內容卻是這一場的角色，要靠網址分。
 */
export function textureId(key, loader) {
  const a = loader.find((x) => x.key === key);
  return a === undefined ? key : `${key}|${a.url}`;
}

/** 遊戲版本＝主程式檔名，每次改版都會換。 */
export const gameVersion = (meta) => meta.client.find((f) => f.startsWith("main.")) ?? null;

/**
 * 這場要用到哪些美術與資料表。
 *
 * ⚠ 不給圖的雜湊：帶半透明的圖從畫布匯出時，不同電腦編出來的位元組可能不同，雜湊對不起來。
 * 資料表是原文，雜湊可以跨電腦比。
 */
function artLine(lines) {
  const { meta } = lines.find((l) => l.t === "start");
  const end = lines.find((l) => l.t === "end");
  const snap = lines.find((l) => l.t === "snap");
  const keys = new Set([
    ...meta.loader.map((a) => a.key),
    ...(end?.textures ?? []),
    ...Object.keys(snap?.textures ?? {}),
  ]);
  const ids = [...keys].filter((k) => !k.endsWith("_effect")).map((k) => textureId(k, meta.loader));
  const tables = snap?.tables ?? meta.tables;
  return { t: "art", game: gameVersion(meta), tables, textures: ids.sort() };
}

/** 去掉 ulgg 用不到的欄位，重複的批次只留一份。 */
export function toUploadText(lines) {
  const out = [];
  const seen = new Set();
  for (const l of lines) {
    const id = l.t === "ev" ? `ev${l.seq}` : l.t;
    if (seen.has(id)) continue;
    seen.add(id);
    if (l.t === "start") {
      const { loader: _l, baseURL: _b, client: _c, ...meta } = l.meta;
      out.push({ ...l, meta });
    } else if (l.t === "ev") out.push(l);
    else if (l.t === "end")
      out.push({ t: "end", endedAt: l.endedAt, reason: l.reason, lastSeq: l.lastSeq });
  }
  out.push(artLine(lines));
  return `${out.map((l) => JSON.stringify(l)).join("\n")}\n`;
}
