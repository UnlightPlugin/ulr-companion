/**
 * 交給 UL.GG 的美術包
 *
 * 1. 卡面一場只存用到的幾格：各場的要併起來，不能只剩最新那一場的
 * 2. 玩家用模組換掉的卡面不能交出去
 * 3. 檔名就是內容雜湊（UL.GG 會驗），壞檔不收
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { KifuMeta } from "@ulr/cdp-adapter";
import {
  canonicalJson,
  KifuFileStore,
  sha256Hex,
  writeKifuArtPack,
  type KifuTextureEntry,
} from "@ulr/kifu";

const CARDS = JSON.stringify([
  { id: 1, kind: 0, chara: "cc001", filename: "cc001_01" },
  { id: 2, kind: 0, chara: "cc002", filename: "cc002_01" },
  { id: 3, kind: 0, chara: "cc003", filename: "cc003_01" },
  { id: 9, kind: 1, chara: "mc001", filename: "mc001_01" },
]);
const WHOLE = [0, 0, 0, 168, 240, 0, 0, 168, 240, 0];

function setup() {
  const store = new KifuFileStore(mkdtempSync(join(tmpdir(), "kifu-pack-")));
  const out = mkdtempSync(join(tmpdir(), "kifu-pack-out-"));
  const cardTable = sha256Hex(CARDS);
  store.putTable(cardTable, CARDS);
  let at = Date.UTC(2026, 11, 1);

  const blob = (text: string): string => {
    const b = Buffer.from(`RIFF${text}`);
    store.putBlob(sha256Hex(b), "webp", b);
    return sha256Hex(b);
  };
  /** 一張貼圖：格名 → 圖的內容 */
  const texture = (frames: Record<string, string>): string => {
    const names = Object.keys(frames);
    const e: KifuTextureEntry = {
      sources: names.map((n) => blob(frames[n]!)),
      paths: names.map(() => "canvas"),
      frames: Object.fromEntries(names.map((n, i) => [n, [i, ...WHOLE.slice(1)]])),
    };
    const json = canonicalJson(e);
    store.putTexture(sha256Hex(json), json);
    return sha256Hex(json);
  };
  /** 打一場：貼圖 key → 格 */
  const match = (textures: Record<string, Record<string, string>>, game = "main.aaaa.js") => {
    at += 60_000;
    const key = `m${at}`;
    const meta = { side: "A", rule: "ranked", client: [game], tables: {}, loader: [] };
    store.begin({ type: "kifu-start", key, startedAt: at, meta: meta as unknown as KifuMeta });
    store.writeSnapshot(key, {
      t: "snap",
      at,
      tables: { CharaCards: cardTable },
      textures: Object.fromEntries(Object.entries(textures).map(([k, f]) => [k, texture(f)])),
      fonts: [],
      fontFiles: {},
      missing: [],
    });
  };
  const read = () => {
    const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8")) as {
      order: string[];
      games: Record<string, Record<string, string>>;
    };
    /** 這個名字的某一格現在是什麼圖 */
    const frame = (id: string, name: string, game = index.order[0]!): string | null => {
      const text = readFileSync(join(out, "textures", `${index.games[game]![id]}.json`), "utf8");
      const e = JSON.parse(text) as KifuTextureEntry;
      const f = e.frames[name];
      if (f === undefined) return null;
      return readFileSync(join(out, "blobs", e.sources[f[0]!]!), "utf8").slice(4);
    };
    return { index, frame };
  };
  return { store, out, match, read };
}

describe("美術包", () => {
  it("各場的卡面併成一張；怪物與特效不收；報告說缺哪些", () => {
    const { store, out, match, read } = setup();
    match({ CharaCardImages: { cc001_01: "一" }, cc001_s: { __BASE: "立繪一" } });
    match({
      CharaCardImages: { cc002_01: "二", mc001_01: "怪" },
      bg007: { __BASE: "場景" },
      mc001_s: { __BASE: "怪物立繪" },
      cc002_effect: { __BASE: "特效" },
    });
    const r = writeKifuArtPack(store, out);
    const { index, frame } = read();
    expect(Object.keys(index.games["main.aaaa.js"]!)).toEqual([
      "CharaCardImages",
      "bg007",
      "cc001_s",
    ]);
    expect(frame("CharaCardImages", "cc001_01")).toBe("一");
    expect(frame("CharaCardImages", "cc002_01")).toBe("二");
    expect(frame("CharaCardImages", "mc001_01")).toBeNull();
    expect(r.cards).toEqual({ have: ["cc001_01", "cc002_01"], missing: ["cc003_01"] });
    expect(r.stands).toEqual({ have: ["cc001"], missing: ["cc002", "cc003"] });
    expect(r.stages).toEqual(["bg007"]);
  });

  it("每個檔名都是內容的雜湊，索引指到的都在包裡", () => {
    const { store, out, match, read } = setup();
    match({ CharaCardImages: { cc001_01: "一" } });
    match({ CharaCardImages: { cc002_01: "二" }, StateIcons: { a: "圖示", b: "圖示二" } });
    writeKifuArtPack(store, out);
    for (const d of ["tables", "textures", "blobs"]) {
      const files = readdirSync(join(out, d));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) expect(sha256Hex(readFileSync(join(out, d, f)))).toBe(f.slice(0, 64));
    }
    for (const sha of Object.values(read().index.games["main.aaaa.js"]!))
      expect(readdirSync(join(out, "textures"))).toContain(`${sha}.json`);
  });

  it("裝著的卡面替換不收；以前裝過的用最常見的那張，並列出來", () => {
    const { store, out, match, read } = setup();
    match({ CharaCardImages: { cc001_01: "官方", cc002_01: "玩家自己的圖" } });
    match({ CharaCardImages: { cc001_01: "官方" } });
    match({ CharaCardImages: { cc001_01: "以前換過的圖" } });
    const r = writeKifuArtPack(store, out, { skipCards: new Set(["cc002_01"]) });
    const { frame } = read();
    expect(frame("CharaCardImages", "cc001_01")).toBe("官方");
    expect(frame("CharaCardImages", "cc002_01")).toBeNull();
    expect(r.variants.map((v) => v.card)).toEqual(["cc001_01"]);
    const blobs = readdirSync(join(out, "blobs")).map((f) =>
      readFileSync(join(out, "blobs", f), "utf8"),
    );
    expect(blobs).toEqual(["RIFF官方"]);
  });

  it("dropVariants：同一張卡存到兩種圖的整張不收，圖也不寫出去", () => {
    const { store, out, match, read } = setup();
    match({ CharaCardImages: { cc001_01: "官方", cc002_01: "二" } });
    match({ CharaCardImages: { cc001_01: "以前換過的圖" } });
    const r = writeKifuArtPack(store, out, { dropVariants: true });
    expect(read().frame("CharaCardImages", "cc001_01")).toBeNull();
    expect(read().frame("CharaCardImages", "cc002_01")).toBe("二");
    expect(readdirSync(join(out, "blobs"))).toHaveLength(1);
    expect(r.tableShas).toEqual([sha256Hex(CARDS)]);
  });

  it("遊戲版本分開、新的在前；壞掉的圖用別場存的同一張", () => {
    const { store, out, match, read } = setup();
    match({ bg007: { __BASE: "舊場景" } }, "main.old.js");
    match({ bg007: { __BASE: "新場景" } });
    match({ bg007: { __BASE: "壞掉的" } });
    const bad = sha256Hex(Buffer.from("RIFF壞掉的"));
    writeFileSync(store.blobPath(bad)!, "RIFF別的東西");
    writeKifuArtPack(store, out);
    const { index, frame } = read();
    expect(index.order).toEqual(["main.aaaa.js", "main.old.js"]);
    expect(frame("bg007", "__BASE")).toBe("新場景");
    expect(frame("bg007", "__BASE", "main.old.js")).toBe("舊場景");
  });

  it("只要一場的（交接包）", () => {
    const { store, out, match, read } = setup();
    match({ bg007: { __BASE: "七" } });
    match({ bg008: { __BASE: "八" } });
    const r = writeKifuArtPack(store, out, { files: [store.listFiles()[0]!] });
    expect(r.matches).toBe(1);
    expect(Object.keys(read().index.games["main.aaaa.js"]!)).toEqual(["bg008"]);
  });
});
