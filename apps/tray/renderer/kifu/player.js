// 牌譜播放器視窗：讀資料、時間軸、步驟清單、記牌面板。畫圖交給 viewer.js。
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const KIND_TEXT = { swd: "劍", gun: "槍", shi: "防", mov: "移", spe: "特" };
  // 跟托盤牌譜頁的分類同一套（亞城＝ranked、迪城＝duel）
  const RULES = {
    duel: "迪特赫姆",
    ranked: "亞歷山卓城",
    quest: "任務",
    raid: "渦",
    event: "活動",
  };
  let data = null;
  let viewer = null;
  let cur = 0;
  let timer = null;

  function esc(s) {
    return String(s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  }
  /** 打了多久：分:秒；沒從頭錄到分出勝負的加「＋」（實際更久） */
  function took(d) {
    const s = Math.round(d.ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}${d.complete ? "" : "＋"}`;
  }
  const steps = () => (data ? data.replay.steps : []);
  window.KifuViewer.bindHover($("board"), () => viewer);

  /**
   * 遊戲的字型（BradleyGratis、思源宋體三種粗細，一個二十幾 MB）。不擋著畫面等：先用替代字畫，
   * 載好一個就重畫一次。載過的換牌譜時不再載；載不到就一直用替代字。
   */
  const fonts = new Set();
  function loadFonts(list) {
    for (const [family, url] of Object.entries(list)) {
      if (fonts.has(family)) continue;
      fonts.add(family);
      new FontFace(family, `url("${url}")`).load().then(
        (f) => {
          document.fonts.add(f);
          if (viewer) viewer.show(cur);
        },
        () => fonts.delete(family),
      );
    }
  }

  async function load(file) {
    stop();
    $("kTitle").textContent = "讀取中…";
    data = await window.ulr.kifu.data(file);
    loadFonts(data.fonts || {});
    const textures = await window.KifuViewer.loadTextures(data.textures, (u) => u);
    viewer = window.KifuViewer.create($("board"), {
      replay: data.replay,
      textures,
      tables: data.tables,
      resolution: 2,
    });
    const m = data.replay.meta;
    const pov = data.replay.pov;
    const opp = data.replay.opp;
    const name = (s) => (m.players && m.players[s] && m.players[s].name) || s;
    $("kTitle").textContent =
      `${RULES[m.rule] || m.rule || "戰鬥"}${data.cost ? ` ${data.cost}C` : ""}　${name(pov)} vs ${name(opp)}　地點 ${data.deck ? data.deck.name : m.stage}` +
      (data.duration ? `　用時 ${took(data.duration)}` : "");
    $("kTeams").textContent = [
      [pov, data.charas.own],
      [opp, data.charas.opponent],
    ]
      .filter(([, team]) => team.length > 0)
      .map(([side, team]) => `${name(side)}：${team.join("、")}`)
      .join("\n");
    $("kWarn").textContent = (data.warnings || []).join("；");
    $("kSeek").max = String(steps().length - 1);
    renderThink(name(pov), name(opp));
    renderLog();
    buildDiceCum();
    go(0);
  }

  const secs = (ms) => (ms / 1000).toFixed(1);

  /** 一手花了幾秒；燒線、20 秒以上標顏色。比你早按的只知道下限（他最後一次動牌） */
  function thinkText(x) {
    if (x.timeout) return `<b class="k-burn" title="時間到都沒按 OK">燒線</b>`;
    if (!x.exact)
      return x.ms > 0
        ? `<span title="他比你早按，伺服器不通知確切時刻；這是他最後一次動牌的時間">≥${secs(x.ms)}</span>`
        : `<span title="他比你早按，而且沒動牌，不知道是幾秒">比你早</span>`;
    return x.ms >= 20000 ? `<b class="k-burn">${secs(x.ms)}</b>` : secs(x.ms);
  }

  /** 整場平均。這回合的畫在戰鬥畫面上（viewer.js 的 drawThink）。任務、渦的對手不是真人，不列。 */
  function renderThink(me, opp) {
    const t = data.think;
    if (t === null || t.list.length === 0) {
      $("kThink").innerHTML = "";
      return;
    }
    const avg = (x) =>
      x.ms === null
        ? "—"
        : x.guessed === 0
          ? secs(x.ms)
          : `<span title="${x.n} 次裡有 ${x.guessed} 次他比你早按，只知道他最後一次動牌的時間，平均是下限">≥${secs(x.ms)}</span>`;
    const row = (label, s) =>
      `<tr><td>${esc(label)}</td><td>${avg(s.move)}</td><td>${avg(s.attack)}</td><td>${avg(s.defense)}</td><td>${s.first} 次</td><td>${s.maxMs === null ? "—" : secs(s.maxMs)}</td><td>${s.timeouts > 0 ? `<b class="k-burn">${s.timeouts} 次</b>` : "0"}</td></tr>`;
    $("kThink").innerHTML =
      `<table><tr><th title="從輪到他，到按下 OK">平均思考（秒）</th><th>移動</th><th>攻擊</th><th>防禦</th><th title="移動階段比對方先按 OK 的回合數">先按</th><th>最久</th><th title="時間到都沒按 OK">燒線</th></tr>` +
      row(me, t.me) +
      row(opp, t.opponent) +
      "</table>";
  }

  /** 步驟清單裡單獨一行：這個階段按 OK 花幾秒。移動階段雙方寫在同一行，攻防一次一邊。 */
  function thinkRows() {
    const rows = new Map();
    const list = steps();
    const thinks = data.think ? data.think.list : [];
    /** 接在這個時刻之後的第一步前面 */
    const add = (at, text) => {
      const step = list.findIndex((s) => s.ms >= at);
      rows.set(
        step,
        (rows.get(step) || "") + `<li class="k-think"><span class="t"></span>${text}</li>`,
      );
    };
    const PHASE = { attack: "攻擊", defense: "防禦" };
    const one = (x) =>
      `${x.who === "me" ? "我方" : "對手"} ${thinkText(x)}${x.timeout ? "" : " 秒"}${x.first === true ? "（先按）" : ""}`;
    for (let i = 0; i < thinks.length; i++) {
      const x = thinks[i];
      if (x.phase !== "move") {
        add(x.at, `${PHASE[x.phase]} OK：${one(x)}`);
        continue;
      }
      // 移動一定是一對：我方、對手（think-time.ts 同時放進去）；接在比較晚的那一手
      const y = thinks[++i];
      add(Math.max(x.at, y.at), `移動 OK：${one(x)}、${one(y)}`);
    }
    return rows;
  }

  function renderLog() {
    const rows = thinkRows();
    $("kLog").innerHTML = steps()
      .map((s, i) => {
        const t = s.ms / 1000;
        const mm = Math.floor(t / 60);
        const ss = Math.floor(t % 60);
        return `${rows.get(i) || ""}<li data-i="${i}" class="k-${s.kind}"><span class="t">${mm}:${String(ss).padStart(2, "0")}</span>${esc(s.text)}</li>`;
      })
      .join("");
  }

  function go(i) {
    if (!viewer) return;
    cur = Math.max(0, Math.min(i, steps().length - 1));
    viewer.show(cur);
    $("kSeek").value = String(cur);
    const st = steps()[cur].state;
    $("kPos").textContent = `${cur + 1}/${steps().length}　T${st.turn}`;
    // 先畫上面的表：它們會長高，捲完才長的話目前那一步又被擠出去
    renderCount(st);
    renderDice();
    const log = $("kLog");
    const prev = log.querySelector("li.cur");
    if (prev) prev.classList.remove("cur");
    const li = log.querySelector(`li[data-i="${cur}"]`);
    if (li) {
      li.classList.add("cur");
      li.scrollIntoView({ block: "nearest" });
    }
  }

  /**
   * 骰率：雙方的攻擊骰、防禦骰，從開場累計到現在這一步（玩家 2026-12-19：「要統計雙方
   * 攻防骰率」「要隨回合累計」）。誰攻擊看那一擲當下的 `state.atkValue.side`（atkvalue 的
   * 座位）。帶金骰的那一邊不算 —— 跟托盤「戰鬥 › 牌譜」的骰子表同一套。
   */
  let diceCum = [];
  function buildDiceCum() {
    const pov = data.replay.pov;
    const z = () => ({ n: 0, suc: 0 });
    let acc = { myAtk: z(), myDef: z(), opAtk: z(), opDef: z(), rolls: 0 };
    diceCum = steps().map((s) => {
      const d = s.kind === "dice" ? s.state.dice : null;
      const by = s.state.atkValue ? s.state.atkValue.side : null;
      if (d && by) {
        acc = JSON.parse(JSON.stringify(acc));
        acc.rolls++;
        // 正面＝陣列裡的 1，不用 atkSuc（技能直接加的正面只算在 atkSuc 裡，例如梅倫 +5）
        const add = (slot, arr) => {
          if (!Array.isArray(arr) || arr.includes(7)) return;
          slot.n += arr.length;
          slot.suc += arr.filter((x) => x === 1).length;
        };
        const mine = by === pov;
        add(mine ? acc.myAtk : acc.opAtk, d.atkArr);
        add(mine ? acc.opDef : acc.myDef, d.defArr);
      }
      return acc;
    });
  }
  function renderDice() {
    const c = diceCum[cur];
    if (!c || c.rolls === 0) {
      $("kDice").innerHTML = "";
      return;
    }
    const pct = (x) => (x.n > 0 ? `${((x.suc / x.n) * 100).toFixed(1)}%` : "—");
    const row = (label, x) =>
      `<tr><td>${label}</td><td>${x.n}</td><td>${x.suc}</td><td>${pct(x)}</td></tr>`;
    $("kDice").innerHTML =
      `<div>骰率（到這一步，擲了 <b>${c.rolls}</b> 次）</div>` +
      `<table><tr><th></th><th>骰數</th><th>正面</th><th>正面率</th></tr>` +
      row("我方攻擊", c.myAtk) +
      row("我方防禦", c.myDef) +
      row("對手攻擊", c.opAtk) +
      row("對手防禦", c.opDef) +
      `</table>`;
  }

  /** 記牌：整疊扣掉看過的（buildReplay 已經照洗牌重算 seenIndex） */
  function renderCount(st) {
    const deck = data.deck;
    if (!deck || data.deckOk === false) {
      $("kCount").innerHTML =
        deck && data.deckOk === false
          ? `<span class="dim">這個地點的公牌跟記錄的表對不上（可能改版換牌了），不顯示記牌</span>`
          : "";
      return;
    }
    const seen = new Set(st.seenIndex);
    const unseen = deck.cards.filter((_, i) => !seen.has(i));
    const opp = st.sides[data.replay.opp];
    // 合併補上的牌（peek）當時看不到，記牌照「蓋著」算
    const hidden = opp.cards.filter(
      (c) => c && (c.card === null || c.peek) && c.src === "deck",
    ).length;
    const rows = ["swd", "gun", "shi", "mov", "spe"].map((s) => {
      let n = 0;
      let total = 0;
      const byVal = {};
      for (const c of unseen) {
        const v = Math.max(c[0] === s ? c[1] : 0, c[2] === s ? c[3] : 0);
        if (v > 0) {
          n++;
          total += v;
          byVal[v] = (byVal[v] || 0) + 1;
        }
      }
      const detail = Object.keys(byVal)
        .sort((a, b) => b - a)
        .map((v) => `${v}×${byVal[v]}`)
        .join(" ");
      return `<tr><td>${KIND_TEXT[s]}</td><td>${n}</td><td>${total}</td><td class="dim" style="text-align:left">${detail}</td></tr>`;
    });
    $("kCount").innerHTML =
      `<div>沒看過 <b>${unseen.length}</b> 張＝牌堆 ${st.deckLeft} ＋ 對手蓋著 ${hidden}${st.shuffles ? `　（洗過 ${st.shuffles} 次）` : ""}</div>` +
      `<table><tr><th>種類</th><th>張</th><th>合計</th><th style="text-align:left">數字×張</th></tr>${rows.join("")}</table>`;
  }

  /** 倒數在跑的那一步（出牌階段）：照實際時間播時不截成 4 秒，線才跟真的遊戲一樣跑完 */
  const timerRunning = (i) => {
    const t = steps()[i] && steps()[i].state.timer;
    return t !== null && t !== undefined && t.on;
  };
  function delayFor(i) {
    const sp = Number($("kSpeed").value);
    if (sp > 0) return sp;
    const s = steps();
    if (i + 1 >= s.length) return 800;
    const cap = timerRunning(i) ? 32000 : 4000;
    return Math.max(60, Math.min(cap, s[i + 1].ms - s[i].ms));
  }
  /**
   * 播放中兩步之間：倒數在跑的話每一格往前推（等比例：這一步到下一步的牌譜時間攤在等待的時間裡），
   * 出牌階段的線就跟著出牌動作一路縮下去。
   */
  let frameId = null;
  function follow(i, delay) {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    if (!timerRunning(i) || i + 1 >= steps().length) return;
    const gap = steps()[i + 1].ms - steps()[i].ms;
    const t0 = performance.now();
    const loop = () => {
      if (cur !== i || timer === null) return;
      viewer.show(i, Math.min(gap, ((performance.now() - t0) * gap) / delay));
      frameId = requestAnimationFrame(loop);
    };
    frameId = requestAnimationFrame(loop);
  }
  function play() {
    if (timer !== null) return stop();
    $("kPlay").textContent = "⏸";
    const wait = () => {
      const d = delayFor(cur);
      timer = setTimeout(tick, d);
      follow(cur, d);
    };
    const tick = () => {
      if (cur >= steps().length - 1) return stop();
      go(cur + 1);
      wait();
    };
    wait();
  }
  function stop() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    $("kPlay").textContent = "▶";
  }
  function turnJump(dir) {
    const s = steps();
    let i = cur + dir;
    while (i > 0 && i < s.length - 1 && s[i].kind !== "turn" && s[i].kind !== "start") i += dir;
    go(i);
  }

  $("kFirst").onclick = () => go(0);
  $("kLast").onclick = () => go(steps().length - 1);
  $("kPrev").onclick = () => go(cur - 1);
  $("kNext").onclick = () => go(cur + 1);
  $("kPrevTurn").onclick = () => turnJump(-1);
  $("kNextTurn").onclick = () => turnJump(1);
  $("kPlay").onclick = () => play();
  $("kSeek").oninput = (e) => go(Number(e.target.value));
  $("kLog").onclick = (e) => {
    const li = e.target.closest("li[data-i]");
    if (li) go(Number(li.dataset.i));
  };
  document.addEventListener("keydown", (e) => {
    if (e.target && e.target.tagName === "SELECT") return;
    if (e.key === "ArrowRight") go(cur + 1);
    else if (e.key === "ArrowLeft") go(cur - 1);
    else if (e.key === "PageDown") turnJump(1);
    else if (e.key === "PageUp") turnJump(-1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(steps().length - 1);
    else if (e.key === " ") {
      e.preventDefault();
      play();
    } else return;
    e.preventDefault();
  });

  window.ulr.kifu.onFile((file) => void load(file));
  window.ulr.kifu.current().then((file) => {
    if (file) void load(file);
    else $("kTitle").textContent = "沒有指定牌譜";
  });
})();
