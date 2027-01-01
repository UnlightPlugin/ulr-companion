/**
 * 牌譜（托盤這一半）
 * ==================
 * 錄製本身在引擎與頁面（`@ulr/arbiter-engine` 的 kifu-recorder、cdp-adapter 的 patch-kifu），
 * 這裡管：存在哪、托盤「戰鬥 › 牌譜」頁的清單、播放器視窗。
 *
 *     ~/.ulr-companion/battle/kifu/…jsonl       一場一份
 *     ~/.ulr-companion/battle/store/…           版本快照（資料表、美術），內容定址、跨場共用
 *
 * 放在家目錄而不是 APP_DIR：網頁版與桌面版各開一個托盤時兩個都寫這裡，同一個版本的美術
 * 只存一份。檔名帶 key（隨機）與座位，兩個托盤同時寫不會撞到同一個檔。
 *
 * ## 播放器拿到什麼
 *
 * 主程序把牌譜整理成逐步盤面（`buildReplay`），連同**那一場的**貼圖快照（來源圖的 file:// 網址
 * ＋切法）與當時的資料表一起交給播放器視窗。播放器（renderer/kifu/viewer.js）只畫圖，
 * 不讀檔、不碰遊戲。
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";
import type { IpcMain } from "electron";
import {
  buildViewerData,
  isKifuRoomKind,
  KIFU_ROOM_RULES,
  KifuFileStore,
  normalizeKifuRecordModes,
  kifuFileRule,
  type KifuRecord,
  type KifuRoomKind,
  type KifuViewerData,
} from "@ulr/kifu";
import type { CardCountOpponent } from "@ulr/cdp-adapter";
import { gameFontFiles } from "./game-fonts.js";
import { opponentHistory, summarize, type KifuListItem } from "./kifu-summary.js";
import { uploadReasonText } from "./kifu-upload.js";
import { uploadRow, type KifuUpload, type UploadRowState } from "./kifu-upload-page.js";
import type { TrayContext } from "./tray-context.js";

export const KIFU_ROOT = join(homedir(), ".ulr-companion", "battle");

let store: KifuFileStore | null = null;

export function kifuStore(): KifuFileStore {
  if (store === null) store = new KifuFileStore(KIFU_ROOT);
  return store;
}

// ── 清單 ─────────────────────────────────────────────────────────────────

export type { KifuDice, KifuListItem } from "./kifu-summary.js";

/** 檔名 → （大小＋修改時間, 摘要）。整理一份要讀整個檔，清單常常重開，記起來。 */
const summaries = new Map<string, { stamp: string; item: KifuListItem }>();

let historyTimer: ReturnType<typeof setInterval> | null = null;
let historyPushed = "";

/** 每分鐘看一次牌譜清單，對手紀錄變了就推給引擎（清單有快取，沒新牌譜時不讀檔）。 */
export function startOpponentHistory(engine: {
  setOpponentHistory(h: Record<string, CardCountOpponent>): void;
}): void {
  const tick = (): void => {
    try {
      // 亞城另外整批拿：迪城掛機一天幾百場，只看最近 1000 場的話亞城的對手全被擠掉
      const h = opponentHistory([
        ...listKifu(1000, "alexandria"),
        ...listKifu(1000).filter((k) => k.rule !== "ranked"),
      ]);
      const key = JSON.stringify(h);
      if (key === historyPushed) return;
      historyPushed = key;
      engine.setOpponentHistory(h);
    } catch {
      // 讀不到就下一分鐘再試
    }
  };
  tick();
  if (historyTimer === null) historyTimer = setInterval(tick, 60_000);
}

/**
 * 新的在前，最多 `limit` 份。給了 `kind` 就只列那一類 —— **照檔名的模式先篩再取前 N 份**：
 * 迪城掛機一天幾百場，先取 200 再篩的話亞城那幾場永遠排不進來。
 */
export function listKifu(
  limit = 200,
  kind: KifuRoomKind | null = null,
  skipEmpty = false,
): KifuListItem[] {
  const s = kifuStore();
  const out: KifuListItem[] = [];
  const rule = kind === null ? null : KIFU_ROOM_RULES[kind];
  let files = s.listFiles();
  if (rule !== null) files = files.filter((f) => kifuFileRule(f) === rule);
  // 跳過沒打的場次時要往後多翻才湊得滿 limit 份；最多翻 EMPTY_SCAN 份，不然迪城幾千場
  // 掛機投降會每次都整包讀（第一次讀完之後走快取）。
  let scanned = 0;
  for (const file of files) {
    if (out.length >= limit || scanned >= (skipEmpty ? EMPTY_SCAN : limit)) break;
    scanned++;
    const item = summaryOf(s, file);
    if (item === null || (skipEmpty && item.empty)) continue;
    out.push(item);
  }
  return out;
}

const EMPTY_SCAN = 3000;

/** 雜湊 → 資料表。幾千場共用同幾份，一份幾 MB，只解析一次。 */
const tableCache = new Map<string, unknown>();

/** 這一場當時的角色表（清單寫角色名用） */
function charaTables(s: KifuFileStore, rec: KifuRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of ["CharaCards", "Characters"]) {
    const sha = rec.snap?.tables[name] ?? rec.start?.meta.tables[name] ?? null;
    if (sha === null) continue;
    if (!tableCache.has(sha)) {
      const text = s.readTable(sha);
      if (text === null) continue; // 還沒存好，下次再讀
      tableCache.set(sha, JSON.parse(text));
    }
    out[name] = tableCache.get(sha);
  }
  return out;
}

function summaryOf(s: KifuFileStore, file: string): KifuListItem | null {
  const hit = summaries.get(file);
  // 開場超過 2 小時的不會再寫，連 stat 都不用 —— 翻幾千份時這個差很多。
  // （不能用「有結果了」判斷：結果之後還會補寫版本快照那一行）
  if (hit !== undefined && Date.now() - hit.item.startedAt > 2 * 3600_000) return hit.item;
  try {
    const st = statSync(join(s.kifuDir, file));
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (hit !== undefined && hit.stamp === stamp) return hit.item;
    const rec = s.readKifu(file);
    const item = summarize(file, rec, st.size, charaTables(s, rec));
    summaries.set(file, { stamp, item });
    return item;
  } catch {
    return null; // 寫到一半、被刪掉 —— 跳過
  }
}

// ── 播放資料 ─────────────────────────────────────────────────────────────

/** 一份牌譜的播放資料。圖與字型給 file:// 網址。 */
export function openKifuData(file: string): KifuViewerData {
  const s = kifuStore();
  const data = buildViewerData(s, file, (sha) => {
    const p = s.blobPath(sha);
    return p === null ? null : pathToFileURL(p).href;
  });
  // 字型讀這台電腦上的遊戲安裝檔；沒裝桌面版就只有牌譜存到的那個，其餘用替代字
  for (const [family, path] of Object.entries(gameFontFiles()))
    data.fonts[family] = pathToFileURL(path).href;
  return data;
}

// ── 播放器視窗 ───────────────────────────────────────────────────────────

let viewer: BrowserWindow | null = null;
let viewerFile: string | null = null;

/** 開播放器視窗（已經開著就換牌譜、拉到前面）。 */
export function openKifuViewer(file: string, preload: string, rendererDir: string): void {
  viewerFile = file;
  if (viewer !== null && !viewer.isDestroyed()) {
    viewer.webContents.send("ulr:kifu-file", file);
    if (viewer.isMinimized()) viewer.restore();
    viewer.focus();
    return;
  }
  viewer = new BrowserWindow({
    // 戰鬥畫布 760×680 ＋ 下面的控制列
    width: 1100,
    height: 790,
    minWidth: 780,
    minHeight: 600,
    title: "牌譜",
    autoHideMenuBar: true,
    backgroundColor: "#11131a",
    webPreferences: { preload, contextIsolation: true, sandbox: true },
  });
  viewer.on("closed", () => {
    viewer = null;
    viewerFile = null;
  });
  void viewer.loadFile(join(rendererDir, "kifu.html"));
}

const MIME: Record<string, string> = {
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
  jpg: "image/jpeg",
  otf: "font/otf",
  ttf: "font/ttf",
  woff: "font/woff",
  woff2: "font/woff2",
};

/** 遊戲裡播：圖與字型換成 data URL（遊戲頁面讀不到本機檔案） */
export function kifuDataInline(file: string): KifuViewerData {
  const s = kifuStore();
  return buildViewerData(s, file, (sha) => {
    const p = s.blobPath(sha);
    if (p === null) return null;
    const ext = p.slice(p.lastIndexOf(".") + 1).toLowerCase();
    return `data:${MIME[ext] ?? "application/octet-stream"};base64,${readFileSync(p).toString("base64")}`;
  });
}

/** 清單的一列加上它在 UL.GG 的狀態。 */
export interface KifuListRow extends KifuListItem {
  upload: UploadRowState | null;
  /** 不能上傳的原因（給人看的）；可以傳、或不是亞城的是 null */
  uploadWhy: string | null;
}

export function registerKifuPage(
  ipc: Pick<IpcMain, "handle">,
  ctx: TrayContext,
  open: (file: string) => void,
  rendererDir: string,
  upload: KifuUpload | null,
): void {
  ipc.handle("ulr:kifu-play-ingame", async (_e, file: unknown): Promise<string> => {
    if (typeof file !== "string") return "bad-file";
    const engine = ctx.engine;
    if (engine === null) return "not-connected";
    const source = readFileSync(join(rendererDir, "kifu", "viewer.js"), "utf8");
    const r = await engine.showKifuInGame(source, kifuDataInline(file));
    if (r === "in-battle") ctx.log("· 戰鬥中不開復盤畫面（會蓋住遊戲），打完再開");
    else if (r.startsWith("ok")) ctx.log("· 復盤畫面開在遊戲裡了（← → 換步、空白鍵播放、Esc 關）");
    else ctx.log(`✗ 遊戲裡的復盤畫面開不起來：${r}`);
    return r;
  });
  ipc.handle("ulr:kifu-list", (_e, kind: unknown): KifuListRow[] =>
    listKifu(200, isKifuRoomKind(kind) ? kind : null, true).map((k) => ({
      ...k,
      upload: k.rule === "ranked" ? uploadRow(upload, k.file) : null,
      uploadWhy:
        k.rule === "ranked" && k.uploadIssue !== null ? uploadReasonText(k.uploadIssue) : null,
    })),
  );
  ipc.handle("ulr:kifu-play", (_e, file: unknown) => {
    if (typeof file !== "string") return false;
    open(file);
    return true;
  });
  ipc.handle("ulr:kifu-current", () => viewerFile);
  ipc.handle("ulr:kifu-data", (_e, file: unknown) => {
    if (typeof file !== "string") throw new Error("要給牌譜檔名");
    return openKifuData(file);
  });
  ipc.handle("ulr:kifu-record", async (_e, on: unknown) => {
    if (typeof on !== "boolean") return;
    ctx.patchProfile({ kifuRecord: on });
    await ctx.engine?.setKifuEnabled(on);
    ctx.log(on ? "· 牌譜錄製已開啟" : "· 牌譜錄製已關閉");
    ctx.pushState();
  });
  ipc.handle("ulr:kifu-modes", (_e, value: unknown) => {
    const kifuModes = normalizeKifuRecordModes(value);
    ctx.patchProfile({ kifuModes });
    ctx.engine?.setKifuModes(kifuModes);
    ctx.pushState();
    return kifuModes;
  });
  ipc.handle("ulr:card-counter", (_e, on: unknown) => {
    if (typeof on !== "boolean") return;
    ctx.patchProfile({ cardCounter: on });
    ctx.engine?.setCardCounter(on);
    ctx.log(on ? "· 記牌面板已開啟" : "· 記牌面板已關閉");
    ctx.pushState();
  });
}
