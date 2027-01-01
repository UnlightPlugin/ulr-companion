import { describe, expect, it } from "vitest";
import type { KifuEvent, KifuMeta } from "@ulr/cdp-adapter";
import type { KifuRecord } from "@ulr/kifu";
import { opponentHistory, summarize } from "../src/kifu-summary.js";

function record(side: "A" | "B", events: [string, unknown[]][]): KifuRecord {
  const meta = { side, rule: "ranked", stage: "003", players: {} } as unknown as KifuMeta;
  return {
    key: "k",
    start: { t: "start", format: 1, key: "k", startedAt: 0, meta },
    events: events.map(([name, args], i) => [i, "in", name, args] as unknown as KifuEvent),
    end: null,
    snap: null,
    gaps: [],
    lastSeq: -1,
  };
}

const roll = (atkArr: number[], defArr: number[]) => ({
  atkArr,
  defArr,
  atkSuc: atkArr.filter((x) => x === 1).length,
  defSuc: defArr.filter((x) => x === 1).length,
});

it("清單上的用時：從開場到分出勝負", () => {
  const rec = record("A", [
    ["card_submit_player", [0, true]],
    ["result", [{ result: "win" }]],
    ["turn_end", [2]],
  ]);
  expect(summarize("f", rec, 0).duration).toEqual({ ms: 1, complete: true });
});

it("對手紀錄：亞城的平均思考時間照次數加權；迪城的不算進去", () => {
  const base = summarize("f", record("A", []), 0);
  const phase = (n: number, ms: number | null) => ({ n, ms, guessed: 0 });
  const game = (rule: string, move: [number, number | null], timeouts: number, at: number) => ({
    ...base,
    rule,
    startedAt: at,
    opponent: "阿明",
    result: "win",
    opponentThink: {
      move: phase(...move),
      attack: phase(0, null),
      defense: phase(1, 2000),
      maxMs: null,
      timeouts,
      first: 0,
    },
  });
  const h = opponentHistory([
    game("ranked", [1, 10_000], 1, 1),
    game("ranked", [3, 2_000], 0, 2),
    game("duel", [9, 30_000], 5, 3),
  ]);
  expect(h).toEqual({
    阿明: {
      win: 3,
      lose: 0,
      draw: 0,
      lastCharas: [],
      think: { move: 4000, attack: null, defense: 2000, timeouts: 1 },
    },
  });
  expect(opponentHistory([game("duel", [9, 1], 0, 1)])["阿明"]!.think).toBeUndefined();
});

describe("summarize 的骰子", () => {
  it("攻防骰照 atkvalue 的座位分給我方／對手（實機格式：骰面 1～5、1＝正面）", () => {
    const rec = record("A", [
      ["atkvalue", [30, "A"]],
      ["diceroll", [roll([1, 2, 3, 1], [5, 1])]],
      ["damage_opponent", [1, 9, 10, true]],
      ["atkvalue", [16, "B"]],
      ["diceroll", [roll([1, 1, 1], [2, 2, 1, 4])]],
    ]);
    const { dice } = summarize("f", rec, 0);
    expect([dice.myAtkN, dice.myAtkSuc, dice.opDefN, dice.opDefSuc]).toEqual([4, 2, 2, 1]);
    expect([dice.opAtkN, dice.opAtkSuc, dice.myDefN, dice.myDefSuc]).toEqual([3, 3, 4, 1]);
    expect([dice.atkN, dice.atkSuc, dice.defN, dice.defSuc]).toEqual([7, 5, 6, 2]);
    expect([dice.dmgOk, dice.dmgN]).toEqual([1, 1]);
  });

  it("技能直接加的正面（梅倫 +5，只算在 atkSuc 裡）不算進骰率；傷害比對照用 atkSuc", () => {
    // 實機 2026-12-19：擲 16 顆、陣列裡 7 個 1、atkSuc 12
    const atkArr = [1, 1, 1, 1, 1, 1, 1, 2, 3, 4, 5, 2, 3, 4, 5, 2];
    const rec = record("A", [
      ["atkvalue", [16, "B"]],
      ["diceroll", [{ atkArr, defArr: [1, 2, 3], atkSuc: 12, defSuc: 1 }]],
      ["damage_player", [11, 0, 10, true]],
    ]);
    const { dice } = summarize("f", rec, 0);
    expect([dice.opAtkN, dice.opAtkSuc]).toEqual([16, 7]);
    expect([dice.n, dice.suc]).toEqual([19, 8]);
    expect([dice.dmgOk, dice.dmgN]).toEqual([1, 1]);
  });

  it("沒出牌、沒擲骰、沒過回合的場次標成 empty（掛機開了就投降）", () => {
    const idle = record("B", [
      ["get_chara_player", []],
      ["result", [{ result: "lose" }]],
    ]);
    expect(summarize("f", idle, 0).empty).toBe(true);
    const played = record("B", [["card_submit_player", [0, true]]]);
    expect(summarize("f", played, 0).empty).toBe(false);
  });

  it("我坐 B 時反過來；沒有 atkvalue 的那一擲只進合計；帶金骰的那一邊不算", () => {
    const rec = record("B", [
      ["atkvalue", [30, "A"]],
      ["diceroll", [roll([1, 2], [1, 7])]],
      ["diceroll", [roll([1], [1])]],
    ]);
    const { dice } = summarize("f", rec, 0);
    expect([dice.opAtkN, dice.opAtkSuc]).toEqual([2, 1]);
    expect([dice.myDefN, dice.gold]).toEqual([0, 1]);
    expect([dice.myAtkN, dice.opDefN]).toEqual([0, 0]);
    expect([dice.atkN, dice.defN]).toEqual([3, 1]);
  });
});
