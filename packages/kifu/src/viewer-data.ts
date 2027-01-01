/**
 * 播放器要的資料：逐步盤面＋那一場的貼圖快照＋當時的資料表
 * ======================================================
 * 托盤主程序（播放器視窗）與遊戲內復盤共用。圖檔給什麼網址由呼叫端決定（托盤給 file://，
 * 遊戲內給 data: 或 blob:），這裡只給 sha。
 */

import { borrowTextures } from "./borrow.js";
import { countDeck } from "./counter.js";
import {
  isPvpRule,
  kifuCost,
  kifuDuration,
  type KifuDuration,
  type KifuTextureEntry,
} from "./format.js";
import { PUBLIC_DECKS, type PublicDeck } from "./public-decks.js";
import { applyHindsight } from "./hindsight.js";
import { mergePerspectives } from "./merge.js";
import { buildReplay, type Replay } from "./replay.js";
import type { KifuFileStore } from "./store.js";
import {
  kifuThinkTimes,
  summarizeThink,
  type KifuThink,
  type KifuThinkSummary,
} from "./think-time.js";
import { charaLabels, localizeSteps, VIEWER_TABLES } from "./viewer-tables.js";

export interface KifuViewerTexture {
  /** 來源圖（呼叫端換成網址；沒存到是 null） */
  sources: (string | null)[];
  frames: Record<string, number[]>;
  bitmapFont: unknown;
}

export interface KifuViewerData {
  file: string;
  replay: Replay;
  /** 這場打了多久 */
  duration: KifuDuration | null;
  /** 亞城打幾 C（其他模式 null） */
  cost: number | null;
  /** 雙方出戰的角色（「蕾塔 R1」） */
  charas: { own: string[]; opponent: string[] };
  /** 雙方按 OK 花多久（`at` 是距開場毫秒）；對手不是真人的（任務、渦）是 null */
  think: { list: KifuThink[]; me: KifuThinkSummary; opponent: KifuThinkSummary } | null;
  textures: Record<string, KifuViewerTexture>;
  /** 當時的資料表（立繪原點、狀態名稱、技能名） */
  tables: Record<string, unknown>;
  /** 字型（BradleyGratis）→ 網址 */
  fonts: Record<string, string>;
  /** 給人看的提醒（沒有快照、中途才錄…） */
  warnings: string[];
  /** 這個地點的公牌表（記牌用；沒有表的地點是 null） */
  deck: PublicDeck | null;
  /** 實際抽到的牌跟公牌表對得上（改版換牌時是 false，記牌不顯示） */
  deckOk: boolean;
}

/**
 * 同一場（roomHash 相同）、另一個座位的牌譜。檔名開頭是開始時間（到秒），兩邊開場只差幾秒，
 * 只讀前後一分鐘內的檔。
 */
function findCounterpart(
  store: KifuFileStore,
  file: string,
  roomHash: string | null,
  side: string | null,
): Replay | null {
  if (roomHash === null) return null;
  const stamp = (f: string) => {
    const m = /^(\d{8})-(\d{6})_/.exec(f);
    return m === null ? null : Number(`${m[1]}${m[2]}`);
  };
  const mine = stamp(file);
  if (mine === null) return null;
  for (const f of store.listFiles()) {
    const t = stamp(f);
    if (f === file || t === null || Math.abs(t - mine) > 100) continue;
    const rec = store.readKifu(f);
    const m = rec.start?.meta;
    if (m && m.roomHash === roomHash && m.side !== side) return buildReplay(m, rec.events);
  }
  return null;
}

/**
 * @param file 一定要是 `store.listFiles()` 裡的檔名（呼叫端別讓畫面指定任意路徑）
 * @param urlOf blob 的 sha → 給播放器的網址；沒有這個 blob 回 null
 */
export function buildViewerData(
  store: KifuFileStore,
  file: string,
  urlOf: (sha: string) => string | null,
): KifuViewerData {
  if (!store.listFiles().includes(file)) throw new Error(`沒有這份牌譜：${file}`);
  const rec = store.readKifu(file);
  if (rec.start === null) throw new Error("這份牌譜沒有開場資料（托盤在戰鬥中途重開過）");
  const warnings: string[] = [];
  const meta = rec.start.meta;
  if (meta.partial) warnings.push(`第 ${meta.attachTurn ?? "?"} 回合才開始錄，前面沒有`);
  if (rec.gaps.length > 0) warnings.push(`中間缺了 ${rec.gaps.length} 批事件`);
  let replay = buildReplay(meta, rec.events);
  // 同一場對方座位的牌譜也在這台電腦上（自己的兩個帳號互打）：合併成雙視角
  const other = findCounterpart(store, file, meta.roomHash, meta.side);
  if (other !== null) {
    const m = mergePerspectives(replay, other);
    if (m.ok) {
      replay = m.replay;
      warnings.push("已合併對方視角：對手的牌全部看得到");
    } else {
      warnings.push(`有對方視角的牌譜，但合併不起來（${m.reason}）`);
    }
  }
  applyHindsight(replay);

  const textures: Record<string, KifuViewerTexture> = {};
  const fonts: Record<string, string> = {};
  const url = (sha: string | null) => (sha === null ? null : urlOf(sha));
  const putTexture = (key: string, sha: string): void => {
    const text = store.readTexture(sha);
    if (text === null) return;
    const e = JSON.parse(text) as KifuTextureEntry;
    textures[key] = {
      sources: e.sources.map(url),
      frames: e.frames,
      bitmapFont: e.bitmapFont ?? null,
    };
  };
  const borrowed = borrowTextures(store, file, rec);
  for (const [key, sha] of borrowed) putTexture(key, sha);
  if (borrowed.size > 0)
    warnings.push(`有 ${borrowed.size} 張圖當時來不及存，用附近場次存的同一張`);
  if (rec.snap === null) {
    warnings.push("這場沒有版本快照（打完前托盤關了），部分畫面只有文字與色塊");
  } else {
    for (const [key, sha] of Object.entries(rec.snap.textures)) putTexture(key, sha);
    for (const [name, sha] of Object.entries(rec.snap.fontFiles ?? {})) {
      const u = url(sha);
      if (u !== null) fonts[name.replace(/\.[^.]+$/, "")] = u;
    }
  }
  const tables: Record<string, unknown> = {};
  for (const name of VIEWER_TABLES) {
    const sha = rec.snap?.tables[name] ?? meta.tables[name] ?? null;
    const text = sha === null ? null : store.readTable(sha);
    if (text !== null) tables[name] = JSON.parse(text);
  }
  localizeSteps(replay, tables, meta.lang ?? "tcn");
  const stage = meta.stage;
  const deck = stage !== null ? (PUBLIC_DECKS[stage] ?? null) : null;
  const check = stage !== null ? countDeck(stage, replay.observed, [], 0, 0) : null;
  // 時刻換成距開場毫秒，跟 `steps[].ms` 同一個起點
  const t0 = rec.events[0]?.[0] ?? 0;
  const think = kifuThinkTimes(rec.events).map((x) => ({ ...x, at: x.at - t0 }));
  return {
    file,
    replay,
    duration: kifuDuration(rec),
    cost: kifuCost(meta),
    think: isPvpRule(meta.rule)
      ? {
          list: think,
          me: summarizeThink(think, "me"),
          opponent: summarizeThink(think, "opponent"),
        }
      : null,
    charas: {
      own: charaLabels(
        (meta.ownDeck as { chara_card_id?: unknown } | null)?.chara_card_id,
        tables,
        meta.lang,
      ),
      opponent: charaLabels(meta.opponentCharaIds, tables, meta.lang),
    },
    textures,
    tables,
    fonts,
    warnings,
    deck,
    deckOk: check?.tableOk ?? false,
  };
}
