/**
 * 記牌面板（遊戲內）
 * ==================
 * 戰鬥中在畫面上顯示**公牌還剩哪些**：這個地點整疊（@ulr/kifu 的 public-decks，每張帶 index）
 * 扣掉看過的（自己抽到的、雙方翻開的、被破壞亮出來的）。剩下的牌不是在牌堆裡、就是在對手手上
 * 蓋著。每一種旁邊的百分比＝「沒看過的牌裡隨便一張是這種」的機率（玩家 2026-11-08 要的抽牌機率；
 * 對手蓋著的牌也是從同一疊隨機抽的，所以這就是下一張抽到它的機率）。
 *
 * 2026-11-08 加的另外兩段（同一個面板）：
 * - **骰率**：攻防階段雙方數值都出來之後算傷害分布 —— 每點攻擊／防禦各擲一顆骰，一顆成功的
 *   機率 {@link CardCountPatchOptions.diceP}（Moon 的經驗值 1/3），傷害＝攻擊成功數 − 防禦成功數。
 *   顯示平均傷害、至少 1 點的機率；防守方血量知道時加上擊殺率。⚠ 這個模型還沒驗證：
 *   伺服器的 diceroll 帶每顆骰的點數與成功數，牌譜存著，托盤「戰鬥 › 戰績」有實測成功率。
 *   血量：開場 room_config 的 *_chara1_hp，之後跟 damage_*（帶剩餘血量）走；換角後不知道就不顯示擊殺率。
 * - **對手紀錄**：托盤從牌譜整理「這個名字打過幾場、幾勝幾敗、上次用哪三隻」推下來
 *   （{@link buildCardCountSetHistoryExpression}），開場時在面板底下顯示兩行；亞城再多一行
 *   他以前各階段按 OK 平均幾秒（玩家 2026-12-31）。
 *
 * 跟 @ulr/kifu 的 replay.ts／counter.ts 同一套語意（那邊有完整說明與測試），這裡是頁面裡的
 * 精簡版：只追「看過的 index」與「對手蓋著的公牌張數」。
 *
 * - 只用畫面上看得到的東西：伺服器本來就不送對手蓋著的牌（drawPhase 只給張數）。
 * - 洗牌（第二次以後的 add_actioncards）：看過的清空，只剩雙方手上看得到的牌還算在外面。
 * - **表跟實際抽到的牌對不上就不顯示**（改版換牌）：錯的記牌比沒有記牌糟。回報托盤寫一行。
 * - 中途才接上（看不到開場）就不顯示這一場 —— 前面抽過什麼不知道，算出來是錯的。
 * - 所有模式都顯示（玩家 2026-10-23），托盤可關。
 *
 * 監聽跟牌譜錄製各自掛（`onAny` 掛在每場新的 socket 實例上）：錄製關掉時記牌照樣要能用。
 *
 * ⚠⚠ **注入腳本裡的註解不能有反引號，反斜線要寫兩次。**
 */

import { embedJson } from "./embed.js";

const FLAG = "__ulrCardCount";

/** 腳本版本。**改動注入腳本裡任何一行就 +1**。 */
export const CARD_COUNT_SCRIPT_VERSION = 4;

/** 一張公牌：`[上半種類, 數字, 下半種類, 數字]`（同 @ulr/kifu 的 PublicCard）。 */
export type CardCountCard = readonly [string, number, string, number];

/** 對手紀錄（托盤從牌譜整理的）：名字 → 戰績與上次用的角色卡。 */
export interface CardCountOpponent {
  win: number;
  lose: number;
  draw: number;
  /** 上一場對手的角色卡 id（頁面自己查名字） */
  lastCharas: number[];
  /** 他以前在亞城按 OK 平均幾毫秒、燒線幾次；沒有亞城紀錄的省略 */
  think?: {
    move: number | null;
    attack: number | null;
    defense: number | null;
    timeouts: number;
  };
}

export interface CardCountPatchOptions {
  bindingName: string;
  /** 地點 → 整疊公牌（陣列索引＝伺服器給的 index） */
  decks: Readonly<Record<string, readonly CardCountCard[]>>;
  enabled: boolean;
  /** 對手名字 → 紀錄。省略＝沒有 */
  history?: Readonly<Record<string, CardCountOpponent>>;
  /** 一顆骰子成功的機率（預設 1/3） */
  diceP?: number;
}

/** 表跟實際的牌對不上（改版換牌）—— 這一場不顯示。 */
export interface CardCountReport {
  type: "card-count";
  kind: "mismatch";
  stage: string;
  /** `index: 表上 … 實際 …` */
  detail: string;
}

export function isCardCountReport(value: unknown): value is CardCountReport {
  const o = value as { type?: unknown } | null;
  return typeof value === "object" && o !== null && o.type === "card-count";
}

export interface CardCountStatus {
  installed: boolean;
  version: number | null;
  enabled: boolean;
  /** 這一場在算（看得到開場、有表、表對得上） */
  active: boolean;
  stage: string | null;
  unseen: number | null;
  reason: string | null;
  /** 面板顯示方式：五種統計／整張牌（玩家點面板切換，記在頁面的 localStorage） */
  mode: "suits" | "full";
}

export function buildCardCountPatchScript(options: CardCountPatchOptions): string {
  const config = {
    version: CARD_COUNT_SCRIPT_VERSION,
    bindingName: options.bindingName,
    decks: options.decks,
    enabled: options.enabled,
    history: options.history ?? {},
    diceP:
      typeof options.diceP === "number" && options.diceP > 0 && options.diceP < 1
        ? options.diceP
        : 1 / 3,
  };
  return `(function () {
  "use strict";
  var CFG = JSON.parse(${embedJson(config)});
  var FLAG = ${JSON.stringify(FLAG)};
  var SUITS = ["swd", "gun", "shi", "mov", "spe"];

  function report(payload) {
    try { var fn = window[CFG.bindingName]; if (typeof fn === "function") fn(JSON.stringify(payload)); } catch (e) {}
  }
  function keys() { var G = window.game; return G && G.scene && G.scene.keys ? G.scene.keys : null; }
  function status(sc) { try { return sc.sys.settings.status; } catch (e) { return -1; } }
  function half(c, h) {
    for (var i = 0; i < SUITS.length; i++) { var v = c[SUITS[i] + h]; if (typeof v === "number" && v > 0) return [SUITS[i], v]; }
    return null;
  }

  /** 一場的記牌狀態。theirs 每格 { card, deck }：card 不是 null＝那張牌面看過（翻開、收回、被搶走的我的牌） */
  function newMatch(stage, partial) {
    return { stage: stage, deck: CFG.decks[stage] || null, partial: partial, opened: false, bad: null,
      seen: {}, deckLeft: 0, mine: [], theirs: [], lastBochi: null,
      atk: null, def: null, hp: { A: null, B: null }, max: { A: null, B: null }, opp: null };
  }
  // 這些事件之後，上一次對手棄掉的牌就不會再被 card_back_opponent 收回（見 apply 的 goToBochi）
  var BOCHI_RESET = { add_actioncards: 1, drawPhase: 1, cardDraw: 1, eventCard: 1, card_back_player: 1,
    phase_start: 1, endPhase: 1, endMovePhase: 1, endDrawPhase: 1, phase_defense_start: 1, turn_end: 1 };
  function see(M, c) {
    if (!c || c.type !== "ac" || typeof c.index !== "number") return;
    M.seen[c.index] = 1;
    if (!M.deck || M.bad) return;
    var t = M.deck[c.index], a = half(c, 1), b = half(c, 2);
    if (!t || !a || !b || t[0] !== a[0] || t[1] !== a[1] || t[2] !== b[0] || t[3] !== b[1]) {
      M.bad = c.index + ": " + (t ? t.join("") : "none") + " / " + (a ? a.join("") : "-") + (b ? b.join("") : "-");
      report({ type: "card-count", kind: "mismatch", stage: M.stage, detail: M.bad });
    }
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function clear(list, i) { if (typeof i === "number" && i >= 0 && i < list.length) list[i] = null; }

  /** 伺服器一則事件 → 狀態（語意見 @ulr/kifu replay.ts） */
  function apply(M, side, name, a) {
    var opp = side === "A" ? "B" : "A";
    if (BOCHI_RESET[name]) M.lastBochi = null;
    switch (name) {
      case "add_actioncards":
        if (M.opened || M.deckLeft > 0) {
          M.seen = {};
          M.mine.forEach(function (s) { if (s && s.card) see(M, s.card); });
          M.theirs.forEach(function (s) { if (s && s.card) see(M, s.card); });
        }
        M.opened = true;
        M.deckLeft += typeof a[0] === "number" ? a[0] : 0;
        return true;
      case "drawPhase": case "cardDraw": {
        var mine = arr(a[0]), n = typeof a[1] === "number" ? a[1] : 0;
        mine.forEach(function (c) { M.mine.push({ card: c, deck: true }); see(M, c); });
        for (var k = 0; k < n; k++) M.theirs.push({ card: null, deck: true });
        M.deckLeft = Math.max(0, M.deckLeft - mine.length - n);
        return true;
      }
      case "eventCard": {
        if (a[0] && typeof a[0] === "object") M.mine.push({ card: a[0], deck: false });
        var ne = typeof a[1] === "number" ? a[1] : 0;
        for (var j = 0; j < ne; j++) M.theirs.push({ card: null, deck: false });
        return true;
      }
      case "card_back_player": arr(a[0]).forEach(function (c) { M.mine.push({ card: c, deck: false }); }); return true;
      // 收回（沃蘭德的收掠者：這個階段用過的牌全部收回）只給張數。實測 137 次（自己這邊有牌面可對）：
      // 收回的牌＝剛棄掉的那幾格、照棄牌的順序，有時後面多帶別處來的牌。所以前面幾張用棄掉的牌面補上
      case "card_back_opponent": {
        var nb = typeof a[0] === "number" ? a[0] : 0, back = M.lastBochi || [];
        for (var b2 = 0; b2 < nb; b2++) M.theirs.push({ card: b2 < back.length ? back[b2] : null, deck: false });
        M.lastBochi = null;
        return true;
      }
      case "goToBochi": {
        arr(a[0]).forEach(function (i) { clear(M.mine, i); });
        var gone = [];
        arr(a[1]).forEach(function (i) { var s = M.theirs[i]; gone.push(s && s.card ? s.card : null); clear(M.theirs, i); });
        M.lastBochi = gone;
        return true;
      }
      case "card_remove_player": arr(a[0]).forEach(function (i) { clear(M.mine, i); }); return true;
      case "card_remove_opponent": arr(a[0]).forEach(function (i) { clear(M.theirs, i); }); return true;
      case "card_break_player": arr(a[0]).forEach(function (o) { clear(M.mine, o && o.cardindex); }); return true;
      case "card_break_opponent": arr(a[0]).forEach(function (o) { if (o) { see(M, o.card); clear(M.theirs, o.cardindex); } }); return true;
      // 骰率要的：攻防值、血量
      case "attack_value": M.atk = typeof a[0] === "number" ? a[0] : null; return true;
      case "defense_value": M.def = typeof a[0] === "number" ? a[0] : null; return true;
      case "diceroll": case "turn_end": M.atk = null; M.def = null; return true;
      case "damage_player": case "damage_opponent": {
        var who = name === "damage_player" ? side : opp;
        if (who && typeof a[1] === "number") M.hp[who] = a[1];
        if (who && typeof a[2] === "number") M.max[who] = a[2];
        return true;
      }
      case "heal_player": case "heal_opponent": {
        var hw = name === "heal_player" ? side : opp;
        if (hw && M.hp[hw] !== null && typeof a[0] === "number") {
          M.hp[hw] += a[0];
          if (M.max[hw] !== null) M.hp[hw] = Math.min(M.hp[hw], M.max[hw]);
        }
        return true;
      }
      case "change_player": if (side) { M.hp[side] = null; M.max[side] = null; } return true;
      case "change_opponent": if (opp) { M.hp[opp] = null; M.max[opp] = null; } return true;
    }
    if (name === "cardOpen_" + opp) {
      arr(a[0]).forEach(function (o) { if (!o) return; var s = M.theirs[o.cardindex]; if (s) s.card = o.card; see(M, o.card); });
      return true;
    }
    // cardRob 的方向照官方 handler 與實際牌譜（2026-11-22）：自己座位＝我搶到對手的牌（帶牌面）
    if (name === "cardRob_" + side) {
      arr(a[0]).forEach(function (o) { if (!o) return; clear(M.theirs, o.cardindex); M.mine.push({ card: o.card, deck: false }); see(M, o.card); });
      return true;
    }
    // 對手座位＝我的牌被搶，牌面就是我那張
    if (name === "cardRob_" + opp) {
      arr(a[0]).forEach(function (o) {
        var k = o && o.cardindex, s = typeof k === "number" ? M.mine[k] : null;
        clear(M.mine, k);
        M.theirs.push({ card: s && s.card ? s.card : null, deck: false });
      });
      return true;
    }
    return false;
  }

  /** 整張牌的種類：正反轉過來是同一張，照 (種類, 數字) 小的那半在上 */
  function typeOf(c) {
    var k1 = SUITS.indexOf(c[0]) * 100 + c[1], k2 = SUITS.indexOf(c[2]) * 100 + c[3];
    return k1 <= k2 ? [c[0], c[1], c[2], c[3], k1 * 1000 + k2] : [c[2], c[3], c[0], c[1], k2 * 1000 + k1];
  }
  /** 這疊有哪些種類（排好）、每張屬於哪一種 */
  function deckTypes(deck) {
    var by = {}, list = [], of = [];
    deck.forEach(function (c, i) {
      var t = typeOf(c), k = t[4];
      if (!by[k]) { by[k] = { card: t, total: 0 }; list.push(by[k]); }
      by[k].total++;
      of[i] = by[k];
    });
    list.sort(function (x, y) { return x.card[4] - y.card[4]; });
    list.forEach(function (x, i) { x.at = i; });
    return { list: list, of: of };
  }
  function counts(M) {
    var out = { unseen: 0, hidden: 0, suits: {}, types: [] };
    SUITS.forEach(function (s) { out.suits[s] = { n: 0, total: 0 }; });
    if (!M.deck) return out;
    if (!M.types) M.types = deckTypes(M.deck);
    out.types = M.types.list.map(function () { return 0; });
    for (var i = 0; i < M.deck.length; i++) {
      if (M.seen[i]) continue;
      var c = M.deck[i];
      out.unseen++;
      out.types[M.types.of[i].at]++;
      SUITS.forEach(function (s) {
        var v = Math.max(c[0] === s ? c[1] : 0, c[2] === s ? c[3] : 0);
        if (v > 0) { out.suits[s].n++; out.suits[s].total += v; }
      });
    }
    M.theirs.forEach(function (s) { if (s && s.card === null && s.deck) out.hidden++; });
    return out;
  }
  function usable(M) { return !!(M && M.deck && !M.partial && !M.bad && M.opened); }

  /** 二項分布 B(n, p) 的機率表 */
  function binom(n, p) {
    var out = [Math.pow(1 - p, n)];
    for (var k = 1; k <= n; k++) out.push(out[k - 1] * (n - k + 1) / k * p / (1 - p));
    return out;
  }
  /** 傷害分布：攻擊成功數 − 防禦成功數（不到 0 算 0）。回 {avg, hit, kill} */
  function dice(atk, def, hp) {
    var p = CFG.diceP, A = binom(Math.max(0, Math.min(atk, 200)), p), D = binom(Math.max(0, Math.min(def, 200)), p);
    var dist = [];
    for (var i = 0; i < A.length; i++) for (var j = 0; j < D.length; j++) {
      var d = Math.max(0, i - j);
      dist[d] = (dist[d] || 0) + A[i] * D[j];
    }
    var avg = 0, hit = 0, kill = null;
    for (var k = 0; k < dist.length; k++) { var q = dist[k] || 0; avg += k * q; if (k >= 1) hit += q; }
    if (typeof hp === "number" && hp > 0) { kill = 0; for (var h = hp; h < dist.length; h++) kill += dist[h] || 0; }
    return { avg: avg, hit: hit, kill: kill };
  }
  /** 現在誰在防守（攻防階段場景是相對視角：AttackPhaseA＝我方攻擊） */
  function defender(st) {
    var K = keys(), opp = st.side === "A" ? "B" : st.side === "B" ? "A" : null;
    if (!K || !st.side) return null;
    if (K.AttackPhaseA && status(K.AttackPhaseA) === 5) return opp;
    if (K.DefensePhaseA && status(K.DefensePhaseA) === 5) return st.side;
    return null;
  }
  function pct(x) { return Math.round(x * 100) + "%"; }
  function charaNames(ids) {
    try {
      var J = window.game.cache.json, CC = J.get("CharaCards") || [], CH = J.get("Characters") || {};
      return ids.map(function (id) {
        var c = CC.filter(function (x) { return x.id === id; })[0];
        if (!c) return "?";
        var n = CH[c.chara] || {};
        return (n.name_tcn || n.name || c.chara) + (c.level ? " L" + c.level : "");
      }).join(" / ");
    } catch (e) { return ""; }
  }

  // ── 畫面 ──────────────────────────────────────────────────────────────
  //
  // 畫在 MainA 裡、depth 夠高；每場 MainA 的 GameObject 都是新的，所以掛過的旗標記在面板物件上。

  function draw(st) {
    var K = keys(), m = K && K.MainA, M = st.match;
    var show = CFG.enabled && m && status(m) >= 5 && status(m) < 8 && !!M;
    var P = st.panel;
    if (P && (!P.root.scene || P.scene !== m)) { try { P.root.destroy(); } catch (e) {} P = st.panel = null; }
    var ok = show && usable(M), c = ok ? counts(M) : null;
    var dfd = show ? defender(st) : null, roll = null;
    if (dfd && typeof M.atk === "number" && typeof M.def === "number") roll = dice(M.atk, M.def, M.hp[dfd]);
    var h = show && M.opp && CFG.history ? CFG.history[M.opp] || null : null;
    hand(st, show ? m : null, M);
    // 三段都沒東西（例如表對不上、又不在攻防階段）就整個藏起來
    if (!show || (!ok && !roll && !h)) { if (P) P.root.setVisible(false); return; }
    if (!P) P = st.panel = build(st, m);
    if (!P) return;
    P.root.setVisible(true);
    var full = ok && st.mode === "full";
    var key = JSON.stringify([c, M.deckLeft, roll, M.atk, M.def, h, full]);
    if (P.last === key) return;
    P.last = key;
    P.head.setText(ok ? "Unseen " + c.unseen : "");
    SUITS.forEach(function (s, i) {
      var n = ok ? c.suits[s].n : 0;
      P.rows[i].setText(ok && !full ? n + "  " + c.suits[s].total + "  " + (c.unseen > 0 ? pct(n / c.unseen) : "-") : "");
      if (P.icons[i]) P.icons[i].setVisible(ok && !full);
    });
    // 整張牌模式：五種那幾行換成整疊每一種牌的格子，骰率與對手紀錄往下挪
    var gridH = 0;
    if (full && grid(P, m, M)) {
      P.grid.root.setVisible(true);
      P.grid.cells.forEach(function (g, i) {
        var n = c.types[i] || 0;
        g.text.setText(n + "/" + g.total);
        g.root.setAlpha(n > 0 ? 1 : 0.3);
      });
      gridH = P.grid.h;
    } else if (P.grid) P.grid.root.setVisible(false);
    var top = full && gridH ? 22 + gridH + 6 : 118;
    P.dice.forEach(function (t, i) { if (t.setY) t.setY(top + i * 18); });
    // 整張牌模式有四排，再往下會壓到血量：對手紀錄緊接在牌下面，擲骰時讓給骰率
    var tight = !!(full && gridH);
    P.hist.forEach(function (t, i) { if (t.setY) t.setY(top + (tight ? 0 : 60) + i * 16); });
    if (tight && roll) h = null;
    if (P.zone) { try { var zh = full && gridH ? 22 + gridH : 112; P.zone.setSize(190, zh); P.zone.input.hitArea.setTo(0, 0, 190, zh); } catch (e) {} }
    if (roll) {
      P.dice[0].setText("ATK " + M.atk + " vs DEF " + M.def);
      P.dice[1].setText("Avg " + roll.avg.toFixed(1) + "  Hit " + pct(roll.hit));
      P.dice[2].setText(roll.kill === null ? "" : "Kill " + pct(roll.kill) + "  (HP " + M.hp[dfd] + ")");
    } else {
      P.dice[0].setText(""); P.dice[1].setText(""); P.dice[2].setText("");
    }
    if (h) {
      P.hist[0].setText("vs " + M.opp + "  " + h.win + "W " + h.lose + "L" + (h.draw ? " " + h.draw + "D" : ""));
      P.hist[1].setText(h.lastCharas && h.lastCharas.length ? "Last: " + charaNames(h.lastCharas) : "");
    } else { P.hist[0].setText(""); P.hist[1].setText(""); }
    P.hist[2].setText(h && h.think && M.ranked ? thinkLine(h.think) : "");
  }
  /** 他以前按 OK 平均幾秒（沒有的階段不寫） */
  function thinkLine(t) {
    var out = [["Move", t.move], ["ATK", t.attack], ["DEF", t.defense]].filter(function (x) { return typeof x[1] === "number"; })
      .map(function (x) { return x[0] + " " + (x[1] / 1000).toFixed(1) + "s"; });
    if (t.timeouts > 0) out.push("Timeout " + t.timeouts);
    return out.length ? "Avg " + out.join("  ") : "";
  }

  /**
   * 面板：左上牌堆張數與「Bonus」下面（官方那兩行在 (3,54)～(60,115)），字照官方 Bonus 那行
   * （BradleyGratis、黑描邊）。標籤英文（插件畫在遊戲裡的字一律照官方對照元件，見 patch-present）。
   * 種類圖示用官方行動卡的半邊圖（ActionCardImages 的 swd／gun…）縮小。
   * 不放在右下：手牌一頁 9 張會排到 x=682，那裡會被蓋住。
   */
  var PANEL = { x: 10, y: 124 };
  var MODE_KEY = "ulrCardCountMode";
  function build(st, m) {
    try {
      var root = m.add.container(PANEL.x, PANEL.y).setDepth(9);
      var font = { fontFamily: "BradleyGratis", fontSize: 17, resolution: 2 };
      var head = m.add.text(0, 0, "", font).setStroke("black", 3).setOrigin(0, 0);
      root.add(head);
      var rows = [], icons = [];
      SUITS.forEach(function (s, i) {
        var yy = 22 + i * 18, ic = null;
        if (m.textures.exists("ActionCardImages") && m.textures.get("ActionCardImages").has(s)) {
          ic = m.add.image(8, yy + 9, "ActionCardImages", s).setScale(0.3).setOrigin(0.5, 0.5);
          root.add(ic);
        }
        icons.push(ic);
        var t = m.add.text(22, yy, "", font).setStroke("black", 3).setOrigin(0, 0);
        root.add(t);
        rows.push(t);
      });
      // 骰率三行、對手紀錄三行，接在五種下面（對手名字可能是中文，那兩行用官方的一般字型）
      var line = function (y, f) { var t = m.add.text(0, y, "", f).setStroke("black", 3).setOrigin(0, 0); root.add(t); return t; };
      var small = { fontFamily: "font_light", fontSize: 13, resolution: 2 };
      var dice = [line(118, font), line(136, font), line(154, font)];
      var hist = [line(178, small), line(194, small), line(210, small)];
      var P = { root: root, head: head, rows: rows, icons: icons, dice: dice, hist: hist, scene: m, last: null, grid: null, zone: null };
      // 點面板切換「五種統計」與「整張牌」，記在這台電腦（localStorage）
      if (typeof m.add.zone === "function") {
        try {
          var z = m.add.zone(0, 0, 190, 112).setOrigin(0, 0);
          root.add(z);
          z.setInteractive({ useHandCursor: true });
          z.on("pointerup", function () {
            st.mode = st.mode === "full" ? "suits" : "full";
            try { localStorage.setItem(MODE_KEY, st.mode); } catch (e) {}
            P.last = null;
            draw(st);
          });
          P.zone = z;
        } catch (e) {}
      }
      return P;
    } catch (e) { return null; }
  }

  /** 一張行動卡的正面，照官方 Lz 卡片類別的畫法（底圖＋上下兩半＋兩個數字，下半轉 180 度） */
  function face(m, t) {
    var c = m.add.container(0, 0);
    var f = { fontFamily: "BradleyGratis", fontSize: 31, resolution: 2, stroke: "#000000", strokeThickness: 3 };
    c.add(m.add.image(0, 0, "ActionCardImages", "base"));
    c.add(m.add.image(0, 0, "ActionCardImages", t[0]));
    c.add(m.add.image(0, 0, "ActionCardImages", t[2]).setAngle(180));
    c.add(m.add.text(-16, -26, String(t[1]), f).setOrigin(0.5, 0.5));
    c.add(m.add.text(16, 26, String(t[3]), f).setOrigin(0.5, 0.5).setAngle(180));
    return c;
  }
  /** 伺服器的牌 → 畫得出來的東西：行動卡回 [上半, 數字, 下半, 數字]，事件卡回它的圖名 */
  function faceOf(card) {
    if (!card) return null;
    if (card.type === "event" && typeof card.index === "number") return "event_" + card.index;
    var a = half(card, 1), b = half(card, 2);
    return a && b ? [a[0], a[1], b[0], b[1]] : null;
  }
  function faceAny(m, f) {
    if (typeof f === "string") { var c = m.add.container(0, 0); c.add(m.add.image(0, 0, "EventCardImages", f)); return c; }
    return face(m, f);
  }

  /** 整張牌的格子：一排 8 張、縮 0.4，底下「剩/總」。第一次切過去才建 */
  var GRID = { cols: 8, w: 23, h: 50, scale: 0.4 };
  function grid(P, m, M) {
    if (P.grid && P.grid.deck === M.deck) return P.grid;
    if (P.grid) { try { P.grid.root.destroy(); } catch (e) {} P.grid = null; }
    if (!M.types || !m.textures.exists("ActionCardImages")) return null;
    try {
      var root = m.add.container(0, 22);
      P.root.add(root);
      var small = { fontFamily: "BradleyGratis", fontSize: 13, resolution: 2 };
      var cells = M.types.list.map(function (ty, i) {
        var x = (i % GRID.cols) * GRID.w + GRID.w / 2, y = Math.floor(i / GRID.cols) * GRID.h;
        var cell = m.add.container(x, y);
        var card = face(m, ty.card).setScale(GRID.scale);
        card.setPosition(0, 17);
        var text = m.add.text(0, 35, "", small).setStroke("black", 3).setOrigin(0.5, 0);
        cell.add([card, text]);
        root.add(cell);
        return { root: cell, text: text, total: ty.total };
      });
      P.grid = { root: root, cells: cells, deck: M.deck, h: Math.ceil(cells.length / GRID.cols) * GRID.h };
      return P.grid;
    } catch (e) { return null; }
  }

  // ── 對手手牌 ──────────────────────────────────────────────────────────
  //
  // 官方對手手牌是 MainA.opponent_card（Lz 卡片類別，card_type "back"），排在右上 x=730-15*第幾張、
  // y=-10：每張只露出右邊 15px、上緣 31px（左邊那張蓋在上面）。看過牌面的那幾張在露出來的那一條
  // 畫上下兩半的數字（顏色照官方種類色），滑鼠移上去在底下顯示整張。
  // 只畫看過的牌：被搶走的我的牌、收掠者收回的牌（伺服器本來就不送對手蓋著的牌）。
  // 索引跟官方對不上（張數或空格不一樣）就整排不畫 —— 錯的標記比沒有糟。

  var SUIT_COLOR = { swd: "#ff5a4a", gun: "#5ddc4a", shi: "#4aa8ff", mov: "#c77dff", spe: "#ffd23a" };
  function aligned(ours, theirs) {
    if (ours.length !== theirs.length) return false;
    for (var i = 0; i < ours.length; i++) if (!ours[i] !== !theirs[i]) return false;
    return true;
  }
  function hand(st, m, M) {
    var H = st.hand;
    if (H && H.scene !== m) { dropHand(st); H = null; }
    var list = m && m.opponent_card;
    var want = !!(m && M && Array.isArray(list) && aligned(M.theirs, list));
    if (!H && !want) return;
    if (!H) {
      H = st.hand = { scene: m, chips: {}, pop: null, follow: null };
      if (m.events && typeof m.events.on === "function") {
        H.follow = function () { follow(H); };
        m.events.on("postupdate", H.follow);
      }
    }
    var keep = {};
    if (want) {
      for (var i = 0; i < list.length; i++) {
        var b = list[i], s = M.theirs[i], f = s && faceOf(s.card);
        if (!b || b.card_type !== "back" || !f) continue;
        var k = JSON.stringify(f), ch = H.chips[i];
        if (ch && (ch.back !== b || ch.key !== k)) { killChip(H, i); ch = null; }
        if (!ch) ch = H.chips[i] = chip(H, m, b, f, k);
        if (ch) keep[i] = 1;
      }
    }
    for (var j in H.chips) if (!keep[j]) killChip(H, j);
    follow(H);
  }
  function chip(H, m, back, f, key) {
    try {
      var root = m.add.container(back.x, back.y).setDepth((back.depth || 0) + 0.05);
      var font = { fontFamily: "BradleyGratis", fontSize: 15, resolution: 2 };
      // 露出來的那一條：x 從 +11 到 +26，y 到 back.y+41
      var up = typeof f === "string" ? "E" : String(f[1]), dn = typeof f === "string" ? "" : String(f[3]);
      var t1 = m.add.text(18.5, 18, up, font).setStroke("black", 3).setOrigin(0.5, 0.5);
      var t2 = m.add.text(18.5, 33, dn, font).setStroke("black", 3).setOrigin(0.5, 0.5);
      if (typeof f !== "string") { t1.setColor(SUIT_COLOR[f[0]] || "#ffffff"); t2.setColor(SUIT_COLOR[f[2]] || "#ffffff"); }
      root.add([t1, t2]);
      var ch = { root: root, back: back, key: key, face: f, over: null, out: null };
      var img = back.card_image;
      if (img && typeof img.on === "function") {
        ch.over = function () { showPop(H, m, ch); };
        ch.out = function () { hidePop(H); };
        img.on("pointerover", ch.over);
        img.on("pointerout", ch.out);
      }
      return ch;
    } catch (e) { return null; }
  }
  function killChip(H, i) {
    var ch = H.chips[i];
    if (!ch) return;
    try { var img = ch.back.card_image; if (img && ch.over) { img.off("pointerover", ch.over); img.off("pointerout", ch.out); } } catch (e) {}
    if (H.pop && H.pop.chip === ch) hidePop(H);
    try { ch.root.destroy(); } catch (e) {}
    delete H.chips[i];
  }
  function showPop(H, m, ch) {
    hidePop(H);
    try {
      var p = faceAny(m, ch.face);
      p.setDepth(20);
      H.pop = { root: p, chip: ch };
      follow(H);
    } catch (e) {}
  }
  function hidePop(H) { if (H.pop) { try { H.pop.root.destroy(); } catch (e) {} H.pop = null; } }
  /** 每格跟著官方牌背走（抽牌、重排時牌背有 tween） */
  function follow(H) {
    for (var i in H.chips) {
      var ch = H.chips[i], b = ch.back;
      if (!b.scene) continue;
      ch.root.setPosition(b.x, b.y);
      ch.root.setVisible(b.visible !== false && (b.alpha === undefined || b.alpha > 0.5));
    }
    if (H.pop) {
      var c = H.pop.chip.back;
      // 右上 MENU 鈕在 x≈685～730、y≈80～108：預覽不要蓋到它
      H.pop.root.setPosition(Math.max(30, Math.min(650, c.x + 18)), 78);
    }
  }
  function dropHand(st) {
    var H = st.hand;
    if (!H) return;
    for (var j in H.chips) killChip(H, j);
    hidePop(H);
    try { if (H.follow && H.scene.events) H.scene.events.off("postupdate", H.follow); } catch (e) {}
    st.hand = null;
  }

  // ── 監聽 ──────────────────────────────────────────────────────────────

  function attach(st, m, how) {
    var sock = m.socket;
    if (!sock || sock.__ulrCardCount === st || typeof sock.onAny !== "function") return;
    detach(st);
    var rc = m.room_config || {};
    var stage = typeof rc.stage === "string" ? rc.stage : null;
    var side = m.player_side === "A" || m.player_side === "B" ? m.player_side : null;
    st.match = newMatch(stage, how !== "init");
    st.match.ranked = rc.rule === "ranked";
    st.side = side;
    // 開場血量（room_config 的 *_chara1_hp）與對手名字
    try {
      for (var k in rc) {
        var hm = /([AB])_chara1_hp$/.exec(k);
        if (hm && typeof rc[k] === "number") { st.match.hp[hm[1]] = rc[k]; st.match.max[hm[1]] = rc[k]; }
      }
      var os = side === "A" ? "B" : side === "B" ? "A" : null, oi = os ? rc["player" + os + "_info"] : null;
      st.match.opp = oi && typeof oi.player_name === "string" ? oi.player_name : null;
    } catch (e) {}
    st.sock = sock;
    st.onAny = function (name) {
      try {
        if (!st.match || st.sock !== sock) return;
        var a = Array.prototype.slice.call(arguments, 1);
        if (apply(st.match, st.side, String(name), a)) draw(st);
      } catch (e) { st.reason = String((e && e.message) || e); }
    };
    sock.onAny(st.onAny);
    sock.__ulrCardCount = st;
  }
  function detach(st) {
    try { if (st.sock && st.onAny && typeof st.sock.offAny === "function") st.sock.offAny(st.onAny); } catch (e) {}
    try { if (st.sock) delete st.sock.__ulrCardCount; } catch (e) {}
    st.sock = null; st.onAny = null;
  }

  function hookInit(st) {
    var K = keys(), m = K ? K.MainA : null;
    if (!m) return false;
    var P = Object.getPrototypeOf(m);
    if (!P || typeof P.init !== "function") return false;
    if (P.init.__ulrCardCount) P.init = P.init.__ulrCardCount;
    var orig = P.init;
    var w = function () {
      var r = orig.apply(this, arguments);
      try { var s2 = w.__ulrCardCountState; if (s2 && window[FLAG] === s2 && this.socket) attach(s2, this, "init"); } catch (e) {}
      return r;
    };
    w.__ulrCardCount = orig;
    w.__ulrCardCountState = st;
    P.init = w;
    return true;
  }

  function tick(st) {
    if (window[FLAG] !== st) return;
    try {
      if (!st.hooked) st.hooked = hookInit(st);
      var K = keys(), m = K ? K.MainA : null;
      if (m && m.socket && m.socket !== st.sock && status(m) >= 5 && status(m) < 8 && m.is_complete !== true) attach(st, m, "poll");
      draw(st);
    } catch (e) { st.reason = String((e && e.message) || e); }
  }

  function restore() {
    var st = window[FLAG];
    if (!st) return;
    try { clearInterval(st.timer); } catch (e) {}
    detach(st);
    try { if (st.panel) st.panel.root.destroy(); } catch (e) {}
    // 對手手牌的標記用那一版自己的拆法（舊版沒有）
    try { if (st.dropHand) st.dropHand(); } catch (e) {}
    try {
      var K = keys(), m = K ? K.MainA : null, P = m ? Object.getPrototypeOf(m) : null;
      if (P && P.init && P.init.__ulrCardCount) P.init = P.init.__ulrCardCount;
    } catch (e) {}
    delete window[FLAG];
  }

  restore();
  var st = { version: CFG.version, match: null, side: null, sock: null, onAny: null, panel: null, hand: null, hooked: false, reason: null, timer: null, mode: "suits" };
  try { if (localStorage.getItem(MODE_KEY) === "full") st.mode = "full"; } catch (e) {}
  st.restore = restore;
  st.dropHand = function () { dropHand(st); };
  st.setEnabled = function (on) { CFG.enabled = !!on; draw(st); };
  st.setHistory = function (json) {
    try { CFG.history = JSON.parse(json) || {}; if (st.panel) st.panel.last = null; draw(st); return "ok"; }
    catch (e) { return "error:" + String((e && e.message) || e); }
  };
  st.status = function () {
    var M = st.match;
    return { installed: true, version: st.version, enabled: CFG.enabled, active: usable(M), stage: M ? M.stage : null, mode: st.mode,
      unseen: usable(M) ? counts(M).unseen : null, reason: M && M.bad ? "表對不上：" + M.bad : (M && M.partial ? "這場中途才接上" : st.reason) };
  };
  window[FLAG] = st;
  st.timer = setInterval(function () { tick(st); }, 250);
  tick(st);
  return JSON.stringify(st.status());
})()`;
}

export const CARD_COUNT_STATUS_EXPRESSION = `(function () {
  try {
    var st = window["${FLAG}"];
    if (!st) return JSON.stringify({ installed: false, version: null, enabled: false, active: false, stage: null, unseen: null, reason: null });
    return JSON.stringify(st.status());
  } catch (e) {
    return JSON.stringify({ installed: false, version: null, enabled: false, active: false, stage: null, unseen: null, reason: String((e && e.message) || e) });
  }
})()`;

export function buildCardCountSetEnabledExpression(enabled: boolean): string {
  return `(function () {
  try { var st = window["${FLAG}"]; if (!st) return "not-installed"; st.setEnabled(${enabled ? "true" : "false"}); return "ok"; }
  catch (e) { return "error:" + String((e && e.message) || e); }
})()`;
}

/** 換掉對手紀錄（托盤牌譜清單變了就推一次）。回 "ok" 或 "not-installed"。 */
export function buildCardCountSetHistoryExpression(
  history: Readonly<Record<string, CardCountOpponent>>,
): string {
  return `(function () {
  try { var st = window["${FLAG}"]; if (!st || !st.setHistory) return "not-installed"; return st.setHistory(${embedJson(history)}); }
  catch (e) { return "error:" + String((e && e.message) || e); }
})()`;
}

export const CARD_COUNT_UNINSTALL_EXPRESSION = `(function () {
  try { var st = window["${FLAG}"]; if (!st) return "not-installed"; st.restore(); return "ok"; }
  catch (e) { return "error:" + String((e && e.message) || e); }
})()`;

export function parseCardCountStatus(raw: string): CardCountStatus {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      installed: o.installed === true,
      version: typeof o.version === "number" ? o.version : null,
      enabled: o.enabled === true,
      active: o.active === true,
      stage: typeof o.stage === "string" ? o.stage : null,
      unseen: typeof o.unseen === "number" ? o.unseen : null,
      reason: typeof o.reason === "string" ? o.reason : null,
      mode: o.mode === "full" ? "full" : "suits",
    };
  } catch {
    return {
      installed: false,
      version: null,
      enabled: false,
      active: false,
      stage: null,
      unseen: null,
      reason: `頁面回了讀不懂的東西：${raw.slice(0, 120)}`,
      mode: "suits",
    };
  }
}
