/**
 * 牌組編輯：滾輪翻頁、滾輪切牌組
 * ==============================
 * 玩家 2026-12-25：「在卡牌區域內，用滑鼠滾輪可以翻動到下一頁、上一頁」、
 * 「反應速度很慢……能不能先存每一頁的卡片」、「下面牌組也做能用滾輪切換前後牌組」。
 *
 * ```
 *   卡片格線 (24..548, 55..419)   往下滾＝下一頁、往上＝上一頁（頭尾相接，同官方 ◀▶）
 *   牌組底圖 (118..431, 450..596) 往下滾＝下一副、往上＝上一副
 * ```
 *
 * 切牌組是直接對 deck_prev／deck_next emit("pointerup")：插件模式（回報托盤換牌組）
 * 與官方模式（Deck1/2/3）都照那兩顆鈕當下的行為走。兩者都不送任何請求。
 *
 * ## 翻頁為什麼慢、怎麼變快
 *
 * 官方翻頁是 `refresh()`：18 張卡全部銷毀重建，2026-12-25 實測一次 115～220 ms、
 * **0 個請求**。所以翻走的頁藏起來不銷毀，附近的頁先畫好（預熱），翻到時直接顯示、
 * 再叫官方的 `chara_card_refresh()` 更新持有數量與壓 C 記號。
 *
 * ## 預熱不能卡到玩家
 *
 * 玩家 2026-12-25：「可以預熱嗎？在不影響使用者操作前提下」。整頁一次畫要卡一百多
 * 毫秒，所以**一次只畫一張卡**（約 3 ms），排在瀏覽器說有空的時候
 * （requestIdleCallback）；按著滑鼠、拖著卡、角色一覽開著時停下來。進牌組編輯、換
 * 分頁／篩選／牌組之後都會自己開始，不必等玩家滾。
 *
 * 一張卡怎麼畫照抄 `refresh()` 裡那一段。建卡的函式不寫死壓縮後的名字：眼前那張卡的
 * pointerdown 原始碼就包在它的建立函式裡，拿來反查。查到之後**先照眼前第一張卡畫一份
 * 比對**，結構不一樣（遊戲改版）就不預熱，只剩「看過的頁留著」。
 *
 * ## ⚠ 記憶體：一頁原本要 120 MB
 *
 * 卡面上每個數字都是一整張卡大小的 Text（約 246×448），一張卡四個；而且官方一格建
 * **兩份**（card，以及拖曳時墊在原位的半透明 card_base），每份又各有一塊畫布加一張
 * 顯示卡貼圖。2026-12-25 實測留 14 頁多吃 1.6 GB。所以藏著的頁：
 *
 * - card_base 換成空的 Container，顯示之後趁空檔補回來（正被拖的那一張馬上補）
 * - 數字的畫布縮成 0 —— 貼圖已經上傳了；Text 要改字時自己會量好重開。
 *   ⚠ 顯示卡重置（restorewebgl）時沒有畫布可以重傳，所以那時整頁重畫
 * - 只留眼前附近 {@link EDIT_WHEEL_MAX_PAGES} 頁
 *
 * ## ⚠ 什麼時候快取作廢
 *
 * 官方 `refresh()` 每次都會換一個新的 `card_displayed` 陣列。所以只要那個陣列不是我們
 * 記得的那一個，就是別人重畫過（篩選、排序、換分頁、換牌組、合成、換 COST）——
 * 整批丟掉。**不包 refresh**：patch-chara-picker 已經包了一層，互相包會拆不乾淨。
 *
 * 包的是 `chara_card_refresh`：refresh 的最後一行會叫它，那一刻 `weapon_card`／
 * `event_card` 還是 chara-picker 排好濾好的那一份（畫完就換回去了），只有這時候看得到
 * 整份清單的順序。
 *
 * ## 什麼時候不翻
 *
 * - 游標底下最上層的東西不是格線的卡／牌組的卡（選單、確認框之類蓋在上面）
 * - 正按著／拖著卡（`card_clicked_data`）：會把手上那張銷毀掉
 * - 角色一覽（patch-chara-picker 的 [Chara]）開著：全部角色就一頁
 * - 只有一頁
 *
 * ## ⚠ 先替游標底下那張卡送 pointerout
 *
 * 官方的箭頭在格線外面，按的時候游標不可能停在卡上；滾輪正好相反。被銷毀或藏起來的
 * 卡收不到 pointerout，而說明浮框（card_infomation）只有 pointerout 會關 —— 不送的話
 * 上一頁那張卡的說明會一直黏在游標旁邊。
 *
 * 場景關掉時 Phaser 會清掉場景輸入的監聽，場景實例與輸入物件卻是同一個 —— 所以
 * 「掛過了沒」不記旗標，每次都直接問監聽還在不在。
 *
 * ⚠⚠ **注入腳本裡的註解不能有反引號。** 整段腳本住在一個 template literal 裡。
 */

import { embedJson } from "./embed.js";
import { WEBPACK_REQUIRE_SNIPPET } from "./patch-penalty.js";

const FLAG = "__ulrEditWheel";

/** 腳本版本。**改動注入腳本裡任何一行就 +1**，修 bug 也算。 */
export const EDIT_WHEEL_SCRIPT_VERSION = 5;

/** 一般滑鼠一格的量。瀏覽器縮放時會小一點，所以過半就算一格。 */
export const EDIT_WHEEL_STEP = 100;

/** 觸控板（一長串小數字）兩次翻頁、以及切牌組的最短間隔。 */
export const EDIT_WHEEL_GAP_MS = 80;

/** 最多藏著幾頁。超過就丟離眼前最遠的。 */
export const EDIT_WHEEL_MAX_PAGES = 10;

/** 預熱：順著滾的方向幾頁、反方向幾頁。 */
const WARM_AHEAD = 5;
const WARM_BEHIND = 3;

/** 別人重畫過之後隔多久才開始預熱（讓進場、換牌組的動畫先跑完）。 */
const WARM_DELAY_MS = 300;

/** 停多久沒滾，沒湊滿一頁的零頭就不算了。 */
const IDLE_RESET_MS = 300;

/** 多久看一次監聽還在不在（重進牌組編輯要重掛）。 */
const DEFAULT_POLL_MS = 500;

/** 卡片格線：6×3，卡 84×120、中心 (66 + 88c, 115 + 122r)。 */
const GRID = { left: 24, right: 548, top: 55, bottom: 419 };

/** 牌組底圖（貼圖 deck_base，2026-12-25 量的；官方沒把它存在場景上，拿不到物件）。 */
const DECK = { left: 118, right: 431, top: 450, bottom: 596 };

export interface EditWheelStatus {
  installed: boolean;
  version: number | null;
  /** 監聽現在掛在牌組編輯上了沒（不在那個畫面時是 false）。 */
  mounted: boolean;
  reason: string | null;
}

export interface EditWheelPatchOptions {
  pollIntervalMs?: number;
}

/** 產生注入腳本。重跑一次是安全的：一進去先把上一次掛的拆掉。 */
export function buildEditWheelPatchScript(options: EditWheelPatchOptions = {}): string {
  const config = {
    version: EDIT_WHEEL_SCRIPT_VERSION,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_MS,
    step: EDIT_WHEEL_STEP,
    gapMs: EDIT_WHEEL_GAP_MS,
    idleMs: IDLE_RESET_MS,
    maxPages: EDIT_WHEEL_MAX_PAGES,
    ahead: WARM_AHEAD,
    behind: WARM_BEHIND,
    warmDelayMs: WARM_DELAY_MS,
    grid: GRID,
    deck: DECK,
  };

  return `(function () {
  "use strict";
  var CFG = JSON.parse(${embedJson(config)});
  var FLAG = ${JSON.stringify(FLAG)};
  ${WEBPACK_REQUIRE_SNIPPET}

  function editScene() {
    var keys = window.game && window.game.scene && window.game.scene.keys;
    var sc = keys && keys.Edit;
    return sc && sc.scene && sc.scene.isActive() ? sc : null;
  }

  function inBox(p, g) {
    return p.worldX >= g.left && p.worldX <= g.right && p.worldY >= g.top && p.worldY <= g.bottom;
  }

  function alive(o) { return !!(o && o.scene); }

  /** o 是不是這幾張卡之一（點擊掛在卡裡面的 zone）。 */
  function isCard(cards, o) {
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c && (o === c || o === c.zone || o.parentContainer === c)) return true;
    }
    return false;
  }

  function gridCards(sc) {
    return (sc.card_displayed || []).map(function (d) { return d && d.card; });
  }

  function deckCards(sc) {
    return [].concat(sc.deck_chara || [], sc.deck_weapon || [], sc.deck_event || [],
      [sc.deck_tab_chara, sc.deck_tab_weapon, sc.deck_tab_event]);
  }

  function pickerOpen() {
    var cp = window.__ulrCharaPicker;
    return !!(cp && cp.overlay);
  }

  function busy(sc, pointer) {
    return pointer.isDown || sc.card_clicked_data !== undefined;
  }

  /** 這一下滾輪是給誰的。over：游標底下吃點擊的東西（Phaser 只給最上層那一個）。 */
  function targetOf(sc, pointer, over) {
    if (busy(sc, pointer)) return null;
    if (inBox(pointer, CFG.grid)) {
      if (pickerOpen() || !(sc[sc.category + "_page_max"] > 1)) return null;
      return over.length === 0 || isCard(gridCards(sc), over[0]) ? "page" : null;
    }
    if (inBox(pointer, CFG.deck)) return over.length === 0 || isCard(deckCards(sc), over[0]) ? "deck" : null;
    return null;
  }

  // -------------------------------------------------------------------------
  // 一格：card（吃點擊）、card_base（拖曳時墊在原位）、三個數量
  // -------------------------------------------------------------------------

  function parts(d) { return [d.card_base, d.card, d.stock_label, d.stock_max, d.stock_now]; }

  function destroySlot(d) {
    parts(d).concat(d.penalty || []).forEach(function (o) { try { if (alive(o)) o.destroy(); } catch (e) {} });
  }

  /** 藏起來，回傳怎麼放回去。Container 藏了，裡面的 zone 還是點得到，要另外關。 */
  function hideSlot(d) {
    (d.penalty || []).forEach(function (o) { o.destroy(); });
    d.penalty = [];
    var inputs = [];
    var vis = parts(d).map(function (o) {
      var v = o.visible;
      o.setVisible(false);
      [o, o.zone].forEach(function (z) {
        if (z && z.input && z.input.enabled) { z.input.enabled = false; inputs.push(z.input); }
      });
      return v;
    });
    return { vis: vis, inputs: inputs };
  }

  function showSlot(d, state) {
    parts(d).forEach(function (o, i) { o.setVisible(state.vis[i]); });
    state.inputs.forEach(function (x) { x.enabled = true; });
  }

  /** card_base 的替身：空的，不佔記憶體。 */
  function standIn(sc, d) {
    var c = sc.add.container(d.card.x, d.card.y);
    c.__ulrStandIn = true;
    return c;
  }

  /** 藏著的一格瘦身。 */
  function slim(sc, d) {
    if (!d.card_base.__ulrStandIn) {
      var c = standIn(sc, d);
      c.setVisible(false);
      d.card_base.destroy();
      d.card_base = c;
    }
    (d.card.list || []).forEach(function (o) {
      if (o.type === "Text" && o.canvas) { o.canvas.width = 0; o.canvas.height = 0; }
    });
  }

  /** 把 card_base 補回來。 */
  function hydrate(sc, d, maker) {
    var real = maker.base(sc, d.card_id, d.card_base.x, d.card_base.y);
    real.setVisible(d.card_base.visible);
    d.card_base.destroy();
    d.card_base = real;
  }

  // -------------------------------------------------------------------------
  // 建卡的函式
  // -------------------------------------------------------------------------

  /** 各分頁 refresh() 給 create_card 的兩個參數。沒列的分頁（other）不預熱。 */
  var CARD_ARGS = { chara: [1, 1], monster: [1, 1], weapon: [2, 0], event: [2, 2] };

  function findMaker(sc) {
    var args = CARD_ARGS[sc.category], live = sc.card_displayed[0];
    if (!args || !live) return null;
    var down = live.card.zone.listeners("pointerdown")[0];
    var req = ulrWebpackRequire();
    if (!down || req === null) return null;
    var text = String(down), grid = null, factory = null;
    for (var id in req.m) {
      var src = String(req.m[id]);
      if (src.indexOf("card_infomation") === -1 && src.indexOf("create_card") === -1) continue;
      var mod;
      try { mod = req(id); } catch (e) { continue; }
      for (var k in mod) {
        var x = mod[k];
        if (!x) continue;
        if (typeof x.create_card === "function") factory = x;
        if (typeof x.create === "function" && String(x.create).indexOf(text) !== -1) grid = x;
      }
    }
    if (grid === null || factory === null) return null;
    var kind = sc.category;
    return {
      card: function (s, item, x, y) {
        var c = grid.create(s, item.card_id, x, y, item.quantity);
        return kind === "event" ? c.setScale(0.5, 0.5).setDepth(10) : c;
      },
      base: function (s, id, x, y) {
        return factory.create_card(s, id, args[0], args[1], x, y).setScale(0.5, 0.5).setAlpha(0.5);
      }
    };
  }

  /** 照抄 refresh() 裡畫一格的那一段；card_base 先放替身。 */
  function buildSlot(sc, maker, item, i) {
    var col = i % 6, row = Math.trunc(i / 6);
    var style = { fontFamily: "BradleyGratis", fontSize: 18, resolution: 2, color: "black", stroke: "white", strokeThickness: 1 };
    function num(x) {
      return sc.add.text(x + col * 88, 151 + 122 * row, item.quantity, style).setOrigin(0.5, 0.5).setDepth(11);
    }
    var d = { card_id: item.card_id, card: maker.card(sc, item, 66 + col * 88, 115 + 122 * row), penalty: [] };
    d.card_base = standIn(sc, d);
    d.stock_label = sc.add.image(108 + col * 88, 145 + 122 * row, "card_stock").setOrigin(1, 0).setDepth(11);
    d.stock_max = num(99);
    d.stock_now = num(75);
    return d;
  }

  function shape(o) {
    var st = o.style || {};
    return [o.type, o.x, o.y, o.depth, o.scaleX, o.scaleY, o.originX, o.originY,
      st.fontFamily, st.fontSize, st.color, st.stroke, st.strokeThickness,
      (o.list || []).map(function (c) { return c.type; }).join("+"),
      o.zone ? ["pointerdown", "pointerup", "pointerover", "pointerout"].map(function (e) { return o.zone.listenerCount(e); }).join("/") : ""
    ].join("|");
  }

  /** 照眼前第一張（官方畫的）再畫一份，長得不一樣就不要預熱。 */
  function verified(sc, maker, item) {
    var live = sc.card_displayed[0];
    if (live.card_base.__ulrStandIn) return false;
    var mine = buildSlot(sc, maker, item, 0);
    try {
      hydrate(sc, mine, maker);
      var want = parts(live).map(shape), got = parts(mine).map(shape);
      return want.every(function (w, i) { return w === got[i]; });
    } finally {
      destroySlot(mine);
    }
  }

  /** 這個分頁的建卡函式。一種分頁只查一次；不能用就是 null。 */
  function makerOf(st, sc) {
    var c = sc.category;
    if (st.makers[c] !== undefined) return st.makers[c];
    st.makers[c] = null;
    var items = pageItems(st, sc, sc[c + "_page"]);
    if (items === null || items.length === 0) { delete st.makers[c]; return null; }
    var maker = findMaker(sc);
    if (maker !== null && verified(sc, maker, items[0])) st.makers[c] = maker;
    else if (CARD_ARGS[c]) st.reason = "預熱：" + c + " 分頁的卡面對不上，只留看過的頁";
    return st.makers[c];
  }

  // -------------------------------------------------------------------------
  // 整份清單的順序
  // -------------------------------------------------------------------------

  function readView(sc) {
    var c = sc.category;
    if (c === "weapon" || c === "event") return (sc[c + "_card"] || []).slice();
    if (c !== "chara" && c !== "monster") return null;
    var kind = c === "chara" ? 0 : 1, kinds = {};
    (sc.cache.json.get("CharaCards") || []).forEach(function (r) { kinds[r.id] = r.kind; });
    return (sc.chara_card || []).filter(function (x) { return kinds[x.card_id] === kind; });
  }

  /** 第 page 頁有哪些卡。清單跟眼前這一頁對不上就是 null（不猜）。 */
  function pageItems(st, sc, page) {
    var c = sc.category, v = st.view;
    if (!v || v.cat !== c || v.list === null) return null;
    if (Math.max(1, Math.ceil(v.list.length / 18)) !== sc[c + "_page_max"]) return null;
    function at(p) { return v.list.slice(18 * (p - 1), 18 * p); }
    var here = at(sc[c + "_page"]);
    var same = here.length === sc.card_displayed.length && here.every(function (x, i) {
      return x.card_id === sc.card_displayed[i].card_id;
    });
    return same ? at(page) : null;
  }

  function hook(st, sc) {
    if (sc.chara_card_refresh.__ulrEditWheel) return;
    var orig = sc.chara_card_refresh;
    var own = Object.prototype.hasOwnProperty.call(sc, "chara_card_refresh");
    var patched = function () {
      try {
        // 不是我們擺回去的、又換了新陣列：官方剛重畫完
        if (!st.placing && this.card_displayed !== st.seen) {
          st.seen = this.card_displayed;
          st.view = { cat: this.category, list: readView(this) };
          kick(st, CFG.warmDelayMs);
        }
      } catch (e) { st.view = null; }
      return orig.apply(this, arguments);
    };
    patched.__ulrEditWheel = true;
    sc.chara_card_refresh = patched;
    st.unhook = function () {
      if (sc.chara_card_refresh !== patched) return;
      if (own) sc.chara_card_refresh = orig; else delete sc.chara_card_refresh;
    };
  }

  // -------------------------------------------------------------------------
  // 每一頁：{ list: 每一格, state: 每一格怎麼放回去, slim: 瘦身到第幾格 }
  // -------------------------------------------------------------------------

  function hidePage(list) {
    return { list: list, state: list.map(hideSlot), slim: 0 };
  }

  function trashPage(st, page) {
    if (page) Array.prototype.push.apply(st.trash, page.list);
  }

  function dropPages(st) {
    Object.keys(st.pages).forEach(function (k) { trashPage(st, st.pages[k]); });
    st.pages = {};
    trashPage(st, st.warm);
    st.warm = null;
  }

  /** 眼前那批卡不是我們記得的那一批＝別人重畫過：存的全部作廢。 */
  function syncPages(st, sc) {
    if (st.list === sc.card_displayed) return;
    dropPages(st);
    st.list = sc.card_displayed;
    kick(st, CFG.warmDelayMs);
  }

  function wrapPage(p, max) { return ((p - 1) % max + max) % max + 1; }

  /** 超過上限：丟離眼前最遠的（頭尾相接算）。 */
  function trimPages(st, now, max) {
    var keys = Object.keys(st.pages).map(Number);
    function far(k) { var d = Math.abs(k - now); return Math.min(d, max - d); }
    keys.sort(function (a, b) { return far(b) - far(a); });
    while (keys.length > CFG.maxPages) {
      var k = keys.shift();
      trashPage(st, st.pages[k]);
      delete st.pages[k];
    }
  }

  function warmSlot(st, sc, maker) {
    var w = st.warm, i = w.list.length;
    var d = buildSlot(sc, maker, w.items[i], i);
    w.list.push(d);
    w.state.push(hideSlot(d));
    slim(sc, d);
    w.slim = w.list.length;
  }

  /** 拿出第 page 頁：存著的、畫到一半的（補完）、或現畫。都不行回 null。 */
  function takePage(st, sc, page) {
    var saved = st.pages[page];
    if (saved) {
      delete st.pages[page];
      if (saved.list.every(function (d) { return parts(d).every(alive); })) return saved;
      trashPage(st, saved);
    }
    var items = pageItems(st, sc, page), maker = items && makerOf(st, sc);
    if (!maker) return null;
    if (!st.warm || st.warm.page !== page) startWarm(st, page, items);
    while (st.warm.list.length < st.warm.items.length) warmSlot(st, sc, maker);
    var done = st.warm;
    st.warm = null;
    return done;
  }

  function startWarm(st, page, items) {
    trashPage(st, st.warm);
    st.warm = { page: page, items: items, list: [], state: [], slim: 0 };
  }

  function flip(st, sc, n) {
    var field = sc.category + "_page", max = sc[field + "_max"], now = sc[field];
    var to = wrapPage(now + n, max);
    if (to === now) return;
    syncPages(st, sc);
    var next = takePage(st, sc, to);
    st.pages[now] = hidePage(sc.card_displayed);
    if (next !== null) {
      sc.card_displayed = st.list = next.list;
      sc[field] = to;
      next.list.forEach(function (d, i) { showSlot(d, next.state[i]); });
      sc.page_now.setText(String(to));
      sc.page_btn_text.setText(String(to));
      st.placing = true;
      try { sc.chara_card_refresh(); } finally { st.placing = false; }
    } else {
      // 官方 refresh() 畫。手上那一頁先收好了，它就不會去銷毀。
      sc.card_displayed = [];
      sc[field] = to;
      sc.refresh();
      st.list = sc.card_displayed;
      // 頁數變了（官方把頁碼夾回去）：存的那些對不上了
      if (sc[field] !== to) dropPages(st);
    }
    trimPages(st, sc[field], max);
  }

  // -------------------------------------------------------------------------
  // 空檔時做的事，一次一格
  // -------------------------------------------------------------------------

  function nextToWarm(st, sc) {
    var c = sc.category, max = sc[c + "_page_max"], now = sc[c + "_page"];
    for (var i = 1; i <= Math.max(CFG.ahead, CFG.behind); i++) {
      var near = [];
      if (i <= CFG.ahead) near.push(st.dir * i);
      if (i <= CFG.behind) near.push(-st.dir * i);
      for (var k = 0; k < near.length; k++) {
        var p = wrapPage(now + near[k], max);
        if (p !== now && !st.pages[p]) return p;
      }
    }
    return null;
  }

  /** 做一件小事。回 "again"＝還有、"wait"＝玩家在忙晚點再來、"done"＝都好了。 */
  function step(st) {
    var sc = editScene();
    if (sc === null || sc.input !== st.input) return "done";
    syncPages(st, sc);
    var maker = st.makers[sc.category] || null;
    function thin(d) { return d.card_base.__ulrStandIn; }
    if (busy(sc, sc.input.activePointer)) {
      // 正被拖的那一張，原位要看得到墊底的那份
      sc.card_displayed.forEach(function (d) {
        if (maker && d.card === sc.card_clicked && thin(d)) hydrate(sc, d, maker);
      });
      return "wait";
    }
    if (pickerOpen()) return "wait";
    // 先補眼前的，再清舊的
    var bare = maker && sc.card_displayed.filter(thin)[0];
    if (bare) { hydrate(sc, bare, maker); return "again"; }
    if (st.trash.length > 0) { destroySlot(st.trash.shift()); return "again"; }
    if (maker) {
      for (var k in st.pages) {
        var pg = st.pages[k];
        if (pg.slim < pg.list.length) { slim(sc, pg.list[pg.slim++]); return "again"; }
      }
    }
    if (!(sc[sc.category + "_page_max"] > 1)) return "done";
    var to = nextToWarm(st, sc);
    if (to === null) return "done";
    if (!st.warm || st.warm.page !== to) {
      var items = pageItems(st, sc, to);
      if (items === null) return "done";
      if (makerOf(st, sc) === null) return "done";
      startWarm(st, to, items);
      return "again";
    }
    warmSlot(st, sc, maker);
    if (st.warm.list.length === st.warm.items.length) {
      st.pages[to] = st.warm;
      st.warm = null;
      trimPages(st, sc[sc.category + "_page"], sc[sc.category + "_page_max"]);
    }
    return "again";
  }

  /** 排下一件。已經排了就不重排。 */
  function kick(st, delay) {
    if (st.queued) return;
    st.queued = true;
    var run = function (deadline) {
      st.queued = false;
      if (window[FLAG] !== st) return;
      var r;
      try {
        do { r = step(st); } while (r === "again" && deadline && !deadline.didTimeout && deadline.timeRemaining() > 6);
      } catch (e) {
        st.reason = "預熱：" + String((e && e.message) || e);
        return;
      }
      if (r !== "done") kick(st, r === "wait" ? 60 : 0);
    };
    var idle = typeof window.requestIdleCallback === "function";
    setTimeout(function () {
      if (idle) window.requestIdleCallback(run, { timeout: 250 }); else run(null);
    }, delay || (idle ? 0 : 16));
  }

  // -------------------------------------------------------------------------
  // 滾輪
  // -------------------------------------------------------------------------

  /** 這一下算幾格（帶正負號）。觸控板的小數字累積著，滑鼠一格就是一格。 */
  function notches(st, dy, now) {
    var dir = dy > 0 ? 1 : -1;
    if (now - st.lastWheel > CFG.idleMs || st.dir !== dir) st.acc = 0;
    st.lastWheel = now;
    st.dir = dir;
    if (Math.abs(dy) >= CFG.step / 2) {
      st.acc = 0;
      return Math.round(dy / CFG.step) || dir;
    }
    st.acc += dy;
    if (Math.abs(st.acc) < CFG.step || now - st.lastFlip < CFG.gapMs) return 0;
    st.acc = 0;
    return dir;
  }

  function onWheel(st, sc, pointer, over, dy) {
    if (window[FLAG] !== st || !dy) return;
    over = over || [];
    var target = targetOf(sc, pointer, over);
    if (target !== st.target) { st.acc = 0; st.target = target; }
    if (target === null) return;
    var now = Date.now();
    var n = notches(st, dy, now);
    if (n === 0) return;
    if (target === "deck") {
      // 一次一副：托盤換牌組要跑一趟，連發只會被丟掉
      if (now - st.lastFlip < CFG.gapMs) return;
      var arrow = n > 0 ? sc.deck_next : sc.deck_prev;
      if (!alive(arrow)) return;
      st.lastFlip = now;
      if (over.length > 0) over[0].emit("pointerout", pointer);
      arrow.emit("pointerup", pointer);
      return;
    }
    st.lastFlip = now;
    // 卡要被藏起來了：先讓它自己把說明浮框關掉。
    if (over.length > 0) over[0].emit("pointerout", pointer);
    flip(st, sc, n);
    kick(st, 0);
  }

  function mounted(st) {
    return !!(st.input && st.input.listeners("wheel").indexOf(st.handler) !== -1);
  }

  function unmount(st) {
    dropPages(st);
    st.trash.splice(0).forEach(destroySlot);
    st.list = null;
    try { if (st.onRestore) window.game.renderer.off("restorewebgl", st.onRestore); } catch (e) {}
    st.onRestore = null;
    try { if (st.input) st.input.off("wheel", st.handler); } catch (e) {}
    st.input = null;
    st.handler = null;
  }

  function tick(st) {
    if (window[FLAG] !== st) return;
    try {
      var sc = editScene();
      if (sc === null) { unmount(st); return; }
      if (st.input === sc.input && mounted(st)) {
        // 別人重畫過就把存的放掉，不要等到下次滾才釋放
        syncPages(st, sc);
        return;
      }
      unmount(st);
      st.input = sc.input;
      st.handler = function (pointer, over, dx, dy) {
        try { onWheel(st, sc, pointer, over, dy); } catch (e) { st.reason = String((e && e.message) || e); }
      };
      sc.input.on("wheel", st.handler);
      hook(st, sc);
      if (!st.view) st.view = { cat: sc.category, list: readView(sc) };
      // 顯示卡重置：瘦身過的字沒有畫布可以重傳，整頁重畫
      st.onRestore = function () { try { if (editScene() === sc) sc.refresh(); } catch (e) {} };
      if (window.game.renderer) window.game.renderer.on("restorewebgl", st.onRestore);
      syncPages(st, sc);
    } catch (e) {
      st.reason = String((e && e.message) || e);
    }
  }

  var old = window[FLAG];
  if (old && typeof old.remove === "function") { try { old.remove(); } catch (e) {} }

  var st = {
    version: CFG.version, input: null, handler: null, timer: null,
    acc: 0, dir: 1, target: null, lastWheel: 0, lastFlip: 0,
    list: null, seen: null, view: null, placing: false, makers: {},
    pages: {}, warm: null, trash: [], queued: false,
    onRestore: null, unhook: null, reason: null,
    mounted: function () { return mounted(st); },
    remove: function () {
      clearInterval(st.timer);
      // 眼前這一頁還有替身（墊底的那份沒補完）：趁還查得到建卡函式補上
      try {
        var sc = editScene(), maker = sc && st.makers[sc.category];
        if (maker) sc.card_displayed.forEach(function (d) { if (d.card_base.__ulrStandIn) hydrate(sc, d, maker); });
      } catch (e) {}
      unmount(st);
      if (st.unhook) st.unhook();
      if (window[FLAG] === st) delete window[FLAG];
    }
  };
  window[FLAG] = st;
  st.timer = setInterval(function () { tick(st); }, CFG.pollIntervalMs);
  tick(st);
  return JSON.stringify({ installed: true, version: st.version, mounted: mounted(st), reason: st.reason });
})()`;
}

export const EDIT_WHEEL_STATUS_EXPRESSION = `(function () {
  try {
    var st = window["${FLAG}"];
    if (!st) return JSON.stringify({ installed: false, version: null, mounted: false, reason: null });
    return JSON.stringify({ installed: true, version: st.version, mounted: st.mounted(), reason: st.reason });
  } catch (e) {
    return JSON.stringify({ installed: false, version: null, mounted: false, reason: String((e && e.message) || e) });
  }
})()`;

/** 拆掉：停輪詢、收監聽。 */
export const EDIT_WHEEL_UNINSTALL_EXPRESSION = `(function () {
  try {
    var st = window["${FLAG}"];
    if (!st) return "not-installed";
    st.remove();
    return "ok";
  } catch (e) {
    return "error:" + String((e && e.message) || e);
  }
})()`;

export function parseEditWheelStatus(raw: string): EditWheelStatus {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {
      installed: false,
      version: null,
      mounted: false,
      reason: `頁面回了讀不懂的東西：${raw.slice(0, 120)}`,
    };
  }
  const o = (value ?? {}) as Record<string, unknown>;
  return {
    installed: o.installed === true,
    version: typeof o.version === "number" ? o.version : null,
    mounted: o.mounted === true,
    reason: typeof o.reason === "string" ? o.reason : null,
  };
}
