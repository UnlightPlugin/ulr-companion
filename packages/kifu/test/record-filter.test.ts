/** 哪些場要錄（玩家 2026-12-30） */
import { describe, expect, it } from "vitest";
import type { KifuMeta } from "@ulr/cdp-adapter";
import { decideKifuRecord, normalizeKifuRecordModes, reachedTurn2 } from "@ulr/kifu";

const meta = (over: Partial<KifuMeta>): KifuMeta =>
  ({ rule: "duel", opponentCharaIds: [], attachTurn: 1, ...over }) as KifuMeta;
const modes = normalizeKifuRecordModes;

describe("要不要錄", () => {
  it("舊設定檔沒有、或認不得 → 全錄", () => {
    expect(modes(undefined)).toEqual({ quest: "all", duel: "all", raid: "all" });
    expect(modes({ quest: "turn2", duel: "boss", raid: 1 })).toEqual(modes(null));
    expect(modes({ quest: "boss", duel: "turn2", raid: "none" })).toEqual({
      quest: "boss",
      duel: "turn2",
      raid: "none",
    });
  });

  it("任務只錄 BOSS：卡號 20000 以上", () => {
    const m = modes({ quest: "boss" });
    const quest = (ids: unknown[]) => meta({ rule: "quest", opponentCharaIds: ids });
    expect(decideKifuRecord(quest([20001, null, null]), m)).toBe("record");
    expect(decideKifuRecord(quest([1064, 1065, 1066]), m)).toBe("skip");
    expect(decideKifuRecord(quest([20001]), modes({ quest: "none" }))).toBe("skip");
  });

  it("2 回合以上：先等；中途接上已經過第 1 回合的直接錄", () => {
    const m = modes({ duel: "turn2", raid: "none" });
    expect(decideKifuRecord(meta({}), m)).toBe("wait");
    expect(decideKifuRecord(meta({ attachTurn: 3 }), m)).toBe("record");
    expect(decideKifuRecord(meta({ rule: "raid" }), m)).toBe("skip");
  });

  it("亞城與活動一律錄", () => {
    const m = modes({ quest: "none", duel: "none", raid: "none" });
    expect(decideKifuRecord(meta({ rule: "ranked" }), m)).toBe("record");
    expect(decideKifuRecord(meta({ rule: "event" }), m)).toBe("record");
  });

  it("turn_end 帶的是接下來的回合", () => {
    expect(reachedTurn2([[1, "in", "turn_end", [2]]])).toBe(true);
    expect(reachedTurn2([[1, "in", "drawPhase", [[], 6]]])).toBe(false);
  });
});
