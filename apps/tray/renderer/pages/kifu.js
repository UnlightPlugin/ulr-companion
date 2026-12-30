// 戰鬥 › 記牌／牌譜。
// 載入順序見 index.html 底部。
"use strict";

// --- 戰鬥 › 牌譜 -------------------------------------------------------
//
// 清單不在 snapshot 裡（要讀檔），開著這一頁才每 5 秒重讀一次（主程序那邊照檔案大小快取）。
let kifuItems = null;
let kifuTimer = null;
let kifuTick = null;
const onKifuPage = () => tab === "battle" && (sub === "replay" || sub === "stats");

// 牌譜頁的分類，跟牌組庫的四種房間一樣（null＝全部）。主程序照檔名先篩再取前 200 份，
// 所以亞城那幾場不會被迪城掛機的幾百場擠掉。戰績頁一律看全部。
const KIFU_KINDS = [
  [null, "全部"],
  ["quest", "任務"],
  ["raid", "渦"],
  ["alexandria", "亞歷山卓城"],
  ["dietherm", "迪特赫姆"],
];
let kifuKind = null;
/** `kifuItems` 是哪一類的清單（換分類、換頁時對不上就當作還在讀） */
let kifuItemsKind;
const kifuWantKind = () => (sub === "replay" ? kifuKind : null);

function startKifuPolling() {
  if (kifuTimer !== null) return;
  const tick = () => {
    const kind = kifuWantKind();
    return window.ulr.kifu.list(kind).then((items) => {
      if (kind !== kifuWantKind()) return; // 讀的時候換了分類，下一輪再說
      kifuItems = items;
      kifuItemsKind = kind;
      if (!onKifuPage()) return;
      if (isEditing()) {
        scheduleCatchUp();
        return;
      }
      renderBody();
    });
  };
  kifuTick = tick;
  void tick();
  kifuTimer = setInterval(tick, 5000);
}
function stopKifuPolling() {
  if (kifuTimer !== null) clearInterval(kifuTimer);
  kifuTimer = null;
  kifuTick = null;
}

/** 按了分類鈕：換掉、馬上重讀（不等 5 秒那一輪） */
function setKifuKind(kind) {
  kifuKind = kind;
  renderBody();
}

/**
 * 這一頁要的清單（分類對不上＝剛換分類或剛從另一頁切過來 → `null`＝讀取中，並馬上去讀）。
 * 讀的期間不重複發。
 */
let kifuKicked = false;
function kifuItemsFor() {
  if (kifuItems !== null && kifuItemsKind === kifuWantKind()) return kifuItems;
  if (!kifuKicked && kifuTick !== null) {
    kifuKicked = true;
    setTimeout(() => void kifuTick().finally(() => (kifuKicked = false)), 0);
  }
  return null;
}

// 模式欄照四類寫（亞城＝ranked、迪城＝duel，跟分類鈕同一套）
const KIFU_RULES = {
  duel: "迪特赫姆",
  ranked: "亞歷山卓城",
  quest: "任務",
  raid: "渦",
  event: "活動",
};

/** 骰子統計：攻擊骰、防禦骰分開，加總（帶金骰的那一邊主程序已經不算） */
function kifuDiceCard(title, list) {
  const d = {
    atkN: 0,
    atkSuc: 0,
    defN: 0,
    defSuc: 0,
    myAtkN: 0,
    myAtkSuc: 0,
    myDefN: 0,
    myDefSuc: 0,
    opAtkN: 0,
    opAtkSuc: 0,
    opDefN: 0,
    opDefSuc: 0,
    gold: 0,
    dmgOk: 0,
    dmgN: 0,
  };
  for (const k of list) {
    if (!k.dice) continue;
    for (const f of Object.keys(d)) d[f] += k.dice[f] ?? 0;
  }
  const pct = (suc, n) => (n > 0 ? `<b>${((suc / n) * 100).toFixed(1)}%</b>` : "—");
  const row = (label, n, suc) =>
    `<tr><td>${label}</td><td>${n}</td><td>${suc}</td><td>${pct(suc, n)}</td></tr>`;
  return `<div class="card"><b>${esc(title)}</b>
    <table class="kifu-list">
      <thead><tr><th></th><th>擲出</th><th>正面</th><th>正面機率</th></tr></thead>
      <tbody>${row("我方攻擊", d.myAtkN, d.myAtkSuc)}${row("我方防禦", d.myDefN, d.myDefSuc)}${row(
        "對手攻擊",
        d.opAtkN,
        d.opAtkSuc,
      )}${row("對手防禦", d.opDefN, d.opDefSuc)}${row("攻擊骰（雙方）", d.atkN, d.atkSuc)}${row(
        "防禦骰（雙方）",
        d.defN,
        d.defSuc,
      )}${row("合計", d.atkN + d.defN, d.atkSuc + d.defSuc)}</tbody></table>
    <div class="hint">理論值 1/3 ＝ 33.3%。只算真的擲出來的 1：技能直接加的正面（梅倫 +5 那種）、
      金骰 ${d.gold} 顆不算在內。沒出牌就結束的場次不列。<br />
      「傷害＝攻擊成功數−防禦成功數」（含技能加的）：${d.dmgN > 0 ? `${d.dmgOk}/${d.dmgN} 次對得上` : "還沒有樣本"}
      （技能、被動會改傷害，差一點是正常的）</div></div>`;
}
const KIFU_RESULTS = { win: "勝", lose: "敗", draw: "平" };

function kifuWhen(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 打了多久：分:秒；沒從頭錄到分出勝負的加「＋」（實際更久） */
function kifuTook(d) {
  if (!d) return "—";
  const s = Math.round(d.ms / 1000);
  const t = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return d.complete ? t : `<span title="沒有從頭錄到分出勝負，實際更久">${t}＋</span>`;
}

// 哪些場要錄。渦的回合數是開打時選的，選 1 回合的不可能打到第 2 回合。
const KIFU_MODE_ROWS = [
  ["quest", "任務", { all: "都錄", boss: "只錄 BOSS", none: "不錄" }],
  ["duel", "迪特赫姆", { all: "都錄", turn2: "2 回合以上", none: "不錄" }],
  ["raid", "渦", { all: "都錄", turn2: "2 回合以上", none: "不錄" }],
];
const kifuModes = () => snap?.profile.kifuModes ?? { quest: "all", duel: "all", raid: "all" };

function kifuModesCard() {
  const now = kifuModes();
  const rows = KIFU_MODE_ROWS.map(([room, label, options]) => {
    const buttons = Object.entries(options).map(
      ([mode, text]) =>
        `<button data-kifumode="${room}:${mode}" aria-pressed="${now[room] === mode}">${text}</button>`,
    );
    return `<tr><td>${label}</td><td><div class="presets" style="margin:2px 0">${buttons.join("")}</div></td></tr>`;
  }).join("");
  return `<div class="card"><b>要錄哪些</b>
    <table class="kifu-list"><tbody>${rows}</tbody></table>
    <div class="hint">亞歷山卓城一律錄。沒錄的場次<b>不會算進戰績、骰子統計與對手紀錄</b>。<br />
      渦開打時選 1 回合的，選「2 回合以上」就不會錄。下一場開始生效。</div></div>`;
}

PAGES["battle/replay"] = () => {
  const on = snap?.profile.kifuRecord !== false;
  const toggle = `<div class="card">
      <label class="toggle">
        <input type="checkbox" id="kifuRecordOn" ${on ? "checked" : ""} />
        <span><b>錄牌譜</b>
          <div class="hint">
            每一場（對戰、任務、渦、活動）收到的每一則戰鬥事件都存下來：抽牌、出牌、轉牌、翻牌、移動、
            攻防值、擲骰、傷害、技能、狀態與回合數、換角。<br />
            打完時順便存當時版本的資料表與美術，<b>改版之後照樣用當時的樣子重播</b>。
            只存這個客戶端畫面上看得到的東西（對手蓋著的牌伺服器本來就不送）。
          </div>
        </span>
      </label>
    </div>`;
  const items = kifuItemsFor();
  const kinds = `<div class="card"><div class="presets">${KIFU_KINDS.map(
    ([kind, label]) =>
      `<button data-kifukind="${kind ?? ""}" aria-pressed="${kind === kifuKind}">${esc(label)}</button>`,
  ).join("")}</div></div>`;
  const kindLabel = KIFU_KINDS.find(([kind]) => kind === kifuKind)?.[1] ?? "全部";
  let list;
  if (items === null)
    list = `<div class="card"><div class="hint" style="margin-top:0">讀取中…</div></div>`;
  else if (items.length === 0)
    list = `<div class="card"><div class="hint" style="margin-top:0">${
      kifuKind === null ? "還沒有牌譜 —— 打一場就會出現在這裡。" : `還沒有${esc(kindLabel)}的牌譜。`
    }</div></div>`;
  else
    list =
      kifuDiceCard(`骰子（${kindLabel}，這 ${items.length} 場）`, items) +
      `<div class="card"><table class="kifu-list">
      <thead><tr><th>時間</th><th>模式</th><th>地點</th><th>對手</th><th>回合</th><th>用時</th><th>結果</th><th></th></tr></thead>
      <tbody>${items
        .map(
          (k) => `<tr>
            <td>${esc(kifuWhen(k.startedAt))}</td>
            <td>${esc(KIFU_RULES[k.rule] ?? k.rule ?? "?")}</td>
            <td>${esc(k.stageName ?? k.stage ?? "?")}</td>
            <td>${esc(k.opponent ?? "—")}</td>
            <td>${k.turns ?? "—"}${k.partial ? `<span class="dim" title="中途才開始錄">＊</span>` : ""}</td>
            <td>${kifuTook(k.duration)}</td>
            <td>${esc(KIFU_RESULTS[k.result] ?? (k.result ? k.result : "—"))}</td>
            <td><button data-kifuplay="${esc(k.file)}" ${k.snapshot ? "" : 'title="這場沒有版本快照，只能看文字"'}>播放</button>
              <button data-kifuingame="${esc(k.file)}" ${snap?.status?.connected ? "" : "disabled"}
                title="蓋在遊戲畫面上播（戰鬥中不開）">遊戲裡</button></td>
          </tr>`,
        )
        .join("")}</tbody></table></div>`;
  const where = `<div class="card"><div class="hint" style="margin-top:0">
      存在 <code>%USERPROFILE%\\.ulr-companion\\battle</code>。同一個版本的美術只存一份，之後每場只多幾百 KB。
    </div></div>`;
  return (
    head("牌譜", "錄下每一場戰鬥，事後照當時的版本與美術重播。") +
    toggle +
    (on ? kifuModesCard() : "") +
    kinds +
    list +
    where
  );
};

// --- 戰鬥 › 戰績 -------------------------------------------------------
//
// 全部從牌譜清單算（kifu.list 每 5 秒重讀，跟牌譜頁同一份）。只算打完的（有結果的）。

function kifuTally(list) {
  const t = { win: 0, lose: 0, draw: 0 };
  for (const k of list) {
    if (k.result === "win") t.win++;
    else if (k.result === "lose") t.lose++;
    else if (k.result) t.draw++;
  }
  return t;
}
function kifuRate(t) {
  const n = t.win + t.lose + t.draw;
  return n === 0 ? "—" : `${Math.round((t.win / n) * 100)}%`;
}
function kifuGroupTable(title, items, keyOf, labelOf, limit) {
  const groups = new Map();
  for (const k of items) {
    const key = keyOf(k);
    if (key === null || key === undefined || key === "") continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  const rows = [...groups.entries()]
    .map(([key, list]) => ({ key, list, t: kifuTally(list) }))
    .sort((a, b) => b.list.length - a.list.length)
    .slice(0, limit);
  if (rows.length === 0) return "";
  return `<div class="card"><b>${esc(title)}</b><table class="kifu-list">
    <thead><tr><th></th><th>場</th><th>勝</th><th>敗</th><th>平</th><th>勝率</th></tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr><td>${esc(labelOf(r.key, r.list))}</td><td>${r.list.length}</td>
          <td>${r.t.win}</td><td>${r.t.lose}</td><td>${r.t.draw}</td><td>${kifuRate(r.t)}</td></tr>`,
      )
      .join("")}</tbody></table></div>`;
}

PAGES["battle/stats"] = () => {
  const items = kifuItemsFor();
  const intro = head("戰績", "從牌譜整理：勝率、地點、對手、牌組，還有骰子的實測。");
  if (items === null)
    return intro + `<div class="card"><div class="hint" style="margin-top:0">讀取中…</div></div>`;
  const done = items.filter((k) => k.result);
  if (done.length === 0)
    return (
      intro +
      `<div class="card"><div class="hint" style="margin-top:0">還沒有打完的牌譜 —— 「戰鬥 › 牌譜」的錄牌譜要開著。</div></div>`
    );
  const all = kifuTally(done);
  const summary = `<div class="card"><b>全部</b>：${done.length} 場　${all.win} 勝 ${all.lose} 敗 ${all.draw} 平　勝率 ${kifuRate(all)}</div>`;
  const byRule = kifuGroupTable(
    "模式",
    done,
    (k) => k.rule,
    (key) => KIFU_RULES[key] ?? key,
    10,
  );
  const byStage = kifuGroupTable(
    "地點",
    done,
    (k) => k.stage,
    (key, list) => list[0].stageName ?? key,
    20,
  );
  const duels = done.filter((k) => k.rule === "duel" || k.rule === "ranked");
  const byOpp = kifuGroupTable(
    "對手（對戰，前 30 名）",
    duels,
    (k) => k.opponent,
    (key) => key,
    30,
  );
  const byDeck = kifuGroupTable(
    "我的牌組（角色卡 id）",
    done,
    (k) => (k.myCharas && k.myCharas.length ? k.myCharas.join(" / ") : null),
    (key) => key,
    15,
  );
  // 骰子：記牌面板的骰率假設「一顆 1/3 成功、傷害＝攻擊成功數−防禦成功數」，這裡是實測
  const dice = kifuDiceCard(`骰子實測（最近 ${items.length} 場）`, items);
  return intro + summary + dice + byRule + byStage + byOpp + byDeck;
};

// --- 戰鬥 › 記牌 -------------------------------------------------------

PAGES["battle/count"] = () => {
  const on = snap?.profile.cardCounter !== false;
  return (
    head("記牌", "戰鬥中顯示公牌還剩哪些。") +
    `<div class="card">
       <label class="toggle">
         <input type="checkbox" id="cardCounterOn" ${on ? "checked" : ""} />
         <span><b>顯示記牌面板</b>
           <div class="hint">
             每個地點的公牌是固定的一疊。整疊扣掉<b>你看過的</b>（自己抽到的、雙方翻開的），
             剩下的就是還在牌堆裡或在對手手上蓋著的牌；洗牌時重算。每一種後面的百分比是下一張抽到它的機率。<br />
             <b>點一下面板</b>換成整張牌的清單：這個地點每一種牌一格，底下是「剩幾張／整疊幾張」，抽完的變暗。再點一下換回來。<br />
             對手手上<b>你看過牌面的牌</b>（被他搶走的你的牌、沃蘭德「收掠者」收回去的牌），右上角那張牌背上會標兩半的數字，
             滑鼠移上去顯示整張。<br />
             攻防階段雙方數值出來後，下面多三行骰率：平均傷害、至少 1 點的機率、打得死的機率
             （每顆骰 1/3 成功；實測在「戰績」頁）。對戰時再多兩行：跟這個對手的戰績、他上次用的角色。<br />
             只用畫面上看得到的東西 —— 對手蓋著的牌插件也不知道是什麼。
             對戰、任務、渦都會顯示。
           </div>
         </span>
       </label>
     </div>`
  );
};
