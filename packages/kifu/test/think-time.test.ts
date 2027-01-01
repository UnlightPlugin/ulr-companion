/**
 * 按 OK 花多久、燒線
 *
 * 1. 先手／後手分對邊（我攻時後手是對手，我守時後手是我）
 * 2. 移動階段對手比我早按：是估計、不當成確切的，也不算燒線
 * 3. 倒數暫停的時間不算在任何人頭上
 */
import { describe, expect, it } from "vitest";
import type { KifuEvent } from "@ulr/cdp-adapter";
import { kifuThinkTimes, summarizeThink } from "@ulr/kifu";

const ev = (...list: [number, string, unknown[]?][]): KifuEvent[] =>
  list.map(([s, name, args]) => [
    s * 1000,
    name.startsWith(">") ? "out" : "in",
    name.replace(">", ""),
    args ?? [],
  ]);
const brief = (events: KifuEvent[]) =>
  kifuThinkTimes(events).map((x) => [x.phase, x.who, x.ms / 1000, x.exact, x.timeout]);

describe("按 OK 花多久", () => {
  it("移動：我先按，停倒數的時刻就是對手的", () => {
    expect(brief(ev([10, "endDrawPhase"], [15, ">player_ready"], [22, "timer_stop"]))).toEqual([
      ["move", "me", 5, true, false],
      ["move", "opponent", 12, true, false],
    ]);
  });

  it("移動：對手先按，取他最後一次動牌（下限），不當成確切的", () => {
    const e = ev(
      [10, "endDrawPhase"],
      [12, "card_submit_opponent", [1, true]],
      [14, "card_rotate_opponent", [1, true]],
      [20, ">player_ready"],
      [20.1, "timer_stop"],
    );
    const list = kifuThinkTimes(e);
    expect(list[1]).toMatchObject({ who: "opponent", ms: 4000, exact: false, timeout: false });
    // 播放器畫「還在想」到他最後一次動牌為止；我到按下為止
    expect(list.map((x) => [x.who, x.from, x.until])).toEqual([
      ["me", 10000, 20000],
      ["opponent", 10000, 14000],
    ]);
    expect(summarizeThink(list, "opponent")).toMatchObject({
      move: { n: 1, ms: 4000, guessed: 1 },
      attack: { n: 0, ms: null, guessed: 0 },
      maxMs: null,
      timeouts: 0,
    });
  });

  it("移動：對手先按又整個階段沒動牌，不知道是幾秒（0），不算進平均", () => {
    const e = ev(
      [10, "endDrawPhase"],
      [20, ">player_ready"],
      [20.1, "timer_stop"],
      [30, "endDrawPhase"],
      [33, ">player_ready"],
      [36, "timer_stop"],
    );
    const list = kifuThinkTimes(e);
    expect(list[1]).toMatchObject({ who: "opponent", ms: 0, exact: false });
    expect(summarizeThink(list, "opponent").move).toEqual({ n: 1, ms: 6000, guessed: 0 });
  });

  it("移動階段誰先按；攻防不算、我方燒線時看不出來", () => {
    const firsts = (events: KifuEvent[]) => kifuThinkTimes(events).map((x) => x.first);
    const me = ev([0, "endDrawPhase"], [5, ">player_ready"], [9, "timer_stop"]);
    const him = ev([20, "endDrawPhase"], [28, ">player_ready"], [28.05, "timer_stop"]);
    expect(firsts(me)).toEqual([true, false]);
    expect(firsts(him)).toEqual([false, true]);
    expect(firsts(ev([0, "endDrawPhase"], [31, "timer_stop"]))).toEqual([null, null]);
    expect(firsts(ev([0, "phase_start", ["DefensePhaseA"]], [3, "timer_stop"]))).toEqual([null]);
    const both = kifuThinkTimes([...me, ...him]);
    expect([summarizeThink(both, "me").first, summarizeThink(both, "opponent").first]).toEqual([
      1, 1,
    ]);
  });

  it("攻防照先手後手分邊", () => {
    const round = (phase: string) =>
      ev(
        [0, "phase_start", [phase]],
        [3, ">player_ready"],
        [3, "timer_stop"],
        [5, "phase_defense_start"],
        [9, ">player_ready"],
        [9, "timer_stop"],
      );
    expect(brief(round("AttackPhaseA")).map((x) => x.slice(0, 3))).toEqual([
      ["attack", "me", 3],
      ["defense", "opponent", 4],
    ]);
    expect(brief(round("DefensePhaseA")).map((x) => x.slice(0, 3))).toEqual([
      ["attack", "opponent", 3],
      ["defense", "me", 4],
    ]);
  });

  it("燒線：我方沒送 OK；對手燒到底（實測 31 秒）", () => {
    const e = ev(
      [0, "phase_start", ["AttackPhaseA"]],
      [31, "timer_stop"],
      [33, "phase_defense_start"],
      [64, "timer_stop"],
    );
    expect(brief(e)).toEqual([
      ["attack", "me", 31, true, true],
      ["defense", "opponent", 31, true, true],
    ]);
    const list = kifuThinkTimes(e);
    expect([
      summarizeThink(list, "me").timeouts,
      summarizeThink(list, "opponent").timeouts,
    ]).toEqual([1, 1]);
  });

  it("移動時我早按了、對手燒到底：只算他的；兩邊都沒按時不怪對手", () => {
    const his = ev([0, "endDrawPhase"], [4, ">player_ready"], [31, "timer_stop"]);
    expect(brief(his).map((x) => x[4])).toEqual([false, true]);
    expect(brief(ev([0, "endDrawPhase"], [31, "timer_stop"])).map((x) => x[4])).toEqual([
      true,
      false,
    ]);
  });

  it("倒數暫停的時間不算", () => {
    const e = ev(
      [0, "phase_start", ["DefensePhaseA"]],
      [8, "timerPause"],
      [28, "timerResume"],
      [34, "timer_stop"],
    );
    expect(brief(e)).toEqual([["attack", "opponent", 14, true, false]]);
  });
});
