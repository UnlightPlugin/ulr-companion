# 牌譜上傳：給 ulgg 的交接文件

讓 ulgg 的對戰紀錄頁（`fight_detail.php`）能播放戰鬥回放。

**現況（2026-12-30）**：插件已經會錄牌譜，播放器也有。**上傳還沒做**——要等 ulgg 開好下面的接收
端點，插件再接上去。網址與欄位都是提案，ulgg 想改就改，改完告訴插件作者。

## 分工

| 誰   | 做什麼                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------- |
| 插件 | 打完後把牌譜送到 ulgg；玩家自己開啟，預設關                                                     |
| ulgg | 收下、存檔、對到自己的對戰紀錄、在頁面上播放                                                    |
| 附件 | `ulr-kifu.js`（解析）、`viewer.js`（畫面）、`demo.html`（完整範例）、`sample.jsonl`（實戰樣本） |

ulgg 伺服器**不需要看懂戰鬥內容**：檢查第一行、存檔就好，解析全部在瀏覽器裡做。

先看成果：在附件資料夾執行 `php -S localhost:8000`，開 `http://localhost:8000/demo.html`。

## 上傳

```
POST https://ulgg.online/api/kifu_upload.php
Content-Type: application/x-ndjson
Content-Encoding: gzip
X-ULGG-Token: <玩家的上傳碼>

<gzip 過的 JSONL>
```

一次一場。實測三場亞城：gzip 後約 23～39 KB，解開 0.4～0.8 MB。

- **上傳碼**：玩家在 ulgg 個人頁產生，貼進插件。這樣知道是誰傳的，也能刪除與停用。
  請另外提供「重新產生」，舊的立刻失效。
- PHP 不會自動解開請求的 gzip：讀 `php://input` 再 `gzdecode($raw, 4 * 1024 * 1024)`。
  第二個參數是解開後的上限，一定要給，否則很小的檔可以解出好幾 GB。

### 回應

成功（`200`）：

```json
{
  "ok": true,
  "id": "k_8f3a2c",
  "url": "https://ulgg.online/pages/replay.php?id=k_8f3a2c",
  "duplicate": false,
  "fight_id": 180936
}
```

- `duplicate`：這一場這個座位已經有了。**照樣回 200 與原本的 id**——插件斷線重傳會遇到。
- `fight_id`：對到的 ulgg 對戰，沒對到回 `null`。

失敗：`{ "ok": false, "reason": "..." }`

| 狀態碼 | `reason`                           | 插件怎麼做                |
| ------ | ---------------------------------- | ------------------------- |
| 400    | `bad_format`、`unsupported_format` | 不重傳                    |
| 401    | `bad_token`                        | 停止上傳，請玩家重貼      |
| 413    | `too_large`                        | 不重傳                    |
| 422    | `not_accepted`                     | 不重傳                    |
| 429    | `rate_limited`                     | 照 `Retry-After` 秒數再試 |
| 5xx    | 任意                               | 晚點再試，最多 5 次       |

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
| `format`                | 目前是 `1`，不認得的請回 `unsupported_format`                           |
| `startedAt`             | 進戰鬥畫面的時刻                                                        |
| `meta.side`             | 上傳者的座位，`A` 或 `B`                                                |
| `meta.rule`             | `ranked`＝亞歷山卓城、`duel`＝迪特赫姆                                  |
| `meta.stage`            | 地點代號（`000`～）                                                     |
| `meta.roomHash`         | 場次鑰匙，16 個十六進位字。**同一場兩個玩家算出來一樣**，看不出原始房號 |
| `meta.players.A` / `.B` | `name`、`level`、`bp`、`win`、`lose`、`draw`（**開打前**的數字）        |
| `meta.ownDeck`          | 上傳者的牌組：角色、武器、事件卡 id 與 cost                             |
| `meta.opponentCharaIds` | 對手的角色卡 id                                                         |

勝負在 `ev` 裡名叫 `result` 的那一則：`[時間,"in","result",[{"result":"win"}]]`，是上傳者視角的
`win`／`lose`／`draw`。

其他事件不用處理。遊戲改版時事件會改名或增加，**請原樣存、不要拆進資料表**，之後只要換新的
`ulr-kifu.js`，舊牌譜就能一起修好。

### 收到時檢查

1. 解開後不超過 4 MB，第一行是 `t: "start"`、`format: 1`。
2. `side` 是 `A`／`B`，`rule` 是 `ranked`／`duel`，`roomHash` 符合 `^[0-9a-f]{16}$`。
3. `meta.partial` 是 `false`（從頭錄到尾），而且有 `result`。

插件送之前也會擋：中途才開始錄的、缺段的、沒打完的、第 1 回合就結束的（投降互刷）都不送。

## 存檔

```sql
CREATE TABLE kifu (
  id          VARCHAR(16) PRIMARY KEY,
  room_hash   CHAR(16)    NOT NULL,
  side        CHAR(1)     NOT NULL,
  uploader_id INT         NOT NULL,
  fight_id    INT         NULL,
  rule        VARCHAR(16) NOT NULL,
  stage       VARCHAR(8)  NULL,
  started_at  BIGINT      NOT NULL,
  created_at  DATETIME    NOT NULL,
  UNIQUE KEY (room_hash, side),
  KEY (fight_id)
);
```

牌譜本體把收到的 gzip 原樣存成檔案，檔名用自己產生的 `id`，不要用上傳內容裡的字串。

### 對到 ulgg 的對戰

**用雙方的名字＋BP＋勝平敗場數，不要用時間。** 兩筆實際資料：

| ulgg 對戰 | 雙方 BP、勝平敗 | ulgg 時間 | 牌譜 `startedAt` |
| --------- | --------------- | --------- | ---------------- |
| #180936   | 完全一致        | 22:01:31  | 22:01:53         |
| #180020   | 完全一致        | 14:28:21  | 14:38:25         |

時間差從 22 秒到 10 分鐘都有，總場數則每打一場就變，兩邊都對上就是同一場。A／B 座位不一定等於
ulgg 的左右順序，兩種都要比。ulgg 可能比牌譜晚收到對戰，沒對到的請之後再補。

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
KifuViewer.bindHover(canvas, () => viewer); // 滑鼠移到角色、技能、狀態上顯示卡面與說明（可不接）
```

- `text`：解開後的 JSONL。提供 `GET /api/kifu.php?id=…`，加上 `Content-Encoding: gzip` 直接送原檔，
  瀏覽器會自己解開。
- `otherText`：同一個 `roomHash` 另一個座位的牌譜，沒有就給 `null`。兩邊都有時，對手蓋著的手牌也
  看得到（`data.merged` 是 `true`）；兩份對不上會自動只用第一份。
- 控制列的寫法見 `demo.html`。

⚠ 玩家名稱與步驟文字是**外來內容**，放進網頁一律用 `textContent`，不要用 `innerHTML`。

## 美術包

牌譜裡**沒有圖**，只有用到哪些圖的名字。圖放在 `/kifu-pack`，由插件作者整理好交給 ulgg，**不收玩家
上傳的圖**：玩家送來的圖無法確認內容。

```
kifu-pack/index.json            遊戲版本 → 圖的名字 → 貼圖檔
kifu-pack/tables/<雜湊>.json     當時的資料表（角色、技能、狀態名稱）
kifu-pack/textures/<雜湊>.json   每張圖的切法
kifu-pack/blobs/<雜湊>           圖本體（沒有副檔名）
```

- `blobs` 請送 `Content-Type: image/webp`。檔名就是內容雜湊，可以永久快取。
- 附件的 `pack/` 只有樣本那一場的圖。完整的包另外給，遊戲改版後要更新。
- 缺圖不會壞：先用其他版本的同一張，再沒有就用文字與色塊代替。大張角色卡圖只收過插件作者對戰中
  出現過的，缺的會比較多。

## 隱私

- 牌譜**沒有**：房號、登入憑證、Steam ID、對手沒翻開的手牌、對手的武器與事件卡（對戰中用出來的除外）。
- 牌譜**有**：雙方名稱與戰績，以及上傳者完整的牌組與手牌。
- 只有雙方都上傳時，才看得到雙方的手牌。
- 對手的 `opponentCharaIds` 包含沒上場的角色。只想顯示亮相過的，就看播放器畫面，不要直接列這個欄位。
- 請讓上傳者能刪除自己的牌譜。

牌譜是玩家電腦送來的，**可以造假**。拿來播放沒問題，請不要用它改勝率或排行。

## 需要 ulgg 決定

1. 端點網址與上傳碼的做法，照上面可以嗎？
2. 先只收亞歷山卓城，還是迪特赫姆也收？建議先收亞城：ulgg 已經有對應的對戰頁。
3. 保存多久？以每場 40 KB 算，一萬場約 400 MB。
4. 被錄到的對手要求下架時怎麼處理？

## 測試

`sample.jsonl.gz` 可以直接拿來打端點（名字、戰績、頭像與場次鑰匙已經換掉，所以對不到真的對戰）：

```bash
curl -X POST https://ulgg.online/api/kifu_upload.php \
  -H "Content-Type: application/x-ndjson" -H "Content-Encoding: gzip" \
  -H "X-ULGG-Token: 測試碼" --data-binary @sample.jsonl.gz
```

要確認的：正常上傳回 200；同一份再傳一次回同一個 `id` 與 `duplicate: true`；錯的上傳碼回 401；把檔案
截掉一半回 400；`demo.html` 換成從端點讀回來的內容照樣能播。
