/**
 * 把這台電腦存過的美術整理成一包，交給 UL.GG（格式見 docs/ulgg-kifu-upload.md「美術包」）
 * ====================================================================================
 *
 *     index.json              遊戲版本（新→舊）→ 圖的名字 → 貼圖檔
 *     tables/<雜湊>.json       資料表
 *     textures/<雜湊>.json     每張圖的切法
 *     blobs/<雜湊>             圖本體（沒有副檔名）
 *
 * 每次都給**完整**的一包：檔名就是內容雜湊，UL.GG 那邊已經有的會自己跳過。
 *
 * ⚠ 卡面、頭像這種巨型圖集一場只存了用到的那幾格，每一場都是一張不同的貼圖。索引一個名字只能
 * 指一張，所以要把各場的格子併成一張 —— 只挑最新一場的話，整包就只剩六張卡面。
 *
 * ⚠ **卡面替換（模組）的卡會混進來**：替換是把圖集的那一格指到玩家的圖，快照存到的就是玩家的圖，
 * 事後看不出來。現在還裝著的由呼叫端給 `skipCards` 排除；以前裝過的靠「同一格出現兩種圖」認，
 * 取出現最多次的，並列在報告的 `variants` 讓人看一眼。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, isGeneratedTextureKey, type KifuTextureEntry } from "./format.js";
import { kifuGameVersion, kifuTextureId, loaderUrls } from "./live-capture.js";
import { sha256Hex, type KifuFileStore } from "./store.js";
import { kifuGameFile } from "./upload.js";

const CARD_ATLAS = "CharaCardImages";

export interface KifuArtPackOptions {
  /** 只收這幾場用到的（預設全部） */
  files?: readonly string[];
  /** 不收的卡面（`cc034_r01`）：玩家用模組換掉的 */
  skipCards?: ReadonlySet<string>;
  /** 同一張卡面存到不只一種圖就不收：沒有人先看過的（自動送審）分不出哪張是模組 */
  dropVariants?: boolean;
}

export interface KifuArtPackReport {
  /** 讀了幾場（有版本快照的） */
  matches: number;
  /** 遊戲版本，新到舊 */
  games: string[];
  textures: number;
  tables: number;
  /** 收進去的資料表 */
  tableShas: string[];
  blobs: number;
  bytes: number;
  stands: { have: string[]; missing: string[] };
  cards: { have: string[]; missing: string[] };
  stages: string[];
  /** 同一張卡面存到不只一種圖（可能是模組、也可能只是編碼不同），用的是 `picked` */
  variants: { card: string; picked: string; others: string[] }[];
  /** 存放區裡壞掉、沒收進去的貼圖 */
  broken: string[];
}

/** 播放亞城用不到的：技能特效（播放器不畫）、官方 Text 的畫布、怪物。 */
const skipKey = (key: string): boolean =>
  key.endsWith("_effect") || isGeneratedTextureKey(key) || /^mc\d/.test(key);

function isImage(b: Buffer): boolean {
  return (
    b.subarray(0, 4).toString("latin1") === "RIFF" ||
    b.subarray(0, 4).toString("latin1") === "\x89PNG" ||
    b.subarray(0, 2).toString("latin1") === "\xff\xd8" ||
    b.subarray(4, 8).toString("latin1") === "ftyp"
  );
}

const validFrame = (f: readonly number[], sources: number): boolean =>
  f.length === 10 &&
  f.every((n) => Number.isInteger(n) && Math.abs(n) <= 32768) &&
  f[0]! >= 0 &&
  f[0]! < sources;

/** 一個遊戲版本裡，一個名字存過的貼圖：sha → 幾場用過。照場次新到舊加進來。 */
type Seen = Map<string, number>;

export function writeKifuArtPack(
  store: KifuFileStore,
  outDir: string,
  opts: KifuArtPackOptions = {},
): KifuArtPackReport {
  for (const d of ["tables", "textures", "blobs"]) mkdirSync(join(outDir, d), { recursive: true });

  const games = new Map<string, Map<string, Seen>>();
  const fonts = new Map<string, Map<string, string>>();
  const versions = new Map<string, string>();
  const tableShas = new Set<string>();
  let cardTable: string | null = null;
  let matches = 0;

  const see = (game: string, id: string, sha: string, times: number): void => {
    if (skipKey(id.split("|")[0]!)) return;
    const ids = games.get(game)!;
    const seen = ids.get(id) ?? new Map<string, number>();
    ids.set(id, seen.set(sha, (seen.get(sha) ?? 0) + times));
  };
  const seeFont = (game: string, name: string, sha: string): void => {
    const m = fonts.get(game)!;
    if (!m.has(name)) m.set(name, sha);
  };

  // ── 1. 每一場的快照（新到舊） ──
  for (const file of opts.files ?? store.listFiles()) {
    const near = store.readSnap(file);
    const game = near === null ? null : kifuGameFile(near.meta);
    if (near === null || game === null) continue;
    matches++;
    if (!games.has(game)) {
      games.set(game, new Map());
      fonts.set(game, new Map());
    }
    const version = kifuGameVersion(near.meta);
    if (version !== null) versions.set(version, game);
    const loader = loaderUrls(near.meta);
    for (const [key, sha] of Object.entries(near.snap.textures))
      see(game, kifuTextureId(key, loader), sha, 1);
    for (const [name, sha] of Object.entries(near.snap.fontFiles ?? {})) seeFont(game, name, sha);
    for (const sha of Object.values(near.snap.tables)) tableShas.add(sha);
    cardTable ??= near.snap.tables.CharaCards ?? null;
  }
  // 戰鬥中存過、但那一場沒留下牌譜的（只在收全部時）
  if (opts.files === undefined) {
    for (const [version, game] of versions) {
      for (const [id, sha] of Object.entries(store.readKnown(version))) {
        if (id.startsWith("font:")) seeFont(game, id.slice(5), sha);
        else see(game, id, sha, 0);
      }
    }
  }

  // ── 2. 圖本體：驗過雜湊與格式才收 ──
  const blobs = new Map<string, boolean>();
  let bytes = 0;
  const putBlob = (sha: string, image: boolean): boolean => {
    const hit = blobs.get(sha);
    if (hit !== undefined) return hit;
    let ok = false;
    const path = store.blobPath(sha);
    if (path !== null) {
      const b = readFileSync(path);
      ok = sha256Hex(b) === sha && (!image || isImage(b));
      if (ok) {
        writeFileSync(join(outDir, "blobs", sha), b);
        bytes += b.length;
      }
    }
    blobs.set(sha, ok);
    return ok;
  };

  // ── 3. 每個名字併成一張貼圖 ──
  const broken = new Set<string>();
  const written = new Set<string>();
  const cards = new Map<string, { picked: string; all: Set<string> }>();
  const keys = new Set<string>();

  const readEntry = (sha: string): KifuTextureEntry | null => {
    const text = store.readTexture(sha);
    if (text === null || sha256Hex(text) !== sha) return null;
    return JSON.parse(text) as KifuTextureEntry;
  };

  const merge = (key: string, seen: Seen): string | null => {
    const entries: { sha: string; times: number; e: KifuTextureEntry }[] = [];
    for (const [sha, times] of seen) {
      const e = readEntry(sha);
      if (e === null) broken.add(sha);
      else entries.push({ sha, times, e });
    }
    interface Pick {
      from: string;
      e: KifuTextureEntry;
      frame: number[];
      source: string;
    }
    const picks = new Map<string, Pick>();
    const names = new Set(entries.flatMap(({ e }) => Object.keys(e.frames)));
    for (const name of names) {
      if (key === CARD_ATLAS && (/^mc\d/.test(name) || opts.skipCards?.has(name))) continue;
      const times = new Map<string, number>();
      const first = new Map<string, Pick>();
      for (const { sha, times: n, e } of entries) {
        const frame = e.frames[name];
        if (frame === undefined || !validFrame(frame, e.sources.length)) continue;
        const source = e.sources[frame[0]!];
        if (source === null || source === undefined) continue;
        times.set(source, (times.get(source) ?? 0) + n);
        if (!first.has(source)) first.set(source, { from: sha, e, frame, source });
      }
      if (key === CARD_ATLAS && opts.dropVariants === true && times.size > 1 && name !== "__BASE")
        continue;
      // 出現最多次的；一樣多取新的（Map 照加入順序，新的在前）
      const best = [...times].sort((a, b) => b[1] - a[1]).find(([s]) => putBlob(s, true));
      if (best === undefined) continue;
      picks.set(name, first.get(best[0])!);
      if (key !== CARD_ATLAS || name === "__BASE") continue;
      const card = cards.get(name) ?? { picked: best[0], all: new Set<string>() };
      for (const s of times.keys()) card.all.add(s);
      cards.set(name, card);
    }
    if (picks.size === 0) return null;

    // 全部出自同一張而且沒少格 → 原樣用，雜湊不變
    const only = picks.values().next().value!;
    if (
      [...picks.values()].every((p) => p.from === only.from) &&
      Object.keys(only.e.frames).length === picks.size
    ) {
      // 沒有格子用到、但列在來源裡的圖也要一起帶
      if (only.e.sources.every((s) => s === null || putBlob(s, true))) {
        return putTexture(store.readTexture(only.from)!);
      }
    }
    const sources: string[] = [];
    const frames: Record<string, number[]> = {};
    for (const [name, p] of [...picks].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let i = sources.indexOf(p.source);
      if (i < 0) i = sources.push(p.source) - 1;
      frames[name] = [i, ...p.frame.slice(1)];
    }
    const font = entries.find(({ e }) => e.bitmapFont !== undefined)?.e.bitmapFont;
    const entry: KifuTextureEntry = {
      sources,
      paths: sources.map(() => "canvas"),
      frames,
      ...(font !== undefined ? { bitmapFont: font } : {}),
    };
    return putTexture(canonicalJson(entry));
  };
  const putTexture = (json: string): string => {
    const sha = sha256Hex(json);
    if (!written.has(sha)) {
      written.add(sha);
      writeFileSync(join(outDir, "textures", `${sha}.json`), json);
      bytes += Buffer.byteLength(json);
    }
    return sha;
  };

  const index: { order: string[]; games: Record<string, Record<string, string>> } = {
    order: [...games.keys()],
    games: {},
  };
  for (const [game, ids] of games) {
    const out: Record<string, string> = {};
    for (const [id, seen] of [...ids].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const key = id.split("|")[0]!;
      const sha = merge(key, seen);
      if (sha === null) continue;
      out[id] = sha;
      keys.add(key);
    }
    for (const [name, sha] of fonts.get(game)!) if (putBlob(sha, false)) out[`font:${name}`] = sha;
    index.games[game] = out;
  }

  // ── 4. 資料表與索引 ──
  const tables: string[] = [];
  for (const sha of tableShas) {
    const text = store.readTable(sha);
    if (text === null || sha256Hex(text) !== sha) {
      broken.add(sha);
      continue;
    }
    writeFileSync(join(outDir, "tables", `${sha}.json`), text);
    tables.push(sha);
    bytes += Buffer.byteLength(text);
  }
  writeFileSync(join(outDir, "index.json"), JSON.stringify(index));

  // ── 5. 缺哪些：照最新版本的角色卡表算 ──
  const cardText = cardTable === null ? null : store.readTable(cardTable);
  const rows = (
    cardText === null ? [] : (JSON.parse(cardText) as Record<string, unknown>[])
  ).filter((c) => c.kind === 0 && typeof c.chara === "string" && typeof c.filename === "string");
  const split = (all: Iterable<unknown>, has: (v: string) => boolean) => {
    const list = [...new Set(all as Iterable<string>)].sort();
    return { have: list.filter(has), missing: list.filter((v) => !has(v)) };
  };
  return {
    matches,
    games: index.order,
    textures: written.size,
    tables: tables.length,
    tableShas: tables,
    blobs: [...blobs.values()].filter(Boolean).length,
    bytes,
    stands: split(
      rows.map((c) => c.chara),
      (c) => keys.has(`${c}_s`),
    ),
    cards: split(
      rows.map((c) => c.filename),
      (c) => cards.has(c),
    ),
    stages: [...keys].filter((k) => /^bg\d{3,5}$/.test(k)).sort(),
    variants: [...cards]
      .filter(([, v]) => v.all.size > 1)
      .map(([card, v]) => ({
        card,
        picked: v.picked,
        others: [...v.all].filter((s) => s !== v.picked),
      }))
      .sort((a, b) => (a.card < b.card ? -1 : 1)),
    broken: [...broken].sort(),
  };
}
