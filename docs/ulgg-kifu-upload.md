# 牌譜上傳到 UL.GG

玩家打完亞歷山卓城，把牌譜傳到 [UL.GG](https://ulgg.online)，在網站上看回放。

**現況（2026-12-31）**：UL.GG 的收件 API v1 已開放，插件已接上。首版只收亞歷山卓城（`ranked`），
上傳後預設私人；公開分享、對手要求下架由網站處理，插件不能改公開。

## 分工

| 誰    | 做什麼                                                                             |
| ----- | ---------------------------------------------------------------------------------- |
| 插件  | 錄牌譜、轉成上傳格式、送出。玩家自己開啟，預設關                                   |
| UL.GG | 收件、存檔、對到對戰紀錄、播放、分享與下架                                         |
| 共用  | `ulr-kifu.js`（解析）、`viewer.js`（畫面）、美術包，由插件這邊用 `tools/ulgg` 產生 |

UL.GG 伺服器不需要看懂戰鬥內容，解析全部在瀏覽器裡做。

## 玩家怎麼用

「戰鬥 › 牌譜」：

1. 到 UL.GG 的[管理上傳碼](https://ulgg.online/pages/kifu_token.php)產生一組，貼進插件按「儲存」。
2. 勾「亞歷山卓城打完，自動上傳到 UL.GG」。只傳打開之後打的。
3. 以前錄的在下面的清單勾選，按「上傳選取的 N 場」。不開自動上傳也能補傳。

傳好的那一列變成「看回放」，用外部瀏覽器開（要登入本人帳號）。清單列最近 200 場。

## 線路

```
POST https://ulgg.online/api/kifu_upload.php
Content-Type: application/x-ndjson
Content-Encoding: gzip
X-ULGG-Token: <玩家的上傳碼>

<gzip 過的 JSONL>
```

一次一場。上傳碼是 `ulk_` 加 64 個小寫十六進位字，只放標頭，不跟著轉址走。

上限：gzip 後 512 KB、解開 4 MB、單行 1 MB、80,000 個事件、2,048 張貼圖名稱。實測三場亞城 gzip 後約
23～39 KB。

成功（`200`）：

```json
{
  "ok": true,
  "id": "k_0123456789abcdef0123456789abcdef",
  "duplicate": false,
  "fight_id": 180936,
  "visibility": "private",
  "url": "https://ulgg.online/pages/kifu_mine.php?id=k_0123456789abcdef0123456789abcdef"
}
```

- `duplicate`：這一場這個座位、同樣的內容已經有了，回原本的 `id`。一樣算成功。
- `fight_id`：還沒對到對戰是 `null`，網站之後會自己補，**不要為了它重傳**。
- `url` 是本人的私人頁，不是分享網址。

| 狀態碼      | `reason`                           | 插件怎麼做                                                       |
| ----------- | ---------------------------------- | ---------------------------------------------------------------- |
| 400、405    | `bad_format`、`unsupported_format` | 這場不傳了                                                       |
| 401、403    | `bad_token`、權限                  | 整條停住，401 請玩家重貼、403 請玩家確認網站後按「繼續」         |
| 413         | `too_large`                        | 這場不傳了                                                       |
| 422         | `not_accepted`                     | 這場不傳了（名稱跟綁定的不同、同場已有不同內容）                 |
| 429         | `rate_limited`                     | 整條照 `Retry-After` 等，不算失敗                                |
| 5xx、連不上 | `unavailable`                      | 同一包隔 60、120、240、480、960 秒再送，用完就不傳了，本機檔還在 |

不傳了的那幾場，玩家可以在清單上重新勾選。

## 插件這邊

| 檔案                                | 做什麼                                             |
| ----------------------------------- | -------------------------------------------------- |
| `packages/kifu/src/upload.ts`       | 哪些場能傳、轉成上傳格式、gzip。純函式             |
| `apps/tray/src/kifu-upload.ts`      | 佇列：排隊、送出、重試、暫停、取消、重開接著送     |
| `apps/tray/src/kifu-upload-page.ts` | 設定（上傳碼加密）、托盤頁的 IPC、打完要不要自動排 |

- 排隊的狀態在 `~/.ulr-companion/battle/ulgg/`，一場一個檔。
- **重試送的一定是第一次那包位元組**：UL.GG 用解開後的內容去重，內容差一個字就變成「同場版本衝突」。
  第一次送之前先存成 `.gz`，送完刪掉。所以轉換器改版不影響已經在排的。
- 上傳碼用系統保護（Windows DPAPI）加密，存在這份配置自己的 `ulgg-upload.json`；系統加密不能用就不存，
  不退回明文。畫面只知道「有沒有存」，記錄檔也不會有。
- 網頁版與桌面版各有自己的上傳碼與開關：綁的可能是不同角色。同一場只有一邊會排。
- 兩場之間隔 2.5 秒（每碼 60 秒最多 30 次）。

## 內容格式

一行一個 JSON，`t` 是種類。順序固定：`start` → 很多 `ev` → `end` → `art`。

```
{"t":"start","format":1,"key":"…","startedAt":1798380113000,"meta":{…}}
{"t":"ev","seq":0,"ev":[[1798380113100,"in","game_start",[]], …]}
{"t":"end","endedAt":1798380718000,"reason":"socket-closed","lastSeq":301}
{"t":"art","game":"main.7259….js","tables":{…},"textures":[…]}
```

時間都是毫秒（UTC）。伺服器用得到的只有 `start`：

| 欄位                    | 說明                                                                    |
| ----------------------- | ----------------------------------------------------------------------- |
| `format`                | 目前是 `1`                                                              |
| `startedAt`             | 進戰鬥畫面的時刻                                                        |
| `meta.side`             | 上傳者的座位，`A` 或 `B`                                                |
| `meta.rule`             | `ranked`＝亞歷山卓城（首版只收這個）                                    |
| `meta.stage`            | 地點代號（`000`～）                                                     |
| `meta.roomHash`         | 場次鑰匙，16 個十六進位字。**同一場兩個玩家算出來一樣**，看不出原始房號 |
| `meta.players.A` / `.B` | `name`、`level`、`bp`、`win`、`lose`、`draw`（**開打前**的數字）        |
| `meta.ownDeck`          | 上傳者的牌組：角色、武器、事件卡 id 與 cost                             |
| `meta.opponentCharaIds` | 對手的角色卡 id                                                         |

勝負在 `ev` 裡名叫 `result` 的那一則：`[時間,"in","result",[{"result":"win"}]]`，是上傳者視角的
`win`／`lose`／`draw`。

其他事件不用處理。遊戲改版時事件會改名或增加，**請原樣存、不要拆進資料表**，之後只要換新的
`ulr-kifu.js`，舊牌譜就能一起修好。

插件送之前就會擋：不是亞城的、中途才開始錄的、缺段的、沒打完的、第 1 回合就結束的（UL.GG 不收）、
少了雙方名字或戰績的。

### 對到 UL.GG 的對戰

用雙方的名字＋BP＋勝平敗場數，不用時間。兩筆實際資料：

| UL.GG 對戰 | 雙方 BP、勝平敗 | UL.GG 時間 | 牌譜 `startedAt` |
| ---------- | --------------- | ---------- | ---------------- |
| #180936    | 完全一致        | 22:01:31   | 22:01:53         |
| #180020    | 完全一致        | 14:28:21   | 14:38:25         |

時間差從 22 秒到 10 分鐘都有，總場數則每打一場就變，兩邊都對上就是同一場。

## 播放

```html
<canvas id="board" width="760" height="680"></canvas>
<script src="ulr-kifu.js"></script>
<script src="viewer.js"></script>
```

```js
const data = await UlrKifu.open(text, "/kifu-pack", otherText);
const textures = await KifuViewer.loadTextures(data.textures, (url) => url);
const viewer = KifuViewer.create(canvas, { replay: data.replay, textures, tables: data.tables });
viewer.show(0); // 第幾步；全部步驟在 data.replay.steps，每步有 text 可以列成清單
KifuViewer.bindHover(canvas, () => viewer); // 滑鼠移上去顯示卡面與說明、點牌堆看剩牌（可不接）
```

- `text`：解開後的 JSONL。
- `otherText`：同一個 `roomHash` 另一個座位的牌譜，沒有就給 `null`。兩邊都有時，對手蓋著的手牌也
  看得到（`data.merged` 是 `true`）；兩份對不上會自動只用第一份。
- 控制列的寫法見 `demo.html`。

⚠ 玩家名稱與步驟文字是**外來內容**，放進網頁一律用 `textContent`，不要用 `innerHTML`。

## 美術包

牌譜裡**沒有圖**，只有用到哪些圖的名字。圖由插件作者整理好交給 UL.GG，**不收玩家上傳的圖**：玩家送來
的圖無法確認內容。

```
kifu-pack/index.json            遊戲版本（新→舊）→ 圖的名字 → 貼圖檔
kifu-pack/tables/<雜湊>.json     當時的資料表（角色、技能、狀態名稱）
kifu-pack/textures/<雜湊>.json   每張圖的切法
kifu-pack/blobs/<雜湊>           圖本體（沒有副檔名）
```

在**平常打遊戲、錄牌譜的那台電腦**跑：

```bash
npm run ulgg:art-pack
```

輸出 `tools/ulgg/dist/kifu-pack.zip`，並印出立繪、卡面、場景各收到多少（缺哪些寫在
`kifu-pack-report.json`）。只讀本機存過的圖，不碰遊戲、不連網路。

- 每次都是完整的一包。檔名就是內容雜湊，UL.GG 的增量更新會自己跳過已經有的。
- 卡面一場只存用到的幾張，這支會把所有場次的併起來。沒在對戰中出現過的卡就沒有，多錄幾場再跑一次。
- **你用「卡面替換」換過的卡不會收進去**：快照存到的是玩家自己的圖。以前裝過、現在拿掉的認不出來，
  只會在同一張卡存到兩種圖時列出來，交出去前請看一眼。
- 遊戲改版後要重跑、重給。
- 缺圖不會壞：先用其他版本的同一張，再沒有就用文字與色塊代替。

播放器與解析器改過時，交接包用 `npx tsx tools/ulgg/build-kifu-kit.mjs <牌譜檔名>` 重出。

## 素材上傳

規格以 <https://ulgg.online/pages/kifu_art_api.php> 為準。只有站方授權的貢獻者能用，素材碼（`ula_`）
跟玩家的上傳碼（`ulk_`）分開。素材碼貼在托盤「戰鬥 › 牌譜」的上傳碼那一格，存好才會出現「素材貢獻」，
確認授權後使用；沒有素材碼的人看不到這一塊。

1. `kifu-art-child.ts`：另一個行程整理素材包（同上面的美術包）。同一張卡面存到兩種圖的整張不收。
2. `kifu-art-upload.ts`：`missing` 問缺哪些 → `put` 逐檔補 → `submit` 送審。每次請求隔 0.6 秒。
   中途停掉沒關係，下次重問就接得上。
3. `kifu-art-page.ts`：自動送一天最多一次，而且 UL.GG 真的缺檔才送（待審件上限 32）。

- v1 不收新字型：UL.GG 沒有的字型從索引拿掉再送。
- 規格寫圖片 8 MiB，但網站入口（nginx）2026-12-31 只收 1 MB。`kifu-art-shrink.ts` 把超過的（角色 cc012 第 3 招的
  8 張特效圖）換成品質 0.95 的 WebP，尺寸不變、約剩三成；其他的不動，重壓會讓 UL.GG 已經有的變成新圖。壓過的留在
  `~/.ulr-companion/battle/ulgg-art-small/`，下次用同一份。
- 還是 413 的：跳過那張與用到它的貼圖，其他照送。
- 429、5xx、連不上會等一下重送同一個；507（待審區滿）與其他 4xx 直接停。401／403 連自動送一起關。

## 隱私

- 牌譜**沒有**：房號、登入憑證、Steam ID、對手沒翻開的手牌、對手的武器與事件卡（對戰中用出來的除外）。
- 牌譜**有**：雙方名稱與戰績，以及上傳者完整的牌組與手牌。開關旁邊直接寫給玩家看，不藏在說明裡。
- 只有雙方都上傳時，才看得到雙方的手牌。
- 對手的 `opponentCharaIds` 包含沒上場的角色。只想顯示亮相過的，就看播放器畫面，不要直接列這個欄位。

牌譜是玩家電腦送來的，**可以造假**。拿來播放沒問題，請不要用它改勝率或排行。
