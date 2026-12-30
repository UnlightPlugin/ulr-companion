/**
 * 牌譜錄製（Node 這一半）：哪些場寫檔、戰鬥中存圖
 *
 * 1. 不錄的場一個檔都不寫；等第 2 回合的先留著，進第 2 回合才從頭寫
 * 2. 場景收掉、貼圖被卸掉後才結束（渦），快照照樣有戰鬥中存的圖
 * 3. 同一個遊戲版本存過的圖，下一場不再向頁面要
 * 4. 名字固定、內容每場不同的（standchara_A）照網址分
 * 5. 頁面斷了不會一直重試
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { KifuEvent, KifuMeta, KifuTextureInfo } from "@ulr/cdp-adapter";
import { KifuRecorder } from "@ulr/arbiter-engine";
import { buildViewerData, KifuFileStore, normalizeKifuRecordModes, type KifuPage } from "@ulr/kifu";

function meta(over: Partial<KifuMeta> = {}): KifuMeta {
  return {
    script: 2,
    format: 1,
    side: "A",
    rule: "raid",
    stage: "002",
    turnLimit: 1,
    bgm: null,
    multi: true,
    crossplay: false,
    roomHash: null,
    dialogue: null,
    players: {},
    ownDeck: null,
    opponentCharaIds: [],
    hp: {},
    partial: false,
    attachTurn: 1,
    lang: "tcn",
    client: ["main.aaaa.js"],
    baseURL: "",
    tables: {},
    loader: [],
    ...over,
  };
}
const image = (key: string, url: string) => ({ kind: "image" as const, key, url });

/** 遊戲裡目前載著的貼圖（key → 內容） */
function fakeGame(loaded: Record<string, string>) {
  const asked: string[] = [];
  const info = (key: string): KifuTextureInfo => ({
    key,
    sources: [`data:image/webp;base64,${Buffer.from(loaded[key]!).toString("base64")}`],
    frames: { __BASE: [0, 0, 0, 1, 1, 0, 0, 1, 1, 0] },
  });
  const page: KifuPage = {
    readTable: async () => null,
    textureInfo: async (keys) => keys.filter((k) => loaded[k] !== undefined).map(info),
    hashUrls: async () => [],
    readUrl: async () => null,
    fontFiles: async () => [],
    captureTexture: async (key) => {
      asked.push(key);
      return loaded[key] === undefined ? null : info(key);
    },
  };
  return { page, asked, loaded };
}

function setup() {
  const store = new KifuFileStore(mkdtempSync(join(tmpdir(), "kifu-rec-")));
  const rec = new KifuRecorder({ store, log: () => {} });
  const start = (key: string, m: KifuMeta, page: KifuPage | null = null) =>
    rec.handle({ type: "kifu-start", key, startedAt: Date.now(), meta: m }, page);
  const events = (key: string, seq: number, list: KifuEvent[]) =>
    rec.handle({ type: "kifu-events", key, seq, events: list }, null);
  const end = (key: string, page: KifuPage | null = null, textures: string[] = []) =>
    rec.handle(
      {
        type: "kifu-end",
        key,
        endedAt: Date.now(),
        reason: "scene-shutdown",
        textures,
        frames: {},
        fonts: [],
        lastSeq: 1,
      },
      page,
    );
  const read = () => store.listFiles().map((f) => store.readKifu(f));
  return { store, rec, start, events, end, read };
}

describe("哪些場寫檔", () => {
  it("不錄的一個檔都沒有，也不變成孤兒", () => {
    const { rec, start, events, end, read } = setup();
    rec.setModes(normalizeKifuRecordModes({ raid: "none" }));
    start("a", meta());
    events("a", 0, [[1, "in", "turn_end", [2]]]);
    end("a");
    expect(read()).toHaveLength(0);
  });

  it("2 回合以上：第 1 回合結束的不寫；進第 2 回合的從頭都在", () => {
    const { rec, start, events, end, read } = setup();
    rec.setModes(normalizeKifuRecordModes({ duel: "turn2" }));
    const duel = meta({ rule: "duel" });
    start("short", duel);
    events("short", 0, [[1, "in", "result", [{}]]]);
    end("short");
    expect(read()).toHaveLength(0);

    start("long", duel);
    events("long", 0, [[1, "in", "game_start", []]]);
    expect(read()).toHaveLength(0);
    events("long", 1, [[2, "in", "turn_end", [2]]]);
    events("long", 2, [[3, "in", "result", [{}]]]);
    end("long");
    const [r] = read();
    expect(r!.start?.key).toBe("long");
    expect(r!.events.map((e) => e[2])).toEqual(["game_start", "turn_end", "result"]);
    expect(r!.gaps).toEqual([]);
    expect(r!.end).not.toBeNull();
  });
});

describe("戰鬥中存圖", () => {
  const raid = meta({
    loader: [image("bg002", "bg002.webp"), image("standchara_A", "cc001.webp")],
  });

  it("結束時貼圖都卸掉了，快照照樣有；新載入的特效也有；下一場不再要", async () => {
    const { rec, start, end, read } = setup();
    const g = fakeGame({ bg002: "BG", standchara_A: "CC001" });
    start("one", raid, g.page);
    g.loaded.sk01_effect = "FX";
    rec.handle({ type: "kifu-textures", key: "one", added: ["sk01_effect"], seen: [] }, g.page);
    await vi.waitFor(() => expect(new Set(g.asked).size).toBe(3));
    await new Promise((ok) => setTimeout(ok, 20));
    for (const k of Object.keys(g.loaded)) delete g.loaded[k];
    end("one", g.page, ["bg002"]);
    await rec.idle();
    const first = read()[0]!.snap!;
    expect(Object.keys(first.textures).sort()).toEqual(["bg002", "sk01_effect", "standchara_A"]);
    expect(first.missing).toEqual([]);

    // 第二場：同版本，換了角色 → 只要角色那張
    const g2 = fakeGame({ bg002: "BG", standchara_A: "CC099" });
    const other = { ...raid, loader: [raid.loader[0]!, image("standchara_A", "cc099.webp")] };
    start("two", other, g2.page);
    await vi.waitFor(() => expect(g2.asked).toEqual(["standchara_A"]));
    await new Promise((ok) => setTimeout(ok, 20));
    end("two", g2.page);
    await rec.idle();
    const snaps = read().map((r) => r.snap!);
    expect(new Set(snaps.map((s) => s.textures.bg002)).size).toBe(1);
    expect(new Set(snaps.map((s) => s.textures.standchara_A)).size).toBe(2);
  });

  it("頁面斷了：試幾次就停", async () => {
    const { start } = setup();
    const page = fakeGame({}).page;
    const broken = vi.fn(async () => {
      throw new Error("closed");
    });
    start("x", meta({ loader: Array.from({ length: 20 }, (_, i) => image(`k${i}`, `${i}`)) }), {
      ...page,
      captureTexture: broken,
    });
    await new Promise((ok) => setTimeout(ok, 50));
    expect(broken).toHaveBeenCalledTimes(5);
  });

  it("以前缺圖的牌譜：播放時借附近場次的，角色不同的不借", async () => {
    const { rec, store, start, end } = setup();
    const { captureTexture: _drop, ...old } = fakeGame({ bg002: "BG", standchara_A: "CC001" }).page;
    start("full", raid, old);
    end("full", old);
    await rec.idle();
    const gone = { ...old, textureInfo: async () => [] };
    start(
      "lost",
      { ...raid, loader: [raid.loader[0]!, image("standchara_A", "cc099.webp")] },
      gone,
    );
    end("lost", gone);
    await rec.idle();
    const file = store.listFiles().find((f) => f.includes("_lost"))!;
    const data = buildViewerData(store, file, (sha) => sha);
    expect(Object.keys(data.textures)).toEqual(["bg002"]);
    expect(data.warnings.join()).toContain("有 1 張圖當時來不及存");
  });
});
