/**
 * 打完之後回頭看：對手蓋著的牌、牌堆裡剩的牌
 * ==========================================
 * 對手手牌的索引整場不變（見 replay.ts），所以某一張只要後來亮出來過（翻開、被破壞、被我搶走），
 * 從他抽到的那一刻起就知道是什麼。補上的牌標 `peek`（跟雙視角合併同一個標記）—— 當時看不到，
 * 記牌那邊要照「蓋著」算。整場都沒亮過的維持蓋著。
 *
 * 牌堆剩牌＝整疊扣掉看過的、再扣掉對手手上已經知道的。剩下的張數比牌堆多，差額就是對手手上
 * 整場沒亮過的；這時同一輪洗牌裡後來被抽出來的那些可以確定還在牌堆，其餘分不出來。
 *
 * ⚠ 只給重播用。⚠ 給 ulgg 的瀏覽器版也用這支，不能匯入會牽到 node:fs 的模組。
 */

import { countDeck } from "./counter.js";
import type { PeekSlot } from "./merge.js";
import { PUBLIC_DECKS, type PublicCard } from "./public-decks.js";
import {
  activeLabel,
  cardLabel,
  type DeckRest,
  type KifuCard,
  type Replay,
  type ReplayStep,
} from "./replay.js";

/** 直接改 `replay`（步驟的盤面、文字、`deck`）。雙視角要先合併再叫。 */
export function applyHindsight(replay: Replay): void {
  for (const s of replay.steps) fillOpponent(replay, s);
  fillDeck(replay);
}

function fillOpponent(replay: Replay, s: ReplayStep): void {
  const cards = s.state.sides[replay.opp].cards as (PeekSlot | null)[];
  cards.forEach((slot, k) => {
    if (slot === null || (slot.card !== null && slot.peek !== true)) return;
    const card = slot.card ?? replay.revealed[k] ?? null;
    if (card === null) return;
    slot.card = card;
    slot.peek = true;
    // 抽到時就可能是轉過的：沒轉過的看牌自己帶的方向，轉過的由第一次轉牌反推
    const turn = replay.turned[k];
    if (turn === undefined) slot.rotated = card.rotate === true;
    else if (s.i < turn.i) slot.rotated = !turn.to;
  });
  // 「對手出牌」後面補上是哪一張
  const moved = s.slot === undefined || s.side !== replay.opp ? null : cards[s.slot];
  if (moved?.peek === true)
    s.text += s.kind === "rotate" ? ` → ${activeLabel(moved)}` : ` ${cardLabel(moved.card)}`;
}

/** 公牌表的一張 → 伺服器那種形狀（播放器畫牌用） */
function asCard([s1, v1, s2, v2]: PublicCard, index: number): KifuCard {
  return { type: "ac", index, [`${s1}1`]: v1, [`${s2}2`]: v2 };
}

function fillDeck(replay: Replay): void {
  const { meta, steps, pov, opp } = replay;
  const table = meta.stage === null ? undefined : PUBLIC_DECKS[meta.stage];
  // 中途才錄的不知道牌堆抽掉了哪些
  if (table === undefined || meta.partial) return;
  if (countDeck(meta.stage!, replay.observed, [], 0, 0)?.tableOk !== true) return;
  replay.deck = table.cards.map(asCard);

  /** 盤面上從公牌抽來的牌（我方的、對手知道是什麼的） */
  const drawn = (s: ReplayStep): Set<number> => {
    const out = new Set<number>();
    for (const side of [pov, opp])
      for (const c of s.state.sides[side].cards)
        if (c?.src === "deck" && typeof c.card?.index === "number") out.add(c.card.index);
    return out;
  };
  /** 這一步之後、下次洗牌之前會被抽出來的 */
  let later = new Set<number>();
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i]!.state;
    const next = steps[i + 1];
    if (next !== undefined) {
      if (next.state.shuffles !== st.shuffles) later = new Set();
      const had = drawn(steps[i]!);
      for (const k of drawn(next)) if (!had.has(k)) later.add(k);
    }
    st.deckRest = restOf(replay, st, table.cards.length, later);
  }
}

function restOf(
  replay: Replay,
  st: ReplayStep["state"],
  size: number,
  later: ReadonlySet<number>,
): DeckRest | null {
  // 開場還沒放牌
  if (st.deckLeft === 0 && st.seenIndex.length === 0) return null;
  const out = new Set(st.seenIndex);
  for (const c of st.sides[replay.opp].cards)
    if (c?.card?.type === "ac" && typeof c.card.index === "number") out.add(c.card.index);
  const rest = Array.from({ length: size }, (_, k) => k).filter((k) => !out.has(k));
  const elsewhere = rest.length - st.deckLeft;
  if (elsewhere < 0) return null; // 對不上就不給，錯的比沒有糟
  if (elsewhere === 0) return { sure: rest, maybe: [], elsewhere };
  return {
    sure: rest.filter((k) => later.has(k)),
    maybe: rest.filter((k) => !later.has(k)),
    elsewhere,
  };
}
