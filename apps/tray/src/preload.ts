/**
 * 渲染層唯一能碰到的東西
 * ========================
 * §12：畫面拿不到 Node、拿不到檔案系統、也拿不到遊戲。它只能問狀態、
 * 送設定、動配置清單。介面越小，「畫面被塞了一段別人的腳本」的後果越小。
 *
 * ⚠ **不要在這裡加一個通用的 `invoke(channel, ...args)`。** 那等於把整個
 * ipcMain 攤開給渲染層，上面那句話就不成立了。每加一個功能就明確加一個方法。
 */

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("ulr", {
  /** 拿一份完整快照。開視窗時叫一次。 */
  state: () => ipcRenderer.invoke("ulr:state"),
  /** 改設定，回傳新的快照。 */
  setPrefs: (prefs: Record<string, unknown>) => ipcRenderer.invoke("ulr:set-prefs", prefs),
  /** 狀態變了就會被叫。主程序**每次都送整份**，畫的人不必自己合併。 */
  onState: (handler: (snapshot: unknown) => void) => {
    ipcRenderer.on("ulr:state", (_event, snapshot: unknown) => handler(snapshot));
  },

  /** 配置清單。多開的骨架，見 `profiles.ts`。 */
  profiles: {
    add: (from?: string) => ipcRenderer.invoke("ulr:profile-add", from),
    remove: (id: string) => ipcRenderer.invoke("ulr:profile-remove", id),
    edit: (id: string, patch: Record<string, unknown>) =>
      ipcRenderer.invoke("ulr:profile-edit", id, patch),
    /** 開一個綁在這份配置上的新視窗（＝多開）。 */
    launch: (id: string) => ipcRenderer.invoke("ulr:profile-launch", id),
  },

  /**
   * 現在就檢查更新（設置 › 關於）。有新版就下載、不在對戰中就套用並重開。
   * 回一句給畫面看的話。
   */
  checkUpdate: (): Promise<string> => ipcRenderer.invoke("ulr:update-check"),

  /** 換準備中的染色。`null` = 不染色（官方原本的樣子）。 */
  setReadyTint: (tint: number | null) => ipcRenderer.invoke("ulr:set-tint", tint),

  /**
   * 自訂 COST。
   *
   * ⚠ 沒有 `set(path)` —— 路徑一律由主程序的檔案選擇框產生。渲染層能自己指定
   * 讀哪個檔的話，「畫面碰不到檔案系統」那條就破了。
   */
  cost: {
    /** 開檔案選擇框選規則檔。取消的話回傳原本的快照。 */
    pick: () => ipcRenderer.invoke("ulr:cost-pick"),
    /** 停用自訂 COST，回原版數字。 */
    clear: () => ipcRenderer.invoke("ulr:cost-clear"),
    /**
     * 換規則來源：`default`（插件附的、會自己更新）／`file`（自己選的檔）／
     * `off`（原版數字）。
     *
     * ⚠ 收的是一個**列舉值**而不是路徑 —— 同上，渲染層不指定檔案。
     */
    mode: (mode: "default" | "file" | "off") => ipcRenderer.invoke("ulr:cost-mode", mode),
    /** 遊戲畫面上（迪特赫姆、牌組編輯）套不套自訂 COST。規則本身不動。 */
    inGame: (on: boolean) => ipcRenderer.invoke("ulr:cost-in-game", on),
  },

  /**
   * 編輯 COST。
   *
   * ⚠ 這一組刻意**不含任何路徑參數**。`save` 寫的一律是「目前選著的那份規則檔」
   * ——渲染層能指定寫哪個檔的話，「畫面碰不到檔案系統」那條就破了。要換檔案
   * 請走 `cost.pick()` 的檔案選擇框。
   *
   * `load` 沒有併進快照是刻意的：四張表加起來 1186 筆，而快照**每次狀態變動都
   * 整份重送**。塞進去的話，光是連線心跳就會在 IPC 上搬一份 COST 表。
   */
  editor: {
    /** 目前規則的四張表 + 壓 C + 描述欄位 + 卡片名冊。開編輯頁時叫一次。 */
    load: () => ipcRenderer.invoke("ulr:editor-load"),
    /**
     * 存回目前的規則檔。三頁共用這一支：`tables`（編輯 COST）、
     * `compression`（編輯規則）、`meta`（編輯描述）。
     *
     * ⚠ **沒送到的部分會沿用檔案裡原本那份** —— 一頁存檔不該把另一頁的東西
     * 洗掉。少送 `tables` 不是「清空四張表」。
     */
    save: (payload: Record<string, unknown>) => ipcRenderer.invoke("ulr:editor-save", payload),
    /** 從跑著的遊戲重讀一份名冊（中文名 + 原價）。 */
    refreshCatalog: () => ipcRenderer.invoke("ulr:editor-catalog"),
    /**
     * 改上下鍵的幅度並記進配置。回傳主程序夾過的那個值。
     *
     * 不碰遊戲也不碰規則檔，所以畫面可以在玩家一改就叫，不必等按什麼按鈕。
     */
    step: (value: number) => ipcRenderer.invoke("ulr:editor-step", value),
    /**
     * 改「最小單位」檢查的值並記進配置。**0 = 不檢查。**
     *
     * ⚠ 跟 `step` 一樣**不碰規則檔** —— 最小單位不是規則的欄位，是編輯器的
     * 工具設定。作者要宣告它得自己寫進描述欄。
     */
    unit: (value: number) => ipcRenderer.invoke("ulr:editor-unit", value),
  },

  /**
   * 對戰地點。**只剩一支，而且它不碰遊戲。**
   *
   * ⚠ `state` 與 `queue.start`／`queue.stop` 拿掉了（WP-18）：排隊的入口是
   * **遊戲大廳裡那顆「快速比賽」**，而那條路從頭到尾都在主程序裡。畫面這邊
   * 連一支「會替玩家操作遊戲」的方法都不再需要 —— 這正是這個檔頭那句話的
   * 意思：介面越小，「畫面被塞了一段別人的腳本」的後果越小。
   *
   * ⚠ **房名不在這條介面上，檔位也不在。** 房名是主程序照「規則名 + 檔位」
   * 組的（`buildRoomName`），檔位是照牌組算的（`myDeckTier`）。畫面能指定
   * 它們的話，那些值會被送進遊戲封包或配對鍵，而漂掉一個字的症狀是
   * 「開好房卻找不到自己那間」／「明明條件一樣卻永遠配不到」。
   */
  match: {
    /** 改「這一場開在哪」並記進配置。回主程序整理過的那一份。 */
    prefs: (patch: Record<string, unknown>) => ipcRenderer.invoke("ulr:match-prefs", patch),
  },

  /**
   * 隱藏地圖。
   *
   * ⚠ 跟 `match` 那一組**不一樣**：這裡沒有任何一支會替玩家操作遊戲。`set` 只是
   * 改遊戲自己那個下拉選單的內容，開房仍然是玩家在遊戲的對話框上按的。
   */
  /**
   * 牌組的「等候套用」秒數。
   *
   * ⚠ 只是一個偏好 —— 這支不碰遊戲、不碰牌組。切了牌組之後等幾秒才寫進
   * 伺服器由它決定，開戰時會無視它（攔下來立刻寫完再放行）。
   */
  deck: {
    applyDelay: (seconds: number) => ipcRenderer.invoke("ulr:deck-apply-delay", seconds),
    /** 牌組庫的雲端同步開關（同一個角色在不同電腦上同步）。 */
    cloudSync: (on: boolean) => ipcRenderer.invoke("ulr:deck-cloud-sync", on),
    /** 牌組替換模式：`plugin`／`official`／`off`。回傳實際生效的那一個。 */
    mode: (mode: string) => ipcRenderer.invoke("ulr:deck-mode", mode),
    /** 人物篩選的代表卡：`L1`..`L5`／`R`／`off`。回傳實際生效的那一個。 */
    charaPicker: (mode: string) => ipcRenderer.invoke("ulr:chara-picker", mode),
  },

  /** 渦：獎勵標記的狀態與結算通知的模式。 */
  raid: {
    state: () => ipcRenderer.invoke("ulr:raid-state"),
    rewardMode: (mode: string) => ipcRenderer.invoke("ulr:raid-reward-mode", mode),
    share: (on: boolean) => ipcRenderer.invoke("ulr:raid-share", on),
    teamShare: (on: boolean) => ipcRenderer.invoke("ulr:raid-team-share", on),
    autoDelete: (on: boolean) => ipcRenderer.invoke("ulr:raid-auto-delete", on),
    itemShortcut: (on: boolean) => ipcRenderer.invoke("ulr:raid-item-shortcut", on),
    historyButton: (on: boolean) => ipcRenderer.invoke("ulr:raid-history-button", on),
    /** 發現渦時跳過開場動畫。 */
    discoverSkip: (on: boolean) => ipcRenderer.invoke("ulr:raid-discover-skip", on),
    /** 「發現後做什麼」規則表整個開關（關掉時規則留著）。 */
    discoverRulesOn: (on: boolean) => ipcRenderer.invoke("ulr:raid-discover-rules-on", on),
    /** 發現渦的規則：這幾格（`mc1008_02:soul`）都設成 action（keep／public／friends／delete）。 */
    discoverRule: (keys: string[], action: string) =>
      ipcRenderer.invoke("ulr:raid-discover-rule", keys, action),
  },

  /** 任務：物品捷徑與寶箱標註的開關與狀態。 */
  quest: {
    state: () => ipcRenderer.invoke("ulr:quest-state"),
    /** `part`：`stack` 水沙捷徑、`passes` 通行證捷徑。 */
    itemShortcut: (part: "stack" | "passes", on: boolean) =>
      ipcRenderer.invoke("ulr:quest-item-shortcut", part, on),
    treasure: (on: boolean) => ipcRenderer.invoke("ulr:quest-treasure", on),
    /** `part`：`reward` 寶箱面板、`end` 任務結束確認框；`mode`：`show`／`auto`／`hide`。 */
    panel: (part: "reward" | "end", mode: "show" | "auto" | "hide") =>
      ipcRenderer.invoke("ulr:quest-panel", part, mode),
    skipResult: (on: boolean) => ipcRenderer.invoke("ulr:quest-skip-result", on),
  },

  /** 迪特赫姆：物品捷徑、GEM UP、投降的開關與狀態（隱藏地圖走 `stages`）。 */
  diet: {
    state: () => ipcRenderer.invoke("ulr:diet-state"),
    /** `part`：`dietStack` 水捷徑、`gemUp` GEM UP。 */
    toggle: (part: "dietStack" | "gemUp", on: boolean) =>
      ipcRenderer.invoke("ulr:diet-toggle", part, on),
    /**
     * `part`：`noConfirm` 迪城投降不確認、`outside` 投降鈕放 MENU 外面（渦、亞城也算）、
     * `winSkip` 迪城對手投降時直接到獎勵遊戲。
     */
    surrender: (part: "noConfirm" | "outside" | "winSkip", on: boolean) =>
      ipcRenderer.invoke("ulr:surrender-option", part, on),
  },

  /** 獎勵遊戲：物品捷徑的三選一、差距大時先用哪一種、狀態。 */
  bonus: {
    state: () => ipcRenderer.invoke("ulr:bonus-state"),
    /** `off` 無捷徑、`above` 按鈕左上、`cover` 蓋在使用物品上。 */
    mode: (mode: "off" | "above" | "cover") => ipcRenderer.invoke("ulr:bonus-mode", mode),
    /** `order`：`heather5` 石楠5、`clover` 四葉草、`star` 跳越星。 */
    order: (order: "heather5" | "clover" | "star") => ipcRenderer.invoke("ulr:bonus-order", order),
    /** High／Low 跟下一個卡片、得到卡片一起顯示。 */
    highLow: (on: boolean) => ipcRenderer.invoke("ulr:bonus-highlow", on),
    /** 跳過擲骰動畫。 */
    fast: (on: boolean) => ipcRenderer.invoke("ulr:bonus-fast", on),
    rescueFast: (on: boolean) => ipcRenderer.invoke("ulr:bonus-rescue-fast", on),
    /** 結束後不看第二次結算。 */
    skipEnd: (on: boolean) => ipcRenderer.invoke("ulr:bonus-skip-end", on),
    /** 自動爬星：整份設定（開關＋勝場、敗場兩組目標）；主程序會整理成合法的再存。 */
    climb: (config: unknown) => ipcRenderer.invoke("ulr:bonus-climb", config),
  },

  /**
   * 模組：卡面替換。
   *
   * ⚠ 沒有任何一支收路徑或檔案內容 —— 資料夾在哪由主程序定，圖是玩家自己
   * 用檔案總管放進去的。畫面只能說「開那個資料夾」「開空框資料夾」「重讀」。
   */
  mods: {
    cardsState: () => ipcRenderer.invoke("ulr:mods-cards-state"),
    cardsOpen: () => ipcRenderer.invoke("ulr:mods-cards-open"),
    cardsOpenBlanks: () => ipcRenderer.invoke("ulr:mods-cards-open-blanks"),
    cardsReload: () => ipcRenderer.invoke("ulr:mods-cards-reload"),
  },

  stages: {
    state: () => ipcRenderer.invoke("ulr:stages-state"),
    set: (on: boolean) => ipcRenderer.invoke("ulr:stages-set", on),
    /** 重新推一次。給「等太久放棄了」那個狀態的按鈕。 */
    retry: () => ipcRenderer.invoke("ulr:stages-retry"),
  },

  /** 開機啟動那組全域選項。 */
  setOptions: (patch: Record<string, unknown>) => ipcRenderer.invoke("ulr:options", patch),

  /** 開外部連結。主程序那端有白名單。 */
  openExternal: (url: string) => ipcRenderer.invoke("ulr:open-external", url),

  /**
   * 把「要填進 Steam 啟動選項的那一行」放進剪貼簿。
   *
   * ⚠ **刻意不收參數。** 字串由主程序決定，畫面只能說「複製那一行」——
   * 見檔頭：介面越小，畫面被塞了一段別人的腳本時的後果越小。
   */
  copyDebugFlag: () => ipcRenderer.invoke("ulr:copy-debug-flag"),

  /** 這份配置接哪一種客戶端。換了插件會自己重開。 */
  setClientKind: (kind: string) => ipcRenderer.invoke("ulr:client-kind", kind),
  browser: {
    /** `"extensions"` = 開擴充功能頁；不給 = 新分頁。只收這兩種。 */
    open: (page?: "extensions") => ipcRenderer.invoke("ulr:browser-open", page),
    /** 指定 `"chrome"`／`"edge"` 開它的專用設定檔，不管這份配置接哪一種。 */
    launch: (family: "chrome" | "edge", page?: "extensions") =>
      ipcRenderer.invoke("ulr:browser-launch", family, page),
    /** 在桌面放「ULR Chrome／ULR Edge」捷徑。 */
    shortcut: (family: "chrome" | "edge") => ipcRenderer.invoke("ulr:browser-shortcut", family),
    /** 捷徑「目標」整行放進剪貼簿。 */
    copyTarget: (family: "chrome" | "edge") =>
      ipcRenderer.invoke("ulr:browser-copy-target", family),
    saveCmd: () => ipcRenderer.invoke("ulr:browser-save-cmd"),
  },
  steamExt: {
    install: () => ipcRenderer.invoke("ulr:steam-ext-install"),
  },

  /**
   * 牌譜（戰鬥 › 牌譜、播放器視窗）。
   *
   * ⚠ 收的是**清單裡的檔名**，不是路徑 —— 主程序只認 `~/.ulr-companion/battle/kifu` 裡有的。
   */
  kifu: {
    /** 錄過的牌譜（新的在前）。`kind`：只列這一類（quest／raid／alexandria／dietherm），不給＝全部 */
    list: (kind?: string | null) => ipcRenderer.invoke("ulr:kifu-list", kind ?? null),
    /** 開播放器視窗放這一份 */
    play: (file: string) => ipcRenderer.invoke("ulr:kifu-play", file),
    /** 在遊戲畫面上放這一份（戰鬥中不開） */
    playInGame: (file: string) => ipcRenderer.invoke("ulr:kifu-play-ingame", file),
    /** 播放器視窗現在要放哪一份 */
    current: () => ipcRenderer.invoke("ulr:kifu-current"),
    /** 一份牌譜的播放資料（逐步盤面＋當時的貼圖與資料表） */
    data: (file: string) => ipcRenderer.invoke("ulr:kifu-data", file),
    /** 播放器開著時換了一份 */
    onFile: (handler: (file: string) => void) => {
      ipcRenderer.on("ulr:kifu-file", (_event, file: string) => handler(file));
    },
    /** 錄不錄 */
    record: (on: boolean) => ipcRenderer.invoke("ulr:kifu-record", on),
    /** 哪些場要錄（quest／duel／raid 各選一種），回存好的 */
    modes: (modes: unknown) => ipcRenderer.invoke("ulr:kifu-modes", modes),
    /** 記牌面板開不開 */
    counter: (on: boolean) => ipcRenderer.invoke("ulr:card-counter", on),
    /**
     * 上傳到 UL.GG。每一支都回那一塊的新狀態。
     *
     * ⚠ 上傳碼只進不出：畫面能存、能清，問不到內容。
     */
    upload: {
      state: () => ipcRenderer.invoke("ulr:kifu-upload-state"),
      /** 亞城打完自動傳 */
      enable: (on: boolean) => ipcRenderer.invoke("ulr:kifu-upload-enable", on),
      /** 存上傳碼；`null` 清掉 */
      token: (token: string | null) => ipcRenderer.invoke("ulr:kifu-upload-token", token),
      /** 補傳清單裡選的那幾場 */
      files: (files: string[]) => ipcRenderer.invoke("ulr:kifu-upload-files", files),
      /** 還沒傳的都不傳了 */
      cancel: () => ipcRenderer.invoke("ulr:kifu-upload-cancel"),
      /** 停住之後再試 */
      resume: () => ipcRenderer.invoke("ulr:kifu-upload-resume"),
    },
    /** 遊戲素材送 UL.GG 審查（站方授權的貢獻者）。每支都回新的狀態；素材碼一樣只進不出。 */
    art: {
      state: () => ipcRenderer.invoke("ulr:kifu-art-state"),
      enable: (on: boolean) => ipcRenderer.invoke("ulr:kifu-art-enable", on),
      token: (token: string | null) => ipcRenderer.invoke("ulr:kifu-art-token", token),
      run: () => ipcRenderer.invoke("ulr:kifu-art-run"),
      cancel: () => ipcRenderer.invoke("ulr:kifu-art-cancel"),
    },
  },
});
