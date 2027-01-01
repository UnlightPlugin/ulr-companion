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
  const tick = async () => {
    const kind = kifuWantKind();
    const [items, up, art] = await Promise.all([
      window.ulr.kifu.list(kind),
      window.ulr.kifu.upload.state(),
      window.ulr.kifu.art.state(),
    ]);
    kifuUp = up;
    kifuArt = art;
    if (kind !== kifuWantKind()) return; // 讀的時候換了分類，下一輪再說
    kifuItems = items;
    kifuItemsKind = kind;
    if (!onKifuPage()) return;
    if (isEditing()) {
      scheduleCatchUp();
      return;
    }
    renderBody();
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

// --- 戰鬥 › 牌譜 › 上傳到 UL.GG ---

/** 主程序給的狀態（kifu-upload-page.ts 的 UploadPageState）；還沒讀到是 null */
let kifuUp = null;
/** 上一個動作的錯誤。另外記：重讀清單時拿到的新狀態不帶它，會一閃就不見 */
let kifuUpError = null;
/** 貼到一半的上傳碼：每 5 秒會重畫，不記的話剛貼的字會不見 */
let kifuTokenDraft = "";
/** 勾起來要補傳的檔名 */
const kifuPicked = new Set();
const kifuCanUpload = (k) =>
  k.rule === "ranked" &&
  k.uploadWhy === null &&
  (k.upload === null || k.upload.state === "stopped");
const kifuPickedNow = () =>
  (kifuItems ?? []).filter((k) => kifuCanUpload(k) && kifuPicked.has(k.file)).map((k) => k.file);

/** 上傳那幾支都回新的狀態：換掉、重畫，清單也馬上重讀（每一列的狀態會變） */
function kifuUploadDone(state) {
  kifuUp = state;
  kifuUpError = state.error ?? null;
  renderBody();
  if (kifuTick !== null) void kifuTick();
}

function kifuUploadCard() {
  const up = kifuUp;
  if (up === null || !up.available) return "";
  const status = [];
  if (kifuUpError) status.push(`<span class="bad">${esc(kifuUpError)}</span>`);
  if (up.paused)
    status.push(
      `<span class="warn">⚠ 停住了：${esc(up.paused)}</span> <button id="kifuUpResume">繼續</button>`,
    );
  if (up.enabled && !up.hasToken) status.push(`<span class="warn">還沒貼上傳碼，不會上傳。</span>`);
  if (up.pending > 0)
    status.push(
      `還有 ${up.pending} 場要傳${up.waitUntil > 0 ? `，${esc(kifuWhen(up.waitUntil))} 之後再送` : ""}
       <button id="kifuUpCancel">取消這些</button>`,
    );
  return `<div class="card">
      <label class="toggle">
        <input type="checkbox" id="kifuUpOn" ${up.enabled ? "checked" : ""} />
        <span><b>亞歷山卓城打完，自動上傳到 UL.GG</b>
          <div class="hint">
            上傳的內容有<b>雙方的名字與戰前戰績、你的牌組與手牌、對手的角色卡、整場的戰鬥事件</b>。
            在 UL.GG 上預設只有你自己看得到，保留 90 天；要不要公開，到網站上決定。<br />
            只傳打開之後打的。以前的在下面的清單勾選補傳。
          </div>
        </span>
      </label>
      <div class="presets">
        <input type="password" id="kifuToken" autocomplete="off" style="width:17em"
          value="${esc(kifuTokenDraft)}"
          placeholder="${up.hasToken ? "上傳碼已存好（要換就貼新的）" : "貼上傳碼：ulk_…"}" />
        <button id="kifuTokenSave">儲存</button>
        ${up.hasToken ? `<button id="kifuTokenClear">清除</button>` : ""}
        <button data-link="https://ulgg.online/pages/kifu_token.php">到 UL.GG 產生上傳碼</button>
        <button data-link="https://ulgg.online/pages/kifu_mine.php">我的牌譜</button>
      </div>
      ${status.map((s) => `<div class="hint">${s}</div>`).join("")}
    </div>`;
}

// --- 戰鬥 › 牌譜 › 素材貢獻 ---
// 只有站方授權的人有素材碼（ula_），所以存好碼才出現；碼貼在上面的上傳碼那一格。

let kifuArt = null;
let kifuArtError = null;
function kifuArtDone(state) {
  kifuArt = state;
  kifuArtError = state.error ?? null;
  renderBody();
}

function kifuArtCard() {
  const a = kifuArt;
  if (a === null || !a.available || !a.hasToken) return "";
  const status = kifuArtError
    ? `<span class="bad">${esc(kifuArtError)}</span>`
    : esc(a.busy ?? a.last ?? "");
  return `<div class="card"><b>素材貢獻</b>
      <div class="hint">UL.GG 播放牌譜要用的遊戲圖。素材碼已存好，要換就在上面那一格貼新的。</div>
      <label class="toggle">
        <input type="checkbox" id="kifuArtOn" ${a.enabled ? "checked" : ""} />
        <span>我確認有權提供這些素材，有新的就送 UL.GG 審查
          <div class="hint">自動送一天最多一次。目前裝著的自訂卡面、同一張卡存到兩種圖的都不送；
            以前裝過、已經拿掉的自訂卡面認不出來。</div>
        </span>
      </label>
      <div class="presets">
        ${
          a.busy === null
            ? `<button id="kifuArtRun" ${a.enabled ? "" : "disabled"}>現在送</button>
               <button id="kifuArtTokenClear">清除素材碼</button>`
            : `<button id="kifuArtCancel">取消</button>`
        }
        <span class="hint">${status}</span>
      </div>
    </div>`;
}

/** 清單上方的補傳按鈕 */
function kifuPickBar(items) {
  if (kifuUp === null || !kifuUp.available) return "";
  const can = items.filter(kifuCanUpload);
  if (can.length === 0) return "";
  const n = kifuPickedNow().length;
  return `<div class="presets">
      <button id="kifuPickAll">${n === can.length ? "全部不選" : `選取還沒傳的 ${can.length} 場`}</button>
      <button id="kifuPickSend" ${n > 0 && kifuUp.hasToken ? "" : "disabled"}
        ${kifuUp.hasToken ? "" : 'title="先貼上傳碼"'}>上傳選取的 ${n} 場到 UL.GG</button>
    </div>`;
}

function kifuUploadCell(k) {
  if (k.rule !== "ranked" || kifuUp === null || !kifuUp.available) return "";
  const u = k.upload;
  if (u?.state === "done")
    return `<button data-link="${esc(u.url)}" title="${
      u.matched ? "已對到 UL.GG 的對戰紀錄" : "UL.GG 還沒對到對戰紀錄，之後會自己補"
    }">看回放</button>`;
  if (u?.state === "sending") return "上傳中";
  if (u?.state === "pending") return `<span class="dim">排隊中</span>`;
  if (k.uploadWhy !== null)
    return `<span class="dim" title="不能上傳：${esc(k.uploadWhy)}">不能傳</span>`;
  const failed =
    u?.state === "stopped" ? ` <span class="warn" title="${esc(u.why ?? "")}">沒傳成</span>` : "";
  return `<label><input type="checkbox" data-kifupick="${esc(k.file)}" ${
    kifuPicked.has(k.file) ? "checked" : ""
  } /> 補傳${failed}</label>`;
}

/** 雙方出戰的角色：上面我方、下面對手（渦、任務的對手沒有名字）。窄的時候在角色之間換行 */
function kifuTeams(k) {
  const names = (team) =>
    team
      .map((c, i) => `<span class="keep">${esc(c)}${i < team.length - 1 ? "、" : ""}</span>`)
      .join("<wbr>") || "—";
  const row = (who, team, burns) =>
    `<div><span class="dim">${esc(who)}</span> ${names(team)}${
      burns ? ` <span class="warn" title="時間到都沒按 OK 的次數">燒線 ${burns} 次</span>` : ""
    }</div>`;
  return (
    row("我方", k.myTeam, k.burns?.me) +
    row(k.opponent ?? "對手", k.opponentTeam, k.burns?.opponent)
  );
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
      `<div class="card">${kifuPickBar(items)}<table class="kifu-list kifu-games"><tbody>${items
        .map(
          (k) => `<tr>
            <td>${esc(KIFU_RULES[k.rule] ?? k.rule ?? "?")}${k.cost === null ? "" : ` <b>${k.cost}C</b>`}
              <div class="dim">${esc(kifuWhen(k.startedAt))}</div>
              <div class="dim">${esc(k.stageName ?? k.stage ?? "?")}</div></td>
            <td class="kifu-teams">${kifuTeams(k)}
              <div class="dim"><b class="${{ win: "good", lose: "bad" }[k.result] ?? ""}">${esc(KIFU_RESULTS[k.result] ?? k.result ?? "沒打完")}</b>
                ${k.turns === null ? "" : `<span class="keep">${k.turns} 回合${k.partial ? `<span title="中途才開始錄">＊</span>` : ""}</span>`}
                <span class="keep">用時 ${kifuTook(k.duration)}</span></div></td>
            <td><div class="kifu-acts">${kifuUploadCell(k)}
              <button data-kifuplay="${esc(k.file)}" ${k.snapshot ? "" : 'title="這場沒有版本快照，只能看文字"'}>播放</button>
              <button data-kifuingame="${esc(k.file)}" ${snap?.status?.connected ? "" : "disabled"}
                title="蓋在遊戲畫面上播（戰鬥中不開）">遊戲裡</button></div></td>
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
    kifuUploadCard() +
    kifuArtCard() +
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
             （每顆骰 1/3 成功；實測在「戰績」頁）。對戰時再多兩行：跟這個對手的戰績、他上次用的角色。
             亞城遇過的對手再多一行：他以前移動、攻擊、防禦平均幾秒按 OK，還有燒線（Timeout）幾次。<br />
             只用畫面上看得到的東西 —— 對手蓋著的牌插件也不知道是什麼。
             對戰、任務、渦都會顯示。
           </div>
         </span>
       </label>
     </div>`
  );
};
