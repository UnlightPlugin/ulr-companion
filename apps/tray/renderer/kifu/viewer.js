// 牌譜播放器：繪圖核心（Canvas 2D）。
//
// 托盤的播放器視窗與遊戲裡的復盤畫面共用這一支。不依賴 Phaser —— 畫的是**當時存下來的**
// 貼圖（版本快照：來源圖＋每格切法），座標照官方戰鬥畫面（2026-10-23 讀 949.js／20.js／183.js、
// 傾印跑著的 BackA／MainA 實測），所以改版之後舊牌譜照樣用當時的美術播。
//
// 用法：
//   const v = KifuViewer.create(canvas, { replay, textures, tables });
//   v.show(stepIndex);
//   KifuViewer.bindHover(canvas, () => v);   // 滑鼠移到角色／技能／狀態上顯示卡面與說明
//
// replay   buildReplay() 的結果（pov、steps[].state、steps[].text…）
// textures { key: { images: [HTMLImageElement|null], frames: { 名: [src,cx,cy,cw,ch,tx,ty,rw,rh,rot] }, bitmapFont } }
// tables   { Characters, CharaCards, … }（當時的資料表；立繪原點要 Characters[chara].standchara）
// resolution 畫布解析度倍率（預設 1）。官方的字是 2 倍畫的，畫布有用 CSS 定大小時給 2 才一樣銳利
//
// 字：官方的字型名（BradleyGratis、font_light／bold／heavy＝思源宋體）由外面載進 document.fonts，
// 名字要一樣；沒載到就用替代字。晚一點才載好的話重叫一次 show() 就會換上。大小、描邊、座標、
// 縮字全照官方原始碼（2026-12-30 讀 52018／87950／38464／63946／28819／26124 模組）。
"use strict";

(function () {
  const W = 760;
  const H = 680;
  const SUIT_FRAME = { swd: "swd", gun: "gun", shi: "shi", mov: "mov", spe: "spe" };
  /** 燒線的特效畫幾秒（牌譜時間，從倒數停下那一刻算） */
  const BURN_MS = 3000;
  /** 沒有花色圖（這場沒有版本快照）時的退路：顏色＋字（字跟右邊記牌表的「劍槍防移特」一樣） */
  const SUIT_FALLBACK = {
    swd: { label: "劍", color: "#b83a32" },
    gun: { label: "槍", color: "#2f8a4c" },
    shi: { label: "防", color: "#2f63b0" },
    mov: { label: "移", color: "#b8901c" },
    spe: { label: "特", color: "#7d3fa3" },
  };
  /** 左上角的牌堆與張數 */
  const DECK = { x: 0, y: 50, w: 112, h: 52 };
  /** 距離 0 近、1 中、2 遠 → 官方 RangeLetters／range_* 的格名 */
  const RANGE = ["short", "middle", "long"];
  /**
   * 階段列 phase_image 停在哪一格（官方動畫的最後一格，388.js）：抽牌 phase_d 35–46、
   * 移動 phase_m 83–94；移動後第一個戰鬥階段 a1 0–11／d1 47–58，第二個 a2 12–23／d2 59–70。
   */
  function phaseFrame(st) {
    if (st.phase === "DrawPhaseA") return 46;
    if (st.phase === "MovePhaseA") return 94;
    if (st.phase === "AttackPhaseA") return st.battleRound === 2 ? 23 : 11;
    if (st.phase === "DefensePhaseA") return st.battleRound === 2 ? 70 : 58;
    return undefined;
  }

  function half(card, h) {
    for (const s of ["swd", "gun", "shi", "mov", "spe"]) {
      const v = card[s + h];
      if (typeof v === "number" && v > 0) return { suit: s, value: v };
    }
    return null;
  }

  /** 官方字型名 → 沒載到時用什麼（粗細照原本那個檔） */
  const SERIF = '"Source Han Serif TC", "Noto Serif CJK TC", "Noto Serif TC", serif';
  const FONTS = {
    BradleyGratis: `"Times New Roman", ${SERIF}`,
    font_light: SERIF,
    font_bold: SERIF,
    font_heavy: SERIF,
  };
  const WEIGHTS = { font_light: 300, font_bold: 700, font_heavy: 900 };
  const loaded = new Set();
  function hasFont(family) {
    if (loaded.has(family)) return true;
    for (const f of document.fonts) {
      if (f.status !== "loaded" || f.family.replace(/["']/g, "") !== family) continue;
      loaded.add(family);
      return true;
    }
    return false;
  }
  /** 字型載到了就不能再指定粗細，瀏覽器會把已經是粗體的檔再加粗一次 */
  function cssFont(family, size) {
    return hasFont(family)
      ? `${size}px "${family}", ${FONTS[family]}`
      : `${WEIGHTS[family] || "normal"} ${size}px ${FONTS[family]}`;
  }

  /** 官方 CONDITION_COLOR：劍槍防移特無＋效果文字 */
  const COND_COLOR = ["#e1294e", "#64d23a", "#008ef1", "#bb00f1", "#e7b73b", "#ffffff", "#f4e200"];

  /** 這些階段官方會把主角的狀態圖示排在畫面中間 */
  const STATE_PHASES = new Set(["DrawPhaseA", "MovePhaseA", "AttackPhaseA", "DefensePhaseA"]);

  function create(canvas, data) {
    const ctx = canvas.getContext("2d");
    const res = data.resolution || 1;
    canvas.width = W * res;
    canvas.height = H * res;
    const tex = data.textures || {};
    const tables = data.tables || {};
    const replay = data.replay;
    const pov = replay.pov;
    const opp = replay.opp;
    /** 這一步滑鼠移上去有東西看的地方，後放的在上面 */
    let zones = [];
    let pointer = null;
    let shown = 0;
    /** 這一步之後又推進了幾毫秒（播放時倒數線照時間跑，見 show） */
    let shownDt = 0;
    /** 這一格畫的是哪一刻（牌譜時間戳）：這一步的時刻＋shownDt */
    let clock = 0;
    /** 這一格有會動的東西（紅框閃、轉圈）→ 下一格再畫一次 */
    let animate = false;
    let raf = null;
    let open = null;
    /** 牌堆剩牌的框開著沒（換步時跟著更新） */
    let deckOpen = false;
    const zone = (x, y, w, h, popup) => zones.push({ x, y, w, h, popup });

    /** 畫一格。ox/oy 是原點（0～1），flip 水平翻轉，angle 角度（度），gray 灰階。回 false＝沒有這張圖。 */
    function frame(key, name, x, y, opt) {
      const t = tex[key];
      if (!t) return false;
      const whole = name === undefined || name === null || name === "__BASE";
      const f =
        t.frames[whole ? "__BASE" : String(name)] ||
        (whole ? firstFrame(t) || wholeImage(t) : null);
      if (!f) return false;
      const img = t.images[f[0]];
      if (!img) return false;
      const o = opt || {};
      const [, cx, cy, cw, ch, tx, ty, rw, rh] = f;
      const ox = o.ox === undefined ? 0.5 : o.ox;
      const oy = o.oy === undefined ? 0.5 : o.oy;
      const sx = o.scale === undefined ? 1 : o.scale;
      ctx.save();
      ctx.globalAlpha = o.alpha === undefined ? 1 : o.alpha;
      if (o.gray) ctx.filter = "grayscale(1)";
      ctx.translate(x, y);
      if (o.angle) ctx.rotate((o.angle * Math.PI) / 180);
      ctx.scale(o.flip ? -sx : sx, sx);
      // 原點照「沒裁切的原尺寸」算（Phaser 的 displayOrigin 用 realWidth）
      // 翻面是在原框裡鏡像、原點不動（Phaser 的 batchSprite：x += -realWidth + displayOriginX*2）
      const dx = o.flip ? rw * ox - rw + tx : -rw * ox + tx;
      const dy = -rh * oy + ty;
      ctx.drawImage(img, cx, cy, cw, ch, dx, dy, cw, ch);
      ctx.restore();
      return true;
    }
    /** 沒有任何切法（早期快照沒存 __BASE）：整張第一個來源圖 */
    function wholeImage(t) {
      const img = t.images[0];
      return img
        ? [
            0,
            0,
            0,
            img.naturalWidth,
            img.naturalHeight,
            0,
            0,
            img.naturalWidth,
            img.naturalHeight,
            0,
          ]
        : null;
    }
    function firstFrame(t) {
      for (const k in t.frames) if (k !== "__BASE") return t.frames[k];
      return t.frames.__BASE || null;
    }
    function frameSize(key, name) {
      const t = tex[key];
      const f = t && t.frames[name === undefined ? "__BASE" : String(name)];
      return f ? { w: f[7], h: f[8] } : null;
    }

    /** 點陣字（statenum_1 這些），原點預設左上。沒有字形資料就退回一般字。 */
    function bitmapText(key, value, x, y, opt) {
      const t = tex[key];
      const o = opt || {};
      const bf = t && t.bitmapFont;
      const s = String(value);
      if (!bf || !bf.chars) {
        text(s, x, y, {
          family: "BradleyGratis",
          size: o.size || 12,
          stroke: o.tint ? 0 : 3,
          color: o.tint,
          ox: o.ox || 0,
          oy: o.oy || 0,
        });
        return;
      }
      const scale = (o.size || bf.size) / bf.size;
      let width = 0;
      for (const c of s) {
        const g = bf.chars[c.charCodeAt(0)];
        if (g) width += g.xAdvance * scale;
      }
      const base = t.frames[bf.frame || "__BASE"] || t.frames.__BASE;
      const img = t.images[base ? base[0] : 0];
      if (!img) return;
      // Phaser 的 setTint 是相乘；字形是白的，所以先畫到暫存畫布、再用 source-in 填色就一樣
      const lh = Math.ceil((bf.lineHeight || 16) * scale) + 4;
      const off = document.createElement("canvas");
      off.width = Math.ceil(width) + 4;
      off.height = lh;
      const g2 = off.getContext("2d");
      let cx = 0;
      for (const c of s) {
        const g = bf.chars[c.charCodeAt(0)];
        if (!g) continue;
        g2.drawImage(
          img,
          g.x,
          g.y,
          g.width,
          g.height,
          cx + g.xOffset * scale,
          g.yOffset * scale,
          g.width * scale,
          g.height * scale,
        );
        cx += g.xAdvance * scale;
      }
      if (o.tint) {
        g2.globalCompositeOperation = "source-in";
        g2.fillStyle = o.tint;
        g2.fillRect(0, 0, off.width, off.height);
      }
      ctx.drawImage(off, x - width * (o.ox || 0), y - (bf.lineHeight || 16) * scale * (o.oy || 0));
    }

    /**
     * 照 Phaser 3.87 的 Text 畫一行：框高＝「|MÉqgy」的上下緣＋描邊，框寬＝字寬＋描邊，
     * 原點（ox、oy，預設正中）照這個框算 —— 用 canvas 自己的 middle／center 會差一兩個像素。
     * `fit`：超過這個寬就照官方 fit_single 縮小。回傳框寬。
     */
    function text(value, x, y, o) {
      const s = String(value);
      const stroke = o.stroke || 0;
      ctx.save();
      ctx.font = cssFont(o.family, o.size);
      let w = ctx.measureText(s).width + stroke;
      if (o.fit && w >= o.fit) {
        ctx.font = cssFont(o.family, (o.size / w) * o.fit);
        w = ctx.measureText(s).width + stroke;
      }
      const m = ctx.measureText("|MÉqgy");
      const asc = m.actualBoundingBoxAscent;
      const h = asc + m.actualBoundingBoxDescent + stroke;
      const left = x - w * (o.ox === undefined ? 0.5 : o.ox) + stroke / 2;
      const base = y - h * (o.oy === undefined ? 0.5 : o.oy) + stroke / 2 + asc;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      if (stroke) {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = stroke;
        ctx.strokeStyle = "#000";
        ctx.strokeText(s, left, base);
      }
      ctx.fillStyle = o.color || "#fff";
      ctx.fillText(s, left, base);
      ctx.restore();
      return w;
    }
    function textWidth(s, family, size, stroke) {
      ctx.save();
      ctx.font = cssFont(family, size);
      const w = ctx.measureText(String(s)).width + stroke;
      ctx.restore();
      return w;
    }
    /** 目前 HP 的顏色（官方 set_hp）：滿血白、一半以上淡黃、其餘淡紅、0 深紅 */
    function hpColor(hp, max) {
      if (hp >= max) return "#ffffff";
      if (hp >= max / 2) return "#feffa2";
      return hp > 0 ? "#ffa1a1" : "#af1c1c";
    }
    /** 卡片與狀態欄放不下三位數，官方改畫「|」（BradleyGratis 裡那個字是 ∞） */
    const hpText = (hp) => (hp > 99 ? (hasFont("BradleyGratis") ? "|" : "∞") : String(hp));

    // ── 卡片 ──────────────────────────────────────────────────────────────

    /** 一張行動卡／事件卡／背面，中心在 (x,y)。 */
    function card(slot, x, y, faceUp) {
      if (!slot || !slot.card || !faceUp) {
        if (!frame("ActionCardImages", "back", x, y)) placeholder(x, y, "?");
        return;
      }
      const c = slot.card;
      const angle = slot.rotated ? 180 : 0;
      if (c.type === "event") {
        if (frame("EventCardImages", "event_" + c.index, x, y, { angle })) return;
      }
      ctx.save();
      ctx.translate(x, y);
      if (angle) ctx.rotate(Math.PI);
      const a = half(c, 1);
      const b = half(c, 2);
      if (!frame("ActionCardImages", "base", 0, 0)) placeholder(0, 0, "");
      // 沒有快照（沒有花色圖）時自己畫：半張塗花色的顏色＋寫「劍／槍／防／移／特」
      // （玩家 2026-12-19：「手牌要能看見數值類型，不要只有數字」）
      if (a && !frame("ActionCardImages", SUIT_FRAME[a.suit], 0, 0)) suitFallback(a.suit);
      if (b && !frame("ActionCardImages", SUIT_FRAME[b.suit], 0, 0, { angle: 180 })) {
        ctx.save();
        ctx.rotate(Math.PI);
        suitFallback(b.suit);
        ctx.restore();
      }
      const font = { family: "BradleyGratis", size: 31, stroke: 3 };
      if (a) text(a.value, -16, -26, font);
      if (b) {
        ctx.save();
        ctx.translate(16, 26);
        ctx.rotate(Math.PI);
        text(b.value, 0, 0, font);
        ctx.restore();
      }
      ctx.restore();
    }
    /** 上半張的花色（座標已經在卡片中心；下半張由呼叫端轉 180° 再叫）。 */
    function suitFallback(suit) {
      const s = SUIT_FALLBACK[suit];
      if (!s) return;
      ctx.save();
      ctx.fillStyle = s.color;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(-26, -40, 52, 40);
      ctx.restore();
      text(s.label, 13, -27, { family: "font_bold", size: 15, stroke: 3 });
    }
    function placeholder(x, y, label) {
      ctx.save();
      ctx.fillStyle = "rgba(30,30,40,.9)";
      ctx.strokeStyle = "#888";
      ctx.fillRect(x - 27, y - 41, 54, 82);
      ctx.strokeRect(x - 27, y - 41, 54, 82);
      ctx.restore();
      if (label) text(label, x, y, { family: "font_bold", size: 14 });
    }

    /** 官方出牌列的 x（949 的 card_submit 動畫）：置中、奇數張再右移半格。超過 8 張會蓋到兩側的字與手牌，疊起來。 */
    function playedX(n, i) {
      if (n > 8) return 140 + (480 / (n - 1)) * i;
      let x = 380 - 60 * Math.ceil(n / 2) + 60 * i + 30;
      if (n % 2 === 1) x += 30;
      return x;
    }

    function drawCards(st) {
      const me = st.sides[pov];
      const them = st.sides[opp];
      const live = (side) => side.cards.map((c, i) => (c ? { c, i } : null)).filter(Boolean);
      const myHand = live(me).filter((x) => !x.c.played);
      const myPlayed = live(me).filter((x) => x.c.played);
      const opHand = live(them).filter((x) => !x.c.played);
      const opPlayed = live(them).filter((x) => x.c.played);
      drawOpponentHand(
        opHand.map((x) => x.c),
        opPlayed.length > 0 ? playedX(opPlayed.length, opPlayed.length - 1) + 30 : 136,
      );
      opPlayed.forEach((x, k) => {
        const px = playedX(opPlayed.length, k);
        card(x.c, px, 130, x.c.card !== null);
        // 當時還蓋著的：事後才知道是什麼
        if (x.c.peek) text("蓋著", px, 176, { family: "font_bold", size: 11, stroke: 3 });
      });
      myPlayed.forEach((x, k) => card(x.c, playedX(myPlayed.length, k), 380, true));
      // 我方手牌：一頁 9 張（官方翻頁，這裡縮排擠進同一排）
      const step = myHand.length > 9 ? Math.max(28, 540 / myHand.length) : 60;
      myHand.forEach((x, k) => card(x.c, 202 + step * k, 512, true));
    }

    /** 一張縮小的牌 */
    function smallCard(slot, x, y, scale) {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      card(slot, 0, 0, true);
      ctx.restore();
    }

    /**
     * 對手手牌：官方蓋在右上角、只露出底邊；重播知道是什麼（`peek`），所以縮小排在下面一點，
     * 整張看得到。排不下就往右疊，每張露出左邊（朝上那一半的數字）。整場沒亮過的畫牌背。
     * @param from 左邊到哪裡為止是空的（場上的牌排在中間）
     */
    function drawOpponentHand(hand, from) {
      if (hand.length === 0) return;
      const room = (W - 8 - from - 33) / Math.max(1, hand.length - 1);
      const step = Math.max(14, Math.min(33, room));
      const x0 = W - 8 - 16 - step * (hand.length - 1);
      hand.forEach((c, k) => smallCard(c, x0 + step * k, 106, 0.6));
      const w = step * (hand.length - 1) + 33;
      zone(W - 8 - w, 80, w, 52, () => cardPanel(W - 8, 136, 1, 1, [[null, hand]]));
    }

    /**
     * 牌攤開的框：每組一行標題（可以沒有）＋一排排的牌。
     * @param x 靠左（ox 0）或靠右（ox 1）的那個邊
     */
    function cardPanel(x, y, ox, scale, groups) {
      const per = Math.floor(480 / (56 * scale));
      const cw = 56 * scale;
      const ch = 85 * scale;
      const list = groups.filter(([, cards]) => cards.length > 0);
      const font = { family: "font_bold", size: 13, ox: 0, oy: 0 };
      const w =
        12 +
        Math.max(
          ...list.map(([title, cards]) =>
            Math.max(
              Math.min(per, cards.length) * cw,
              title ? textWidth(title, font.family, font.size, 0) : 0,
            ),
          ),
        );
      const h = list.reduce(
        (n, [title, cards]) => n + (title ? 20 : 0) + Math.ceil(cards.length / per) * ch,
        10,
      );
      const L = x - w * ox;
      ctx.save();
      ctx.fillStyle = "rgba(20,22,28,.94)";
      ctx.strokeStyle = "#8a8f9c";
      ctx.fillRect(L, y, w, h);
      ctx.strokeRect(L + 0.5, y + 0.5, w - 1, h - 1);
      ctx.restore();
      let top = y + 6;
      for (const [title, cards] of list) {
        if (title) {
          text(title, L + 6, top, font);
          top += 20;
        }
        cards.forEach((c, k) =>
          smallCard(
            c,
            L + 6 + cw * ((k % per) + 0.5),
            top + ch * (Math.floor(k / per) + 0.5),
            scale,
          ),
        );
        top += Math.ceil(cards.length / per) * ch;
      }
      return { x: L, y, w, h };
    }

    /** 牌堆裡剩的牌（點左上角的牌堆開關）。照種類、數字排，一樣的排在一起。 */
    function drawDeckPanel(st) {
      const rest = st.deckRest;
      const suits = ["swd", "gun", "shi", "mov", "spe"];
      const order = (c) => {
        const a = half(c, 1);
        const b = half(c, 2);
        return a && b
          ? suits.indexOf(a.suit) * 1000 - a.value * 100 + suits.indexOf(b.suit) * 10 - b.value
          : 0;
      };
      const slots = (list) =>
        list
          .map((k) => replay.deck[k])
          .sort((a, b) => order(a) - order(b))
          .map((c) => ({ card: c, rotated: false }));
      const { x, y, w, h } = cardPanel(8, 84, 0, 0.7, [
        [`${rest.elsewhere > 0 ? "一定在牌堆" : "牌堆"} ${rest.sure.length} 張`, slots(rest.sure)],
        [
          `不確定 ${rest.maybe.length} 張（其中 ${rest.elsewhere} 張在對手手上）`,
          slots(rest.maybe),
        ],
      ]);
      // 蓋住底下那些說明框的位置
      zone(x, y, w, h, () => {});
    }

    // ── 角色 ──────────────────────────────────────────────────────────────

    function mainChara(side) {
      const cs = side.charas || [];
      return cs.find((c) => c && c.main) || cs[0] || null;
    }

    function standOrigin(chara) {
      const chars = tables.Characters;
      const sz = frameSize(chara + "_s", chara + "_s");
      const sc = chars && chars[chara] && chars[chara].standchara;
      return sz && typeof sc === "number" ? sc / sz.w : 0.5;
    }

    function drawStand(st) {
      const d = typeof st.distance === "number" ? st.distance : 1;
      const m = mainChara(st.sides[pov]);
      const o = mainChara(st.sides[opp]);
      if (o && o.chara)
        frame(o.chara + "_s", o.chara + "_s", 472 + 104 * d, 340, {
          ox: 1 - standOrigin(o.chara),
          oy: 0.5,
          flip: true,
        });
      if (m && m.chara)
        frame(m.chara + "_s", m.chara + "_s", 288 - 104 * d, 340, {
          ox: standOrigin(m.chara),
          oy: 0.5,
        });
    }

    /**
     * 角色狀態欄（官方 chara_status＋statenum_1 點陣字）：名字、LV／ATK／DEF、右邊 HP。
     * 我方主角不畫狀態欄（官方畫在左下的大張角色卡），其餘排在 252、420；對手主角在 84。
     * ⚠ 對手還沒亮相的角色（known: false）官方顯示 LV ? ATK ? DEF ? HP ?、沒有名字 ——
     * 重播一樣，否則就把當時看不到的東西畫出來了。
     */
    function drawStatus(side, y, main, mine) {
      const cs = (side.charas || []).filter(
        (c) => c && c.card_id !== null && c.card_id !== undefined,
      );
      const others = cs.filter((c) => c !== main);
      const slots = mine
        ? others.map((c, k) => [c, [252, 420][k]])
        : [main, ...others].filter(Boolean).map((c, k) => [c, [84, 252, 420][k]]);
      // 官方的角色狀態欄（底圖 168×32 置中）：LV／ATK／DEF 深灰點陣字在左下、HP 上限淺灰在右下
      // （三位數寫「?」），右上大數字是目前 HP，陣亡換第 1 格（骷髏），沒亮相蓋第 2 格
      slots.forEach(([c, x]) => {
        if (x === undefined) return;
        const hp = c.hp ?? 0;
        const hidden = !mine && c.known === false;
        const L = x - 84;
        const T = y - 16;
        const B = y + 16;
        const R = x + 84;
        frame("chara_status", hp <= 0 ? 1 : 0, x, y);
        bitmapText("statenum_1", c.level ?? 0, L + 21, B - 9, { tint: "#4c4c4c" });
        bitmapText("statenum_1", c.atk ?? 0, L + 64, B - 9, { tint: "#4c4c4c" });
        bitmapText("statenum_1", c.def ?? 0, L + 103, B - 9, { tint: "#4c4c4c" });
        const max = c.hp_max ?? 0;
        bitmapText("statenum_1", max < 100 ? max : "?", R - (max < 100 ? 8 : 9.5), B - 9, {
          ox: 0.5,
          tint: "#b4b4b6",
        });
        text(charaName(c.chara), L + 68, T + 11, {
          family: "font_bold",
          size: 15,
          color: "#4c4c4c",
        });
        if (hp > 0)
          text(hpText(hp), R - 14, T + 9, {
            family: "BradleyGratis",
            size: 28,
            color: hpColor(hp, max),
          });
        if (hidden) frame("chara_status", 2, x, y);
        else zone(L, T, 168, 32, () => charaPopup(c, x, mine ? T - 4 : B + 4, mine, true));
      });
    }

    /**
     * 狀態異常：官方的圖示（StateIcons）＋右邊剩幾回合。
     * ⚠ `turn` 有兩種：10 以下是剩幾回合；渦的是**到期時刻**（毫秒），只有角色卡上寫成剩餘的 分:秒，
     * 畫面中間那排不寫數字。
     */
    function stateIcon(s, x, y, now) {
      const turn = typeof s.turn === "number" ? s.turn : 0;
      let left = turn > 0 && turn < 10 ? String(turn) : "";
      if (turn >= 10 && now !== null) {
        const sec = Math.max(0, Math.floor((turn - now) / 1000));
        const p = (n) => String(n).padStart(2, "0");
        left = `${p(Math.floor(sec / 60))}:${p(sec % 60)}`;
      }
      if (!frame("StateIcons", s.type, x, y))
        text(stateName(s.type), x, y, { family: "font_bold", size: 11, stroke: 3 });
      if (left) bitmapText("state_font", left, x + 17, y, { oy: 0.5 });
      zone(x - 16, y - 10, 32, 20, () => captionPopup(stateClip(s.type) || s.type));
    }
    const statesOf = (c) => (c && Array.isArray(c.state) ? c.state : []);

    /** 雙方主角的狀態排在畫面中間：我方從 326 往左、對手從 434 往右 */
    function drawStates(st) {
      if (!STATE_PHASES.has(st.phase) || st.dice) return;
      statesOf(mainChara(st.sides[pov])).forEach((s, k) => stateIcon(s, 326 - 42 * k, 299, null));
      statesOf(mainChara(st.sides[opp])).forEach((s, k) => stateIcon(s, 434 + 42 * k, 299, null));
    }

    /** 被動技能（牌堆下面那排、對手在右邊鏡像）；發動中的是白字 */
    function drawPassives(st) {
      const P = tables.PassiveSkills;
      if (!Array.isArray(P)) return;
      for (const side of [pov, opp]) {
        const m = mainChara(st.sides[side]);
        if (!m || !Array.isArray(m.passive) || (side === opp && m.known === false)) continue;
        const mine = side === pov;
        const lit = (st.litPassives && st.litPassives[side]) || [];
        m.passive.forEach((id, k) => {
          const p = P.find((q) => q && q.id === id);
          if (!p) return;
          const on = lit.includes(id);
          const x = mine ? 64 : 696;
          const y = 144 + 26 * k;
          frame("skill_passive", on ? 1 : 0, x, y, { flip: !mine });
          text(p["name_" + LANG] || "", mine ? x - 42 : x + 42, y + 2, {
            family: "font_heavy",
            size: 13,
            stroke: 2,
            color: on ? "#ffffff" : "#bdbdbd",
            ox: mine ? 0 : 1,
            oy: 1,
          });
          zone(mine ? 0 : W - 128, y - 13, 128, 26, () => captionPopup(passiveInfo(p)));
        });
      }
    }

    const LANG = (replay.meta && replay.meta.lang) || "tcn";

    /** 狀態說明：第一行「[中毒]」、後面是效果（當時版本的文字） */
    function stateClip(type) {
      const S = tables.State;
      const base = String(type || "").replace(/[0-9]+$/, "");
      const e = S && (S[type] || S[base]);
      const clip = e && e[LANG + "_clip"];
      return typeof clip === "string" ? clip : "";
    }
    function stateName(type) {
      const clip = stateClip(type);
      if (clip.charAt(0) === "[") {
        const end = clip.indexOf("]");
        if (end > 1) return clip.slice(1, end);
      }
      return type || "?";
    }

    function charaName(chara) {
      const C = tables.Characters;
      const n = C && chara && C[chara] && C[chara]["name_" + LANG];
      return typeof n === "string" ? n : chara || "";
    }

    /** 被動的說明：「|」前面是效果、後面是故事 */
    const passiveInfo = (p) => String(p["info_" + LANG] || "").split("|")[0];

    function featOf(id) {
      const F = tables.Feats;
      return Array.isArray(F) ? F.find((f) => f && f.id === id) || null : null;
    }

    /**
     * 技能列（官方 skill_base）：我方 y=452、對手 y=44，名字照當時版本的 Feats 表。
     * `lit`（skillbase 事件：條件湊齊的技能圖名）裡的換亮底、黃字；對手的伺服器不送。
     */
    function drawSkills(side, y, xs, hidden, lit) {
      const m = mainChara(side);
      if (!m || !Array.isArray(m.skill)) return;
      m.skill.forEach((id, k) => {
        const x = xs[k];
        if (x === undefined) return;
        const f = hidden ? null : featOf(id);
        const on = f !== null && lit.some((s) => String(s).includes(f.effect_image));
        frame("skill_base", on ? (String(f.texture).endsWith("_ex") ? 2 : 1) : 0, x, y);
        if (f === null) return;
        frame("skill_base_label", f.phase, x - 73, y + 11, { ox: 0, oy: 1 });
        text(f["name_" + LANG] || "", x + 4, y, {
          family: "font_heavy",
          size: 15,
          fit: 140,
          color: on ? "#ffff2f" : "#ffffff",
        });
        const mine = y > H / 2;
        zone(x - 74, y - 12, 148, 24, () => skillPopup(f, x, mine ? 440 : 56, mine));
      });
    }

    /** 我方主角的大張角色卡（左下） */
    function drawMainCard(st) {
      const m = mainChara(st.sides[pov]);
      if (!m || !m.filename) return;
      zone(0, 440, 168, 240, () => charaPopup(m, 256, 676, true, false));
      charaCard(m, 84, 560, st.t);
    }

    /** 一張角色卡的正面，中心在 (X,Y)：CharaCardImages 的格名＝CharaCards.filename */
    function charaCard(m, X, Y, now) {
      const sz = frameSize("CharaCardImages", m.filename);
      const hp = m.hp ?? 0;
      const def = Array.isArray(tables.CharaCards)
        ? tables.CharaCards.find((c) => c && c.id === m.card_id)
        : null;
      if (sz) {
        frame("CharaCardImages", m.filename, X, Y, { scale: Math.min(168 / sz.w, 240 / sz.h) });
      } else {
        // 這場沒存到這張卡面：數值照樣看得到
        ctx.save();
        ctx.fillStyle = "#2a2c30";
        ctx.fillRect(X - 84, Y - 120, 168, 240);
        ctx.restore();
      }
      // 名字放不下時靠左、縮小
      const name = { family: "font_bold", size: 13, stroke: 4 };
      if (textWidth(charaName(m.chara), name.family, name.size, name.stroke) > 96)
        text(charaName(m.chara), X - 40, Y - 104, { ...name, ox: 0, fit: 122 });
      else text(charaName(m.chara), X + 8, Y - 104, name);
      const num = { family: "BradleyGratis", size: 25, stroke: 3 };
      text(m.level ?? "", X - 56, Y - 96, num);
      text(hpText(hp), X - 52, Y + 104, { ...num, color: hpColor(hp, m.hp_max ?? hp) });
      text(m.atk ?? 0, X + 2, Y + 104, num);
      text(m.def ?? 0, X + 62, Y + 104, num);
      // 升級進度條看玩家有幾張，牌譜裡沒有，還能升級的一律畫空的那格
      const canLevel = def && def.rarity < 5 && def.level < 5;
      frame(
        "CharaCardLevelImages",
        canLevel ? `level_guage_${def.level}_0` : "level_guage_5",
        X,
        Y,
      );
      const stars = def && Array.isArray(def.slot) ? [...def.slot].reverse() : [];
      stars
        .filter((s) => s !== 7)
        .forEach((s, k) => frame("card_star", s, X + 82 - 11 * k, Y - 90, { ox: 1 }));
      const reach = { 0: "short", 1: "long" };
      const weapon = (list, x) =>
        (Array.isArray(list) ? list : []).forEach((w, k) =>
          frame("weapon_font", `${reach[w.distance] || "all"}_${w.value}`, x, Y + 116 - 9 * k, {
            ox: 1,
            oy: 1,
          }),
        );
      weapon(m.weapon && m.weapon.atk, X + 20);
      weapon(m.weapon && m.weapon.def, X + 81);
      if (hp <= 0) {
        ctx.save();
        ctx.fillStyle = "rgba(0,0,0,.5)";
        ctx.fillRect(X - 84, Y - 120, 168, 240);
        ctx.restore();
      }
      statesOf(m).forEach((s, k) => stateIcon(s, X - 51, Y - 66 + 22 * k, now));
    }

    // ── 滑鼠移上去的說明 ──────────────────────────────────────────────────

    /** 照寬度折行：英數連著走，其餘一字一斷 */
    function wrap(value, width, family, size) {
      ctx.save();
      ctx.font = cssFont(family, size);
      const out = [];
      for (const para of String(value).split("\n")) {
        let line = "";
        for (const w of para.match(/[A-Za-z0-9+\-.%]+|[^]/gu) || []) {
          if (line !== "" && ctx.measureText(line + w).width > width) {
            // 句號、逗號不放在行首：前一個字跟著下來
            const keep = /^[。，、」｣）)：；！？]$/.test(w) ? line.length - 1 : line.length;
            out.push(line.slice(0, keep));
            line = line.slice(keep);
          }
          if (line !== "" || w !== " ") line += w;
        }
        out.push(line);
      }
      ctx.restore();
      return out;
    }
    const LINE = 16;
    const LIGHT = { family: "font_light", size: 12, ox: 0, oy: 0 };
    const BOLD = { family: "font_bold", size: 12, ox: 0, oy: 0 };

    /**
     * 技能條的說明框（官方 87950）：[條件] 階段／距離／卡片、橫線、[效果]。寬 148、半透明黑底；
     * 我方的往上長、對手的往下長。
     */
    function skillPopup(f, cx, edge, up) {
      const B = tables.BattleUITexts || {};
      const of = (list, i) => (Array.isArray(list) && list[i]) || "";
      const comma = [B.distance_join || "", "#fff"];
      const join = (parts) => parts.flatMap((p, i) => (i > 0 ? [comma, p] : [p]));
      const kind = (t) => [of(B.condition_card, t), COND_COLOR[t]];
      const far = Array.isArray(f.distance) ? f.distance : [];
      const range =
        far.length === 3
          ? [[of(B.condition_range, 3), "#fff"]]
          : [
              ...join(far.map((d) => [of(B.condition_range, d), COND_COLOR[d === 0 ? 0 : 1]])),
              [of(B.condition_range, 4), "#fff"],
            ];
      const need = (Array.isArray(f.require) ? f.require : []).map((q, i, all) => [
        ...(Array.isArray(q.type)
          ? [["[", "#fff"], ...join(q.type.map(kind)), ["]", "#fff"]]
          : [kind(Number(q.type))]),
        [
          (q.num === 1 ? "" : of(B.condition_card, 6)) +
            q.quantity +
            of(B.condition_card, { 0: 7, 1: 9, 2: 8 }[q.num]) +
            (i < all.length - 1 ? B.card_join || "" : ""),
          "#fff",
        ],
      ]);
      const label = String(B.condition_label || "").split("\n");
      const rows = [
        [label[0], [[of(B.condition_phase, f.phase), COND_COLOR[[0, 2, 3][f.phase]]]]],
        [label[1], range],
        ...need.map((n, i) => [i === 0 ? label[2] : "", n]),
      ];
      const effect = wrap(f["caption_" + LANG] || "", 144, "font_light", 12);
      const h = LINE * (rows.length + effect.length + 2) + 7;
      const L = cx - 74;
      let y = up ? edge - h : edge;
      ctx.save();
      ctx.fillStyle = "rgba(0,0,0,.8)";
      ctx.fillRect(L, y - 2, 148, h + 4);
      ctx.restore();
      text(B.condition_name || "", L + 2, y, BOLD);
      y += LINE;
      for (const [name, parts] of rows) {
        if (name) text(name + "：", L + 2, y, LIGHT);
        let x = L + 40;
        for (const [t, color] of parts) if (t) x += text(t, x, y, { ...LIGHT, color });
        y += LINE;
      }
      ctx.save();
      ctx.fillStyle = "#fff";
      ctx.fillRect(L + 4, y + 2, 140, 1);
      ctx.restore();
      y += 7;
      text(B.condition_effect || "", L + 2, y, { ...BOLD, color: COND_COLOR[6] });
      for (const line of effect) text(line, L + 2, (y += LINE), { ...LIGHT, color: COND_COLOR[6] });
    }

    /** 狀態與被動的說明框（官方 caption_bg）：出現在滑鼠右上方，出界就推回來 */
    function captionPopup(value) {
      const lines = wrap(value, 214, "font_light", 12);
      if (lines.join("") === "") return;
      const w = Math.max(...lines.map((s) => textWidth(s, "font_bold", 12, 0))) + 12;
      const h = lines.length * LINE + 12;
      const x = Math.max(0, Math.min(pointer.x + 2, W - w - 2));
      const y = Math.max(0, Math.min(pointer.y - h - 4, H - h - 2));
      nineSlice("caption_bg", x, y, w, h, 11);
      lines.forEach((s, i) =>
        text(s, x + 6, y + 6 + i * LINE, i === 0 && s.charAt(0) === "[" ? BOLD : LIGHT),
      );
    }
    function nineSlice(key, x, y, w, h, c) {
      const t = tex[key];
      const f = t && (t.frames.__BASE || firstFrame(t) || wholeImage(t));
      const img = f && t.images[f[0]];
      if (!img) {
        ctx.save();
        ctx.fillStyle = "rgba(0,0,0,.85)";
        ctx.fillRect(x, y, w, h);
        ctx.restore();
        return;
      }
      const cut = (from, size, src) => [
        [from, c, 0, c],
        [from + c, size - 2 * c, c, src - 2 * c],
        [from + size - c, c, src - c, c],
      ];
      for (const [dx, dw, sx, sw] of cut(x, w, f[3]))
        for (const [dy, dh, sy, sh] of cut(y, h, f[4]))
          if (dw > 0 && dh > 0) ctx.drawImage(img, f[1] + sx, f[2] + sy, sw, sh, dx, dy, dw, dh);
    }

    /**
     * 角色的整張卡＋每個技能的說明。官方要點開、再翻到背面一個一個看，這裡一次攤開：
     * 技能橫幅（階段、距離、要的牌都畫在上面）用官方卡背那一張。
     * @param edge 我方（up）是底邊、對手是頂邊
     * @param face 要不要畫卡面（左下角那張已經看得到，只補說明）
     */
    function charaPopup(c, cx, edge, up, face) {
      const PW = 168;
      const items = [];
      const add = (name, color, body, banner) => {
        const lines = wrap(body, PW - 12, "font_light", 12);
        // 被動沒有條件圖示，標題列矮一點
        const head = banner === null ? 18 : 28;
        items.push({ name, color, lines, banner, head, h: head + 4 + lines.length * LINE + 6 });
      };
      for (const id of Array.isArray(c.skill) ? c.skill : []) {
        const f = featOf(id);
        if (f === null) continue;
        const ex = String(f.texture).endsWith("_ex");
        add(f["name_" + LANG], ex ? "#ffc46b" : "#ffffff", f["caption_" + LANG] || "", f.texture);
      }
      for (const id of Array.isArray(c.passive) ? c.passive : []) {
        const p = (Array.isArray(tables.PassiveSkills) ? tables.PassiveSkills : []).find(
          (q) => q && q.id === id,
        );
        if (p) add(p["name_" + LANG], "#cfcfcf", passiveInfo(p), null);
      }
      // 一欄放不下就換下一欄
      const cols = [];
      for (const it of items) {
        const last = cols[cols.length - 1];
        if (last && last.h + it.h <= 480) {
          last.items.push(it);
          last.h += it.h;
        } else cols.push({ items: [it], h: it.h });
      }
      const w = (face ? PW + 4 : 0) + cols.length * (PW + 4) - 4;
      let x = Math.max(4, Math.min(cx - PW / 2, W - 4 - w));
      if (face) {
        charaCard(c, x + PW / 2, up ? edge - 120 : edge + 120, null);
        x += PW + 4;
      }
      for (const col of cols) {
        const h = col.h + 5;
        const top = up ? edge - h : edge;
        ctx.save();
        ctx.fillStyle = "rgba(34,36,40,.95)";
        ctx.strokeStyle = "#000";
        ctx.fillRect(x, top, PW, h);
        ctx.strokeRect(x + 0.5, top + 0.5, PW - 1, h - 1);
        ctx.restore();
        let y = top + 5;
        for (const it of col.items) {
          if (
            it.banner === null ||
            !frame("CharaCardBackImages", it.banner + "_out", x + 5, y, { ox: 0, oy: 0 })
          ) {
            ctx.save();
            ctx.fillStyle = "#1c1e21";
            ctx.fillRect(x + 5, y, PW - 10, it.head);
            ctx.restore();
          }
          text(it.name || "", x + 8, y + 9, { ...BOLD, oy: 0.5, color: it.color, fit: PW - 16 });
          it.lines.forEach((s, i) => text(s, x + 6, y + it.head + 4 + i * LINE, LIGHT));
          y += it.h;
        }
        x += PW + 4;
      }
    }

    function drawLife(st) {
      const m = mainChara(st.sides[pov]);
      const o = mainChara(st.sides[opp]);
      ctx.save();
      ctx.fillStyle = "#fe0000";
      if (m && m.hp_max) ctx.fillRect(0, 436, (354 * Math.max(0, m.hp)) / m.hp_max, 3);
      if (o && o.hp_max) {
        const w = (354 * Math.max(0, o.hp)) / o.hp_max;
        ctx.fillRect(760 - w, 436, w, 3);
      }
      ctx.restore();
      // 大字是目前 HP、小字是「/上限」。我方的大字靠右對齊在「0～上限裡最寬的那個數」的右緣
      const big = { family: "BradleyGratis", size: 34, stroke: 3, ox: 1, oy: 1 };
      const small = { family: "BradleyGratis", size: 20, stroke: 3, oy: 1 };
      if (m) {
        let widest = 0;
        for (let i = 0; i <= (m.hp_max ?? 0); i++)
          widest = Math.max(widest, textWidth(i, big.family, big.size, big.stroke));
        const x = 12 + widest;
        text(m.hp ?? 0, x, 434, big);
        const slash = text("/", x, 431, { ...small, ox: 0 });
        text(m.hp_max ?? 0, x + slash - 1, 431, { ...small, ox: 0 });
      }
      if (o) {
        const x = 749 - text(o.hp_max ?? 0, 748, 431, { ...small, ox: 1 });
        const slash = text("/", x, 431, { ...small, ox: 1 });
        text(o.hp ?? 0, x - slash, 434, big);
      }
    }

    // ── 畫一步 ────────────────────────────────────────────────────────────

    /** 場地（官方的背景類別）：白底、雲、背景圖由下往上疊；雲在官方會飄，這裡停在起點 */
    function drawStage(stage) {
      const at = { ox: 0, oy: 0 };
      const cloudy = stage === "000" || stage === "010" || stage === "002";
      if (stage === "009") {
        const drawn = frame("bg009_base", undefined, 0, 0, at);
        frame("cloud2", undefined, 0, 0, at);
        return frame("bg009_over", undefined, 0, 0, at) || drawn;
      }
      if (cloudy) frame("cloud1", undefined, 0, 0, at);
      if (stage === "014") return frame("bg014", 0, 0, 0, at);
      if (stage !== "000" && stage !== "010") return frame("bg" + stage, undefined, 0, 0, at);
      const drawn = frame("bg000", undefined, 0, 0, at);
      for (const x of [120, 304, 456, 640]) {
        frame("bg000_light", "effect", x - 1, 258 - 35, { alpha: 0.5 });
        frame("bg000_light", "base", x, 258);
      }
      return drawn;
    }

    function drawBackground(st) {
      const stage = replay.meta && replay.meta.stage;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, W, H);
      if (!stage || !drawStage(stage)) {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
      }
      drawStand(st);
      frame("GameUIImages", "top", 0, 0, { ox: 0, oy: 0 });
      frame("GameUIImages", "bottom", 0, 680, { ox: 0, oy: 1 });
      frame("life_base", undefined, 0, 440, { ox: 0, oy: 1 });
    }

    /**
     * 每個階段自己的那一條（官方 DrawPhaseA／MovePhaseA／AttackPhaseA／DefensePhaseA 場景）：
     * 半透明底圖、輪到的那一邊的臉、「ATTACK PHASE」、出牌倒數。對手在動時底圖是灰的。
     */
    function drawPhase(st) {
      if (!STATE_PHASES.has(st.phase) || st.dice) return;
      const move = st.phase === "MovePhaseA";
      const attack = st.phase === "AttackPhaseA";
      const fight = attack || st.phase === "DefensePhaseA";
      const mine = attack !== st.answering;
      const reach = st.distance === 0 ? "short" : typeof st.distance === "number" ? "long" : "mix";
      const strip = attack
        ? "phase_attack_" + reach
        : { DrawPhaseA: "phase_draw", MovePhaseA: "phase_move" }[st.phase] || "phase_defense";
      // 官方這條是 26 格的動畫，停在箭頭看得最清楚的那格
      frame(strip, fight ? 12 : undefined, 380, 310, { oy: 1, alpha: 0.42, gray: fight && !mine });
      const face = (side, left) => {
        const c = mainChara(side);
        const key = c && c.chara ? c.chara + "_f" : "";
        const named = tex[key] && tex[key].frames[key] ? key : undefined;
        if (key) frame(key, named, left ? 0 : W, 230, { ox: left ? 0 : 1, oy: 0, flip: !left });
      };
      if (move || (fight && mine)) face(st.sides[pov], true);
      if (move || (fight && !mine)) face(st.sides[opp], false);
      const label = move ? "move" : attack ? "attack" : fight ? "defense" : "draw";
      frame("PhaseLabelImages", label, 380, 310, { oy: 1 });
      if (st.timer) drawTimer(st, move ? 324 : 326);
      if (move) drawMove(st);
    }

    /** 這一刻倒數還剩幾毫秒（`clock` 是兩步之間推進到的時刻） */
    function timerLeft(st) {
      const { left: from, at, on, stopAt } = st.timer;
      // 推到伺服器停倒數的那一刻就停（有人按了 OK），不跑過頭
      const upto = typeof stopAt === "number" ? Math.min(clock, stopAt) : clock;
      return on ? from - (upto - at) : from;
    }
    /** 這一刻倒數還在走（還沒人按、沒暫停） */
    function timerRunning(st) {
      const t = st.timer;
      return !!t && t.on && !(typeof t.stopAt === "number" && clock >= t.stopAt);
    }

    /**
     * 出牌倒數（官方 66299）：左右兩條往中間縮，顏色從藍到紅。
     * 過了 20 秒紅色底框開始閃（官方：delay 20000、800ms Power1 yoyo、一直重複）；
     * 燒到底（時間到還有人沒按）紅框亮著不閃 —— 官方在那一刻收掉倒數，這是播放器加的。
     */
    function drawTimer(st, y) {
      const raw = timerLeft(st);
      const left = Math.max(0, raw);
      frame("phase_timer_base", undefined, 380, y);
      if (raw <= 0 || burnedNow(st).length > 0) frame("phase_timer_base_red", undefined, 380, y);
      else if (timerRunning(st) && 30000 - left >= 20000) {
        const p = (performance.now() % 1600) / 800;
        const k = p < 1 ? p : 2 - p;
        frame("phase_timer_base_red", undefined, 380, y, { alpha: 1 - (1 - k) * (1 - k) });
        animate = true;
      }
      const w = 353 * Math.min(1, left / 30000);
      ctx.save();
      ctx.fillStyle = `hsl(${Math.trunc((left / 30000) * 240)}, 100%, 50%)`;
      ctx.fillRect(355 - w, y - 14, w, 2);
      ctx.fillRect(405, y - 14, w, 2);
      ctx.restore();
      const digits = left >= 10000 || left <= 0 ? 0 : left >= 1000 ? 1 : 2;
      const n = (Math.trunc((left / 1000) * 10 ** digits) / 10 ** digits).toFixed(digits);
      bitmapText("statenum_1", n, 379, y - 3.5, { ox: 0.5, oy: 0.5 });
    }

    /** 移動階段：四個選項（剩一人時沒有換角），結算後雙方的箭頭＝移動值 */
    function drawMove(st) {
      const me = st.sides[pov];
      const them = st.sides[opp];
      const team = me.charas.filter((c) => c && c.hp > 0).length;
      const picks =
        team < 2
          ? { back: 324, stay: 380, front: 436 }
          : { back: 296, stay: 352, change: 408, front: 464 };
      for (const [dir, x] of Object.entries(picks))
        frame("MoveSelectImages", `${dir}_${me.moveDir === dir ? "down" : "out"}`, x, 259);
      for (let i = 0; i < Math.abs(me.movePower ?? 0); i++)
        frame("move_arrow", undefined, 240 - 23 * i, 259, { ox: 1, flip: me.moveDir === "back" });
      for (let i = 0; i < Math.abs(them.movePower ?? 0); i++)
        frame("move_arrow", undefined, 520 + 23 * i, 259, {
          ox: 0,
          flip: them.moveDir === "front",
        });
    }

    function drawMiddle(st) {
      const d = typeof st.distance === "number" ? st.distance : null;
      if (d !== null && RANGE[d]) {
        if (!frame("range_" + RANGE[d], RANGE[d] + "-62", 380, 190)) {
          frame("range_" + RANGE[d], undefined, 380, 190);
        }
        frame("RangeLetters", RANGE[d], 380, 200);
      }
      const pf = phaseFrame(st);
      if (pf !== undefined) frame("phase_image", pf, 380, 66);
      text(st.turn, 700, 65, { family: "BradleyGratis", size: 32, stroke: 3 });
      // 對手名字（渦那個位置是剩餘時間，牌譜裡沒有）
      const rule = replay.meta && replay.meta.rule;
      const info = replay.meta && replay.meta.players && replay.meta.players[opp];
      if (rule !== "raid" && info && info.name)
        text(info.name, 676, 44, { family: "font_heavy", size: 15 });
      // 牌堆：疊多高照剩幾張
      if (st.deckLeft > 0 && !frame("deck_sheet", "deck-" + st.deckLeft, 3, 54, { ox: 0, oy: 0 }))
        frame("deck_sheet", "deck-32", 3, 54, { ox: 0, oy: 0 });
      text(st.deckLeft, 76, 65, { family: "BradleyGratis", size: 28, stroke: 3 });
      drawPhase(st);
      drawThink(st);
      // 攻防值（擲骰時讓給骰子那塊）
      const me = st.sides[pov];
      const them = st.sides[opp];
      const attacking = st.phase === "AttackPhaseA";
      if (!st.dice && (attacking || st.phase === "DefensePhaseA")) {
        const num = { size: 45, ox: 0.5, oy: 0.5 };
        bitmapText("num_btl_p", (attacking ? me.attack : me.defense) ?? 0, 220, 259, num);
        bitmapText("num_btl_p2", (attacking ? them.defense : them.attack) ?? 0, 540, 259, num);
      }
      // 沒有版本快照時（沒有箭頭圖）用字寫
      if (st.phase === "MovePhaseA" && !tex.move_arrow && (me.moveDir || them.moveDir)) {
        const dn = { front: "前進", back: "後退", stay: "待機", change: "換角" };
        const font = { family: "font_heavy", size: 15, stroke: 3 };
        if (me.moveDir)
          text(`${dn[me.moveDir] || me.moveDir} ${me.movePower ?? ""}`, 240, 262, font);
        if (them.moveDir)
          text(`${dn[them.moveDir] || them.moveDir} ${them.movePower ?? ""}`, 520, 262, font);
      }
      if (st.dice) drawDice(st);
    }

    /** 剛燒線的（時間到才停下的那幾秒），`who` 的清單 */
    function burnedNow(st) {
      if (!st.think) return [];
      const out = [];
      for (const who of ["me", "opponent"])
        for (const t of Object.values(st.think[who] || {}))
          if (t && t.timeout && clock - t.at >= 0 && clock - t.at < BURN_MS) out.push(who);
      return out;
    }

    /**
     * 想很久的人頭上放官方的 think_icon（換角等對方時那個轉圈箭頭＋「Thinking Time」，官方
     * 987.js：站姿立繪 y-20、我方 2.5 秒一圈、對手 3 秒）：想超過 25 秒開始轉；燒線那幾秒停住，
     * 底下寫「燒線」。
     */
    function drawThinkIcons(st) {
      const d = typeof st.distance === "number" ? st.distance : 1;
      const spot = { me: 288 - 104 * d, opponent: 472 + 104 * d };
      const burned = burnedNow(st);
      const thinking = (st.thinking || []).filter((x) => clock < x.until).map((x) => x.who);
      const slow = timerRunning(st) && 30000 - timerLeft(st) >= 25000;
      for (const who of ["me", "opponent"]) {
        const x = spot[who];
        if (burned.includes(who)) {
          frame("think_icon", "arrow", x, 320);
          frame("think_icon", "text", x, 320);
          const on = performance.now() % 600 < 400;
          text("燒線", x, 400, {
            family: "font_heavy",
            size: 30,
            stroke: 4,
            ox: 0.5,
            color: on ? "#ff3b2f" : "#ffb347",
          });
          animate = true;
        } else if (slow && thinking.includes(who)) {
          const period = who === "me" ? 2500 : 3000;
          frame("think_icon", "arrow", x, 320, {
            angle: -((performance.now() % period) / period) * 360,
          });
          frame("think_icon", "text", x, 320);
          animate = true;
        }
      }
    }

    /** 這回合雙方每一手按 OK 花幾秒：我方在左、對手在右（官方沒有這塊，選了場地兩側的空處） */
    function drawThink(st) {
      drawThinkIcons(st);
      if (!st.think) return;
      const side = (seat, now, x, ox) => {
        const phases = [
          ["移動", now.move],
          ["攻擊", now.attack],
          ["防禦", now.defense],
        ].filter(([, t]) => t);
        if (phases.length === 0) return;
        const font = { family: "font_bold", size: 13, stroke: 3, ox };
        // 讓開對手手牌（到 y=132）與被動技能（一條 26）
        const m = mainChara(st.sides[seat]);
        const top = 141 + 26 * (m && Array.isArray(m.passive) ? m.passive.length : 0);
        text("思考時間", x, top, { ...font, size: 11, color: "#ccc" });
        phases.forEach(([label, t], i) => {
          const sec = (t.ms / 1000).toFixed(1);
          const said = t.timeout
            ? "燒線"
            : t.exact
              ? `${sec} 秒`
              : t.ms > 0
                ? `≥${sec} 秒`
                : "比你早";
          // 20 秒起橘（官方紅框開始閃的時候）、25 秒起紅、燒線紅
          const color =
            t.timeout || (t.exact && t.ms >= 25000)
              ? "#ff5a4a"
              : t.exact && t.ms >= 20000
                ? "#ffb347"
                : "#fff";
          text(`${label} ${said}${t.first === true ? "・先" : ""}`, x, top + 18 + i * 18, {
            ...font,
            color,
          });
        });
      };
      side(pov, st.think.me, 12, 0);
      side(opp, st.think.opponent, 748, 1);
    }

    function drawDice(st) {
      const d = st.dice;
      const atkSide = st.atkValue ? st.atkValue.side : null;
      const atkMine = atkSide === pov;
      const row = (arr, y, good) => {
        const n = arr.length;
        const size = n > 20 ? 10 : 14;
        const x0 = 380 - (n * (size + 2)) / 2;
        arr.forEach((v, i) => {
          ctx.save();
          ctx.fillStyle = v === 1 ? good : "rgba(255,255,255,.25)";
          ctx.fillRect(x0 + i * (size + 2), y, size, size);
          ctx.restore();
        });
      };
      ctx.save();
      ctx.fillStyle = "rgba(0,0,0,.55)";
      ctx.fillRect(140, 222, 480, 70);
      ctx.restore();
      row(d.atkArr || [], 232, "#ffcf4a");
      row(d.defArr || [], 262, "#7fd0ff");
      const font = { family: "font_bold", size: 13, stroke: 3 };
      text(`攻 ${d.atkSuc}`, 150, 239, { ...font, ox: 0 });
      text(`防 ${d.defSuc}`, 150, 269, { ...font, ox: 0 });
      text(atkMine ? "我方攻擊" : "對手攻擊", 610, 239, { ...font, ox: 1 });
    }

    function drawLog(i) {
      const steps = replay.steps;
      const lines = [];
      for (let k = i; k >= 0 && lines.length < 5; k--) lines.unshift(steps[k].text);
      ctx.save();
      ctx.beginPath();
      ctx.rect(168, 560, 336, 88);
      ctx.clip();
      lines.forEach((s, k) =>
        text(s, 168, 570 + k * 17, {
          family: "font_light",
          size: 12,
          color: k === lines.length - 1 ? "#fff" : "#bbb",
          ox: 0,
        }),
      );
      ctx.restore();
    }

    /**
     * 畫第 i 步。`dt`：這一步之後又過了幾毫秒（牌譜時間）—— 播放時兩步之間一直往前推，倒數線就
     * 跟真的遊戲一樣跑；只影響倒數與「想很久」的特效，其他照這一步。
     */
    function show(i, dt) {
      const step = replay.steps[Math.max(0, Math.min(i, replay.steps.length - 1))];
      if (!step) return;
      const st = step.state;
      shown = i;
      shownDt = dt || 0;
      clock = st.t + shownDt;
      animate = false;
      if (raf !== null) cancelAnimationFrame(raf);
      raf = null;
      zones = [];
      const hidden = mainChara(st.sides[opp])?.known === false;
      // 思源宋體照語言換字形；遊戲頁面是 lang="en"，跟著它才是同一套字形
      if (hasFont("font_bold")) canvas.lang = "en";
      ctx.setTransform(res, 0, 0, res, 0, 0);
      drawBackground(st);
      drawMainCard(st);
      drawLife(st);
      drawSkills(st.sides[pov], 452, [242, 390, 538, 686], false, st.litSkills || []);
      drawSkills(st.sides[opp], 44, [518, 370, 222, 74], hidden, []);
      drawStatus(st.sides[pov], 664, mainChara(st.sides[pov]), true);
      drawStatus(st.sides[opp], 16, mainChara(st.sides[opp]), false);
      drawMiddle(st);
      drawPassives(st);
      drawStates(st);
      drawCards(st);
      drawLog(replay.steps.indexOf(step));
      if (replay.deck && st.deckRest) {
        if (deckOpen) drawDeckPanel(st);
        zone(DECK.x, DECK.y, DECK.w, DECK.h, () => deckOpen || captionPopup("點一下看牌堆剩的牌"));
      }
      open = at(zones, pointer);
      if (open) {
        // 說明框裡的角色卡也會登記狀態圖示的位置，那些不算
        const base = zones;
        zones = [];
        open.popup();
        zones = base;
      }
      if (animate && typeof requestAnimationFrame === "function")
        raf = requestAnimationFrame(() => {
          raf = null;
          show(shown, shownDt);
        });
    }

    function at(list, p) {
      if (!p) return null;
      for (let k = list.length - 1; k >= 0; k--) {
        const z = list[k];
        if (p.x >= z.x && p.x < z.x + z.w && p.y >= z.y && p.y < z.y + z.h) return z;
      }
      return null;
    }

    /** 滑鼠在畫布的哪裡（760×680 座標；離開給 null）。換了地方才重畫。回傳那裡有沒有說明。 */
    function hover(p) {
      pointer = p;
      const z = at(zones, p);
      const same = (a, b) =>
        a === b || (a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
      if (!same(z, open)) show(shown, shownDt);
      return open !== null;
    }

    /** 點左上角的牌堆：打開剩牌；開著時點哪裡都是收起來。回傳這一下有沒有用掉。 */
    function click(p) {
      const onDeck = at([DECK], p) !== null;
      if (!deckOpen && !(onDeck && replay.deck)) return false;
      deckOpen = !deckOpen;
      pointer = p;
      show(shown, shownDt);
      return true;
    }

    return { show, hover, click, size: { w: W, h: H } };
  }

  /**
   * 滑鼠：移到角色、技能、狀態上顯示卡面與說明，點牌堆看剩牌。一個畫布接一次；`get` 回目前的
   * 播放器（換牌譜會換一個，還沒好給 null）。
   * ⚠ 畫布自己還有別的點擊動作時要在這之後才接，牌堆用掉的那一下才擋得住。
   */
  function bindHover(canvas, get) {
    const cursor = canvas.style.cursor;
    const move = (p) => {
      const v = get();
      canvas.style.cursor = v && v.hover(p) ? "help" : cursor;
    };
    const where = (e) => {
      // 畫布可能照比例縮在框裡（object-fit: contain），兩邊留白要扣掉
      const r = canvas.getBoundingClientRect();
      const s = Math.min(r.width / W, r.height / H);
      return {
        x: (e.clientX - r.left - (r.width - W * s) / 2) / s,
        y: (e.clientY - r.top - (r.height - H * s) / 2) / s,
      };
    };
    canvas.addEventListener("pointermove", (e) => move(where(e)));
    canvas.addEventListener("pointerleave", () => move(null));
    canvas.addEventListener("click", (e) => {
      const v = get();
      if (v && v.click(where(e))) e.stopImmediatePropagation();
    });
  }

  /** 把快照的貼圖清單載成圖片。`urlOf(sha)` 給圖檔網址。 */
  async function loadTextures(manifest, urlOf) {
    const out = {};
    const cache = new Map();
    const load = (sha) => {
      if (!sha) return Promise.resolve(null);
      if (!cache.has(sha)) {
        cache.set(
          sha,
          new Promise((ok) => {
            const img = new Image();
            img.onload = () => ok(img);
            img.onerror = () => ok(null);
            img.src = urlOf(sha);
          }),
        );
      }
      return cache.get(sha);
    };
    await Promise.all(
      Object.entries(manifest).map(async ([key, entry]) => {
        const images = await Promise.all(entry.sources.map(load));
        out[key] = { images, frames: entry.frames || {}, bitmapFont: entry.bitmapFont || null };
      }),
    );
    return out;
  }

  window.KifuViewer = { create, loadTextures, bindHover };
})();
