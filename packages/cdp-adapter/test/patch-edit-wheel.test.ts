/**
 * 牌組編輯的滾輪翻頁與切牌組
 *
 * 把產出來的那一串字原封不動 `new Function` 起來跑。假場景照 2026-12-25 實機：
 * refresh 銷毀 card_displayed 裡的卡、換一個新陣列、重建 18 張、最後叫 chara_card_refresh；
 * 場景重進時實例與 input 不變，只有監聽被清掉。
 *
 * 要抓的坑：
 * 1. 換頁前游標底下那張卡要先收到 pointerout（不然說明浮框黏著）
 * 2. 拖著卡、角色一覽開著、有東西蓋在上面、游標在外面：都不動
 * 3. 觸控板的小數字要累積；併成一個事件的好幾格要跳好幾頁
 * 4. 看過的頁不再重建，藏著的卡點不到；別人重畫過就整批作廢並銷毀，不留舊卡
 * 5. 預熱一次一格、眼前那一頁原封不動；按著滑鼠時停；卡面跟官方對不上就不預熱
 * 6. 藏著的頁不留墊底那份與數字的畫布；顯示後補回來，正被拖的馬上補
 * 7. 離開再進牌組編輯要重掛；重裝只留一個監聽；拆掉要收乾淨
 */

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEditWheelPatchScript,
  EDIT_WHEEL_MAX_PAGES,
  EDIT_WHEEL_SCRIPT_VERSION,
  EDIT_WHEEL_STATUS_EXPRESSION,
  EDIT_WHEEL_UNINSTALL_EXPRESSION,
  parseEditWheelStatus,
} from "@ulr/cdp-adapter";

class Obj extends EventEmitter {
  scene: object | undefined = {};
  parentContainer: unknown = null;
  visible = true;
  input = { enabled: true };
  depth = 0;
  scaleX = 1;
  scaleY = 1;
  originX = 0.5;
  originY = 0.5;
  alpha = 1;
  constructor(
    readonly type = "Image",
    public x = 0,
    public y = 0,
  ) {
    super();
  }
  setVisible(v: boolean): this {
    this.visible = v;
    return this;
  }
  setDepth(d: number): this {
    this.depth = d;
    return this;
  }
  setScale(x: number, y: number): this {
    this.scaleX = x;
    this.scaleY = y;
    return this;
  }
  setOrigin(x: number, y: number): this {
    this.originX = x;
    this.originY = y;
    return this;
  }
  setAlpha(a: number): this {
    this.alpha = a;
    return this;
  }
  destroy(): void {
    this.scene = undefined;
    this.removeAllListeners();
  }
}

class TextObj extends Obj {
  canvas = { width: 246, height: 448 };
  constructor(
    x = 0,
    y = 0,
    public text = "",
    readonly style: object = {},
  ) {
    super("Text", x, y);
  }
  setText(t: string): this {
    this.text = t;
    return this;
  }
}

class Card extends Obj {
  zone = new Obj("Zone");
  list: Obj[];
  constructor(
    readonly label: string,
    x = 0,
    y = 0,
  ) {
    super("Container", x, y);
    this.zone.parentContainer = this;
    this.zone.input.enabled = false;
    this.list = [this.zone, new TextObj(0, 0, "5")];
  }
}

interface Shown {
  card_id: number;
  card_base: Obj & { list?: Obj[] };
  card: Card;
  stock_label: Obj;
  stock_max: Obj;
  stock_now: Obj;
  penalty: Obj[];
}

/** 遊戲的兩個 webpack 模組：畫卡面的 create_card、建格線卡的 create。 */
let made = 0;
const factory = {
  create_card(sc: Edit, id: number, _t: number, _s: number, x: number, y: number): Card {
    made++;
    return new Card(`${sc.look}${id}`, x, y);
  },
};
const gridCards = {
  create(sc: Edit, id: number, x: number, y: number, _qty: number): Card {
    const c = factory.create_card(sc, id, 1, 1, x, y);
    c.setScale(0.5, 0.5).setDepth(10);
    c.zone.input.enabled = true;
    c.zone.on("pointerdown", () => {
      sc.card_clicked = c;
      sc.card_clicked_data = { card_id: id };
    });
    c.zone.on("pointerout", () => (sc.tooltip = false));
    return c;
  },
};
/** 長得像但不是格線用的那支（牌組裡的卡），不能認錯。 */
const deckCards = {
  create(sc: Edit): void {
    sc.tooltip = true;
  },
};

function webpackChunk(): unknown[] {
  const mods: Record<string, object> = {
    1: { G: deckCards },
    2: { J: gridCards },
    3: { T: factory },
  };
  const req = Object.assign((id: string) => mods[id], {
    m: { 1: "card_infomation", 2: "card_infomation", 3: "create_card" },
  });
  const chunk: unknown[] = [];
  chunk.push = (entry: unknown) => {
    (entry as [unknown, unknown, (r: unknown) => void])[2](req);
    return 0;
  };
  return chunk;
}

/** 一頁 18 張、卡 id 從 1 起跳。最後一頁也是滿的。 */
class Edit {
  active = true;
  scene = { isActive: () => this.active };
  activePointer = { worldX: 66, worldY: 115, isDown: false };
  input = Object.assign(new EventEmitter(), { enabled: true, activePointer: this.activePointer });
  category = "chara";
  [key: string]: unknown;
  chara_page = 1;
  chara_card: { card_id: number; quantity: number }[] = [];
  event_page = 1;
  event_page_max = 1;
  card_clicked: unknown = undefined;
  card_clicked_data: unknown = undefined;
  tooltip = false;
  /** 換篩選／換牌組後卡面不同，拿來認舊卡。 */
  look = "a";
  builds: number[] = [];
  card_displayed: Shown[] = [];
  page_now = new TextObj();
  page_btn_text = new TextObj();
  deck_chara = [new Card("deck")];
  deck_prev = new Obj();
  deck_next = new Obj();
  deckMoves: number[] = [];
  cache = {
    json: { get: () => Array.from({ length: 2000 }, (_, i) => ({ id: i + 1, kind: 0 })) },
  };
  add = {
    text: (x: number, y: number, t: unknown, style: object) => new TextObj(x, y, String(t), style),
    image: (x: number, y: number) => new Obj("Image", x, y),
    container: (x: number, y: number) =>
      Object.assign(new Obj("Container", x, y), { list: [] as Obj[] }),
  };

  constructor(pages = 10) {
    this.setPages(pages);
    this.deck_prev.on("pointerup", () => this.deckMoves.push(-1));
    this.deck_next.on("pointerup", () => this.deckMoves.push(1));
    this.deck_chara[0]!.zone.on("pointerout", () => (this.tooltip = false));
    this.refresh();
    this.builds = [];
  }

  setPages(pages: number): void {
    this.chara_card = Array.from({ length: pages * 18 }, (_, i) => ({
      card_id: i + 1,
      quantity: 1,
    }));
  }
  chara_page_max = 1;

  refresh(): void {
    for (const d of this.card_displayed) {
      for (const o of [d.card_base, d.card, d.stock_label, d.stock_max, d.stock_now, ...d.penalty])
        o.destroy();
    }
    this.builds.push(this.chara_page);
    this.chara_page_max = Math.max(1, Math.ceil(this.chara_card.length / 18));
    this.card_displayed = [];
    const style = {
      fontFamily: "BradleyGratis",
      fontSize: 18,
      resolution: 2,
      color: "black",
      stroke: "white",
      strokeThickness: 1,
    };
    for (let t = 0; t < 18; t++) {
      const it = this.chara_card[18 * (this.chara_page - 1) + t];
      if (it === undefined) continue;
      const x = (t % 6) * 88;
      const y = 122 * Math.trunc(t / 6);
      const card = gridCards.create(this, it.card_id, 66 + x, 115 + y, it.quantity);
      const num = (at: number): Obj =>
        this.add
          .text(at + x, 151 + y, it.quantity, style)
          .setOrigin(0.5, 0.5)
          .setDepth(11);
      this.card_displayed.push({
        card_id: it.card_id,
        card,
        card_base: factory
          .create_card(this, it.card_id, 1, 1, 66 + x, 115 + y)
          .setScale(0.5, 0.5)
          .setAlpha(0.5),
        stock_label: this.add
          .image(108 + x, 145 + y)
          .setOrigin(1, 0)
          .setDepth(11),
        stock_max: num(99),
        stock_now: num(75),
        penalty: [],
      });
    }
    this.page_now.setText(String(this.chara_page));
    this.page_btn_text.setText(String(this.chara_page));
    this.chara_card_refresh();
  }

  chara_card_refresh(): void {
    for (const d of this.card_displayed) {
      for (const o of d.penalty) o.destroy();
      d.penalty = [new Obj()];
    }
  }

  get shown(): Shown {
    return this.card_displayed[0]!;
  }
  get zone(): Obj {
    return this.shown.card.zone;
  }

  /** 眼前這一頁（第 page 頁、look 那一批卡）真的看得到、點得到、頁碼對。 */
  expectShowing(look: string, page: number): void {
    expect(this.card_displayed.map((d) => d.card.label)).toEqual(
      Array.from({ length: 18 }, (_, i) => `${look}${18 * (page - 1) + i + 1}`),
    );
    for (const d of this.card_displayed) {
      expect(d.card.visible && d.card_base.visible && d.stock_now.visible).toBe(true);
      expect(d.card.zone.input.enabled).toBe(true);
      expect(d.penalty).toHaveLength(1);
    }
    expect(this.chara_page).toBe(page);
    expect(this.page_now.text).toBe(String(page));
    expect(this.page_btn_text.text).toBe(String(page));
  }

  /** 在格線的卡上滾一下。 */
  wheel(dy: number, over: unknown[] = [this.zone], at: object = {}): void {
    this.input.emit("wheel", { worldX: 66, worldY: 115, isDown: false, ...at }, over, 0, dy, 0);
  }

  /** 在牌組上滾一下。 */
  wheelDeck(dy: number, over: unknown[] = [this.deck_chara[0]!.zone], at: object = {}): void {
    this.wheel(dy, over, { worldX: 185, worldY: 523, ...at });
  }
}

interface FakeWindow {
  game: { scene: { keys: { Edit: Edit } } };
  __ulrCharaPicker?: { overlay: unknown };
  __ulrEditWheel?: unknown;
  webpackChunkgame?: unknown[];
}

let win: FakeWindow;
let sc: Edit;

function run(code: string): string {
  // eslint-disable-next-line no-new-func
  return new Function("window", `return ${code}`)(win) as string;
}

function settle(ms = 1000): void {
  vi.advanceTimersByTime(ms);
}

/** 查得到遊戲建卡函式的版本（預熱會動）。 */
function setupWarm(pages = 10): void {
  run(EDIT_WHEEL_UNINSTALL_EXPRESSION);
  sc = new Edit(pages);
  win = { game: { scene: { keys: { Edit: sc } } }, webpackChunkgame: webpackChunk() };
  made = 0;
  run(buildEditWheelPatchScript());
}

function status(): { reason: string | null } {
  return parseEditWheelStatus(run(EDIT_WHEEL_STATUS_EXPRESSION));
}

function pagesHeld(): number[] {
  return Object.keys((win.__ulrEditWheel as { pages: object }).pages).map(Number);
}

beforeEach(() => {
  vi.useFakeTimers();
  sc = new Edit();
  win = { game: { scene: { keys: { Edit: sc } } } };
  run(buildEditWheelPatchScript());
});

afterEach(() => {
  run(EDIT_WHEEL_UNINSTALL_EXPRESSION);
  vi.useRealTimers();
});

// 下面到「預熱」之前，都是查不到建卡函式的退路：沒看過的頁照官方 refresh 畫
describe("滾輪翻頁", () => {
  it("往下下一頁、往上上一頁，頭尾相接", () => {
    sc.wheel(100);
    sc.expectShowing("a", 2);
    settle();
    sc.wheel(-100);
    sc.expectShowing("a", 1);
    settle();
    sc.wheel(-100);
    sc.expectShowing("a", 10);
    settle();
    sc.wheel(100);
    sc.expectShowing("a", 1);
  });

  it("卡跟卡的縫隙、最後一頁的空位也算", () => {
    sc.wheel(100, []);
    expect(sc.chara_page).toBe(2);
  });

  it("翻頁前先關掉游標底下那張卡的說明；沒翻就不動", () => {
    sc.tooltip = true;
    sc.wheel(10);
    expect(sc.tooltip).toBe(true);
    sc.wheel(100);
    expect(sc.tooltip).toBe(false);
  });

  it("連滾：一格一頁，不丟", () => {
    for (let i = 0; i < 4; i++) sc.wheel(100);
    expect(sc.chara_page).toBe(5);
  });

  it("瀏覽器併成一個事件的三格：直接跳三頁，中間的不畫", () => {
    sc.wheel(300);
    sc.expectShowing("a", 4);
    expect(sc.builds).toEqual([4]);
  });

  it("縮放過的一格（80）也是一頁", () => {
    sc.wheel(80);
    sc.wheel(80);
    expect(sc.chara_page).toBe(3);
  });

  it("觸控板的小數字累積到一格才翻；停下來、換方向零頭不算", () => {
    for (let i = 0; i < 9; i++) sc.wheel(10);
    expect(sc.chara_page).toBe(1);
    sc.wheel(10);
    expect(sc.chara_page).toBe(2);
    settle();
    for (let i = 0; i < 9; i++) sc.wheel(10);
    settle();
    sc.wheel(10);
    expect(sc.chara_page).toBe(2);
    for (let i = 0; i < 9; i++) sc.wheel(-10);
    expect(sc.chara_page).toBe(2);
  });
});

describe("存著看過的頁", () => {
  it("翻回來不重建，是同一批卡；藏著的看不到也點不到", () => {
    const first = sc.shown;
    sc.wheel(100);
    expect(first.card.scene).toBeDefined();
    expect(first.card.visible).toBe(false);
    expect(first.card.zone.input.enabled).toBe(false);
    expect(first.penalty).toHaveLength(0);
    sc.wheel(-100);
    expect(sc.shown).toBe(first);
    sc.expectShowing("a", 1);
    expect(sc.builds).toEqual([2]);
  });

  it("原本就藏著的（已放進牌組的底卡）翻回來還是藏著", () => {
    const first = sc.shown;
    first.card_base.setVisible(false);
    sc.wheel(100);
    sc.wheel(-100);
    expect(first.card_base.visible).toBe(false);
  });

  it("別人重畫過：存的整批作廢、銷毀，不會翻出舊卡", () => {
    const first = sc.shown;
    sc.wheel(100);
    sc.look = "b";
    sc.refresh();
    sc.wheel(-100);
    sc.expectShowing("b", 1);
    settle(5000);
    expect(first.card.scene).toBeUndefined();
  });

  it("存的卡被場景銷毀了就重建", () => {
    const first = sc.shown;
    sc.wheel(100);
    first.card.destroy();
    sc.wheel(-100);
    sc.expectShowing("a", 1);
    expect(sc.shown).not.toBe(first);
  });

  it("頁數多的時候只留上限那麼多，丟的有銷毀", () => {
    sc.setPages(60);
    sc.refresh();
    const seen: Card[] = [sc.shown.card];
    for (let i = 0; i < 40; i++) {
      sc.wheel(100);
      seen.push(sc.shown.card);
    }
    settle(20_000);
    expect(seen.filter((c) => c.scene !== undefined)).toHaveLength(EDIT_WHEEL_MAX_PAGES + 1);
    sc.expectShowing("a", 41);
  });
});

describe("預熱", () => {
  beforeEach(() => setupWarm());

  it("沒滾過也會自己把附近幾頁畫好，眼前那一頁原封不動，不叫官方重畫", () => {
    const now = sc.card_displayed;
    settle(10_000);
    expect(status().reason).toBeNull();
    expect(pagesHeld().sort((x, y) => x - y)).toEqual([2, 3, 4, 5, 6, 8, 9, 10]);
    expect(sc.card_displayed).toBe(now);
    sc.expectShowing("a", 1);
    expect(sc.builds).toEqual([]);
  });

  it("預熱好的頁翻過去：卡、位置、數量都對，不必再畫 card", () => {
    settle(10_000);
    made = 0;
    sc.wheel(100);
    expect(made).toBe(0);
    sc.expectShowing("a", 2);
    expect(sc.card_displayed.map((d) => [d.card.x, d.card.y]).slice(5, 8)).toEqual([
      [506, 115],
      [66, 237],
      [154, 237],
    ]);
    expect(sc.builds).toEqual([]);
  });

  it("一次只畫一格", () => {
    settle(350);
    const before = made;
    vi.advanceTimersByTime(16);
    expect(made - before).toBeLessThanOrEqual(1);
  });

  it("畫到一半就翻過去：補完再顯示", () => {
    settle(450);
    expect(pagesHeld()).toEqual([]);
    sc.wheel(100);
    sc.expectShowing("a", 2);
    expect(sc.builds).toEqual([]);
  });

  it.each([
    ["按著滑鼠", () => (sc.activePointer.isDown = true)],
    ["拖著卡", () => (sc.card_clicked_data = {})],
    ["角色一覽開著", () => (win.__ulrCharaPicker = { overlay: {} })],
  ])("%s：停下來，放開再繼續", (_name, act) => {
    settle(400);
    act();
    vi.advanceTimersByTime(60);
    made = 0;
    settle(3000);
    expect(made).toBe(0);
    sc.activePointer.isDown = false;
    sc.card_clicked_data = undefined;
    delete win.__ulrCharaPicker;
    settle(10_000);
    expect(pagesHeld()).toHaveLength(8);
  });

  it("換篩選之後丟掉舊的、照新的重新預熱", () => {
    settle(10_000);
    sc.look = "b";
    sc.setPages(4);
    sc.refresh();
    settle(10_000);
    expect(pagesHeld().sort()).toEqual([2, 3, 4]);
    sc.wheel(-100);
    sc.expectShowing("b", 4);
  });

  it("清單跟眼前這一頁對不上：不猜，照官方畫", () => {
    settle(100);
    sc.card_displayed[0]!.card_id = 999;
    settle(5000);
    expect(pagesHeld()).toEqual([]);
    sc.wheel(100);
    expect(sc.builds).toEqual([2]);
  });

  it("遊戲改版、卡面結構跟我們畫的不一樣：不預熱，翻頁照官方", () => {
    for (const d of sc.card_displayed) d.stock_label.setDepth(99);
    settle(5000);
    expect(pagesHeld()).toEqual([]);
    expect(status().reason).toContain("對不上");
    sc.wheel(100);
    sc.expectShowing("a", 2);
    expect(sc.builds).toEqual([2]);
  });
});

describe("藏著的頁不佔記憶體", () => {
  beforeEach(() => setupWarm());

  const text = (d: Shown): TextObj => d.card.list[1] as TextObj;
  const isReal = (d: Shown): boolean => d.card_base instanceof Card;

  it("墊底那份換成空的、數字的畫布放掉；看過的頁也一樣", () => {
    settle(10_000);
    const first = sc.card_displayed;
    sc.wheel(100);
    settle(10_000);
    expect(first.some(isReal)).toBe(false);
    expect(first.every((d) => text(d).canvas.width === 0)).toBe(true);
  });

  it("顯示之後墊底那份補回來，半透明、原位", () => {
    settle(10_000);
    sc.wheel(100);
    expect(sc.card_displayed.some(isReal)).toBe(false);
    settle(2000);
    expect(sc.card_displayed.every(isReal)).toBe(true);
    const d = sc.card_displayed[7]!;
    expect([d.card_base.x, d.card_base.y, d.card_base.alpha, d.card_base.scaleX]).toEqual([
      154, 237, 0.5, 0.5,
    ]);
  });

  it("還沒補完就拖卡：正被拖的那一張馬上補", () => {
    settle(10_000);
    sc.wheel(100);
    const d = sc.card_displayed[17]!;
    d.card.zone.emit("pointerdown");
    sc.activePointer.isDown = true;
    vi.advanceTimersByTime(80);
    expect(isReal(d)).toBe(true);
    expect(sc.card_displayed.filter(isReal).length).toBeLessThan(18);
  });

  it("原本就藏著的（已放進牌組）補回來也還是藏著", () => {
    settle(10_000);
    sc.wheel(100);
    sc.card_displayed[3]!.card_base.setVisible(false);
    settle(2000);
    expect(isReal(sc.card_displayed[3]!)).toBe(true);
    expect(sc.card_displayed[3]!.card_base.visible).toBe(false);
  });

  it("拆掉時眼前這一頁還沒補的一次補齊，包住的方法還回去", () => {
    settle(10_000);
    sc.wheel(100);
    expect(run(EDIT_WHEEL_UNINSTALL_EXPRESSION)).toBe("ok");
    expect(sc.card_displayed.every(isReal)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(sc, "chara_card_refresh")).toBe(false);
  });
});

describe("滾輪切牌組", () => {
  it("往下下一副、往上上一副，走那兩顆鈕當下的行為", () => {
    sc.wheelDeck(100);
    settle();
    sc.wheelDeck(-100);
    expect(sc.deckMoves).toEqual([1, -1]);
    expect(sc.chara_page).toBe(1);
  });

  it("空位也算；先關掉牌組卡的說明", () => {
    sc.tooltip = true;
    sc.wheelDeck(100);
    expect(sc.tooltip).toBe(false);
    settle();
    sc.wheelDeck(100, []);
    expect(sc.deckMoves).toEqual([1, 1]);
  });

  it("一次好幾格只切一副", () => {
    sc.wheelDeck(300);
    sc.wheelDeck(100);
    expect(sc.deckMoves).toEqual([1]);
  });

  it("牌組選單蓋在上面、拖著卡、在牌組外面：不切", () => {
    sc.wheelDeck(100, [new Obj()]);
    sc.wheelDeck(100, [], { worldX: 502, worldY: 480 });
    sc.card_clicked_data = {};
    sc.wheelDeck(100);
    expect(sc.deckMoves).toEqual([]);
  });
});

describe("不翻的時候", () => {
  it.each([
    ["格線左邊", { worldX: 10 }],
    ["格線右邊（預覽區）", { worldX: 660 }],
    ["下拉選單那裡", { worldX: 502, worldY: 480 }],
    ["正按著滑鼠", { isDown: true }],
  ])("%s", (_name, at) => {
    sc.wheel(100, [], at);
    expect(sc.chara_page).toBe(1);
  });

  it("有別的東西蓋在格線上", () => {
    sc.wheel(100, [new Obj()]);
    expect(sc.chara_page).toBe(1);
  });

  it("拖著卡", () => {
    sc.card_clicked_data = { card_id: 1 };
    sc.wheel(100);
    expect(sc.chara_page).toBe(1);
  });

  it("角色一覽開著，連格子之間的縫隙也不翻", () => {
    win.__ulrCharaPicker = { overlay: {} };
    sc.wheel(100, []);
    expect(sc.chara_page).toBe(1);
    win.__ulrCharaPicker = { overlay: null };
    sc.wheel(100, []);
    expect(sc.chara_page).toBe(2);
  });

  it("那個分頁只有一頁", () => {
    const refresh = vi.spyOn(sc, "refresh");
    sc.category = "event";
    sc.wheel(100);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("掛載", () => {
  it("離開再進牌組編輯：監聽被 Phaser 清掉，自己掛回來", () => {
    sc.input.removeAllListeners();
    expect(parseEditWheelStatus(run(EDIT_WHEEL_STATUS_EXPRESSION)).mounted).toBe(false);
    settle();
    expect(sc.input.listenerCount("wheel")).toBe(1);
    sc.wheel(100);
    expect(sc.chara_page).toBe(2);
  });

  it("不在牌組編輯時收掉，回來再掛", () => {
    sc.active = false;
    settle();
    expect(sc.input.listenerCount("wheel")).toBe(0);
    sc.active = true;
    settle();
    expect(sc.input.listenerCount("wheel")).toBe(1);
  });

  it("重裝只留一個監聽", () => {
    run(buildEditWheelPatchScript());
    expect(sc.input.listenerCount("wheel")).toBe(1);
    expect(parseEditWheelStatus(run(EDIT_WHEEL_STATUS_EXPRESSION))).toEqual({
      installed: true,
      version: EDIT_WHEEL_SCRIPT_VERSION,
      mounted: true,
      reason: null,
    });
  });

  it("拆掉收乾淨，存的頁也銷毀，之後不會再掛回來", () => {
    const first = sc.shown;
    sc.wheel(100);
    expect(run(EDIT_WHEEL_UNINSTALL_EXPRESSION)).toBe("ok");
    settle();
    expect(sc.input.listenerCount("wheel")).toBe(0);
    expect(first.card.scene).toBeUndefined();
    sc.expectShowing("a", 2);
    expect(parseEditWheelStatus(run(EDIT_WHEEL_STATUS_EXPRESSION)).installed).toBe(false);
    expect(run(EDIT_WHEEL_UNINSTALL_EXPRESSION)).toBe("not-installed");
  });

  it("讀不懂的狀態當成沒裝", () => {
    expect(parseEditWheelStatus("nope").installed).toBe(false);
  });
});
