/**
 * 牌譜 → UL.GG 的上傳內容
 *
 * 1. 哪些場能傳（UL.GG 首版只收完整的亞城）
 * 2. 只送該送的欄位；同一場不管之後檔案又被寫了什麼，轉出來都一樣（內容不同會被當成衝突）
 */
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { KifuMeta } from "@ulr/cdp-adapter";
import { kifuUploadIssue, parseKifuText, prepareKifuUpload } from "@ulr/kifu";

const player = (name: string) => ({
  name,
  level: 100,
  bp: 1500,
  win: 10,
  lose: 8,
  draw: 1,
  avatar: [],
});

function meta(over: Partial<KifuMeta> = {}): KifuMeta {
  return {
    script: 2,
    format: 1,
    side: "A",
    rule: "ranked",
    stage: "007",
    turnLimit: 18,
    bgm: null,
    multi: false,
    crossplay: false,
    roomHash: "0123456789abcdef",
    dialogue: null,
    players: { A: player("我"), B: player("對手") },
    ownDeck: null,
    opponentCharaIds: [],
    hp: {},
    partial: false,
    attachTurn: 1,
    lang: "tcn",
    client: ["vendor.js", "main.aaaa.js"],
    baseURL: "https://assets.example/",
    tables: { CharaCards: "a".repeat(64) },
    loader: [{ kind: "image", key: "standchara_A", url: "chara/cc001.webp" }],
    ...over,
  };
}

const start = (over: Partial<KifuMeta> = {}) => ({
  t: "start",
  format: 1,
  key: "k",
  startedAt: 1,
  meta: meta(over),
});
const ev0 = { t: "ev", seq: 0, ev: [[1, "in", "game_start", []]] };
const ev1 = { t: "ev", seq: 1, ev: [[2, "in", "turn_end", [2]]] };
const ev2 = { t: "ev", seq: 2, ev: [[3, "in", "result", [{ result: "win" }]]] };
const end = {
  t: "end",
  endedAt: 4,
  reason: "socket-closed",
  textures: ["bg007", "cc001_effect"],
  frames: {},
  fonts: [],
  lastSeq: 2,
};
const snap = {
  t: "snap",
  at: 5,
  tables: { CharaCards: "b".repeat(64) },
  textures: { StateIcons: "c".repeat(64) },
  fonts: [],
  fontFiles: {},
  missing: [],
};
const file = (...lines: object[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join("");
const issue = (...lines: object[]) => kifuUploadIssue(parseKifuText(file(...lines)));
const good = [start(), ev0, ev1, ev2, end, snap];

function upload(text: string): Record<string, unknown>[] {
  const r = prepareKifuUpload(text);
  if (!r.ok) throw new Error(r.issue);
  return gunzipSync(r.body)
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("哪些場能傳", () => {
  it("從頭錄到分出勝負、打過第 1 回合的亞城", () => {
    expect(issue(...good)).toBeNull();
  });

  it("第 1 回合就結束的也送（收不收由 UL.GG 決定）", () => {
    expect(issue(start(), ev0, { ...ev1, ev: [[2, "in", "turn_end", [1]]] }, ev2, end)).toBeNull();
  });

  it.each([
    ["迪城", "rule", [start({ rule: "duel" }), ev0, ev1, ev2, end]],
    ["中途才接上", "partial", [start({ partial: true }), ev0, ev1, ev2, end]],
    ["沒有場次鑰匙", "room_hash", [start({ roomHash: null }), ev0, ev1, ev2, end]],
    ["少了對手的戰績", "players", [start({ players: { A: player("我") } }), ev0, ev1, ev2, end]],
    ["中間缺一批", "gap", [start(), ev0, ev2, end]],
    ["尾巴缺一批", "gap", [start(), ev0, ev1, end]],
    ["還沒收尾", "gap", [start(), ev0, ev1, ev2]],
    ["沒打完", "no_result", [start(), ev0, ev1, { ...end, lastSeq: 1 }]],
    ["開場那行沒收到", "no_start", [{ t: "orphan", key: "k", at: 1 }, ev0, ev1, ev2, end]],
  ])("%s不行", (_name, why, lines) => {
    expect(issue(...lines)).toBe(why);
  });
});

describe("上傳內容", () => {
  it("start → ev → end → art，拿掉本機才用得到的欄位", () => {
    const lines = upload(file(...good));
    expect(lines.map((l) => l.t)).toEqual(["start", "ev", "ev", "ev", "end", "art"]);
    const m = lines[0]!.meta as object;
    expect(m).not.toHaveProperty("loader");
    expect(m).not.toHaveProperty("baseURL");
    expect(m).not.toHaveProperty("client");
    expect(lines[4]).toEqual({ t: "end", endedAt: 4, reason: "socket-closed", lastSeq: 2 });
    expect(lines[5]).toEqual({
      t: "art",
      game: "main.aaaa.js",
      tables: snap.tables,
      textures: ["StateIcons", "bg007", "standchara_A|chara/cc001.webp"],
    });
  });

  it("兩個托盤寫重複、批次亂序，轉出來都跟原本一樣", () => {
    const once = upload(file(...good));
    const later = { ...snap, tables: { CharaCards: "d".repeat(64) } };
    const twice = file(start(), start(), ev0, ev0, ev2, ev1, ev1, end, end, snap, later);
    expect(upload(twice)).toEqual(once);
  });

  it("有寫壞的行就不送", () => {
    expect(prepareKifuUpload(`${file(...good)}{"t":"sn`)).toEqual({
      ok: false,
      issue: "broken_line",
    });
  });

  it("超過大小上限就不送", () => {
    const big = { t: "ev", seq: 1, ev: [[2, "in", "turn_end", [2, "x".repeat(1024 * 1024)]]] };
    expect(prepareKifuUpload(file(start(), ev0, big, ev2, end, snap))).toEqual({
      ok: false,
      issue: "too_large",
    });
  });
});
