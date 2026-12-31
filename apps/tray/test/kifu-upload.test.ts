/**
 * 牌譜上傳到 UL.GG
 *
 * 要抓的坑：
 * 1. 預設不傳；開了也只傳之後打完的亞城，不會把歷史整批送出去
 * 2. 重試送的是同一包位元組（內容不同會變成「同場版本衝突」）
 * 3. 上傳碼不進記錄檔、不進畫面、不以明文落地
 * 4. 401／403 整條停住，429 整條等，5xx 有次數上限 —— 不會一直去撞
 * 5. 托盤重開接著送；兩個托盤共用資料夾時不送別人的
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  KifuUploader,
  sendKifu,
  ULGG_UPLOAD_API,
  type KifuUploaderOptions,
  type UploadPause,
} from "../src/kifu-upload.js";
import {
  KifuUploadSettings,
  onKifuSaved,
  registerKifuUploadPage,
  type SecretBox,
} from "../src/kifu-upload-page.js";
import type { IpcHandle } from "../src/tray-context.js";

const TOKEN = `ulk_${"a1".repeat(32)}`;
const ID = `k_${"0f".repeat(16)}`;
const URL_OK = `https://ulgg.online/pages/kifu_mine.php?id=${ID}`;
const OK = { ok: true, id: ID, duplicate: false, fight_id: 7, visibility: "private", url: URL_OK };
const reply = (status: number, body: unknown = { ok: false }, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

function kifuText(note = ""): string {
  const p = (name: string) => ({ name, bp: 1500, win: 1, lose: 1, draw: 0 });
  const meta = {
    side: "A",
    rule: "ranked",
    partial: false,
    attachTurn: 1,
    roomHash: "0123456789abcdef",
    players: { A: p("我"), B: p("對手") },
    client: ["main.a.js"],
    tables: {},
    loader: [],
    note,
  };
  const ev = [
    [1, "in", "game_start", []],
    [2, "in", "turn_end", [2]],
    [3, "in", "result", [{ result: "win" }]],
  ];
  return [
    { t: "start", format: 1, key: "k", startedAt: 1, meta },
    { t: "ev", seq: 0, ev },
    { t: "end", endedAt: 4, reason: "x", textures: [], lastSeq: 0 },
  ]
    .map((l) => `${JSON.stringify(l)}\n`)
    .join("");
}

function setup(over: Partial<KifuUploaderOptions> = {}) {
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), "kifu-up-"));
  const files = new Map([
    ["a.jsonl", kifuText()],
    ["b.jsonl", kifuText()],
  ]);
  const s = { now: 1_000_000, token: TOKEN as string | null, paused: null as UploadPause | null };
  const logs: string[] = [];
  const sent: Buffer[] = [];
  const replies: (Response | Error)[] = [];
  const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    sent.push(Buffer.from(init!.body as Uint8Array));
    const r = replies.shift() ?? reply(200, OK);
    if (r instanceof Error) throw r;
    return r;
  });
  const make = (more: Partial<KifuUploaderOptions> = {}) =>
    new KifuUploader({
      dir,
      owner: "me",
      read: (f) => {
        const t = files.get(f);
        if (t === undefined) throw new Error("ENOENT");
        return t;
      },
      token: () => s.token,
      paused: () => s.paused,
      setPaused: (p) => void (s.paused = p),
      log: (l) => logs.push(l),
      now: () => s.now,
      fetch: fetchFn as unknown as typeof fetch,
      ...over,
      ...more,
    });
  return { dir, files, s, logs, sent, replies, fetchFn, make, up: make() };
}

describe("送一次", () => {
  const send = (r: Response | Error) =>
    sendKifu(Buffer.from([31, 139]), TOKEN, (async () => {
      if (r instanceof Error) throw r;
      return r;
    }) as unknown as typeof fetch);

  it("網址、標頭照規格，不跟著轉址", async () => {
    const f = vi.fn(async () => reply(200, OK));
    await sendKifu(Buffer.from([31, 139]), TOKEN, f as unknown as typeof fetch);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ULGG_UPLOAD_API);
    expect(init).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: {
        "X-ULGG-Token": TOKEN,
        "Content-Type": "application/x-ndjson",
        "Content-Encoding": "gzip",
      },
    });
  });

  it("成功：對到對戰與還沒對到", async () => {
    expect(await send(reply(200, OK))).toEqual({
      action: "done",
      id: ID,
      url: URL_OK,
      matched: true,
    });
    expect(await send(reply(200, { ...OK, fight_id: null }))).toMatchObject({ matched: false });
  });

  it.each([
    ["不是私人", { ...OK, visibility: "public" }],
    ["網址指到別的地方", { ...OK, url: "https://evil.example/" }],
    ["不是 JSON", "<html>登入</html>"],
  ])("200 但%s：不當成功", async (_n, body) => {
    expect(await send(reply(200, body))).toMatchObject({ action: "stop" });
  });

  it.each([
    [400, "stop"],
    [401, "pause"],
    [403, "pause"],
    [413, "stop"],
    [422, "stop"],
    [429, "retry"],
    [503, "retry"],
    [302, "stop"],
  ])("HTTP %i → %s", async (status, action) => {
    expect((await send(reply(status))).action).toBe(action);
  });

  it("429 照 Retry-After；斷線可以重試；伺服器給的怪文字不帶出來", async () => {
    expect(await send(reply(429, {}, { "Retry-After": "75" }))).toMatchObject({
      waitMs: 75_000,
      limited: true,
    });
    expect(await send(new Error("ECONNRESET"))).toMatchObject({
      action: "retry",
      reason: "network",
    });
    expect(await send(reply(422, { reason: "<img src=x>" }))).toMatchObject({
      reason: "unexpected_response",
    });
  });
});

describe("佇列", () => {
  it("一次一場、中間隔開；傳好了留下網址、不再送", async () => {
    const { up, s, sent, dir } = setup();
    expect(up.add(["a.jsonl", "b.jsonl"], true)).toBe(2);
    await up.sendNext();
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "done", url: URL_OK, matched: true });
    await up.sendNext();
    expect(sent).toHaveLength(1);
    s.now += up.nextDelay()!;
    await up.sendNext();
    expect(sent).toHaveLength(2);
    expect(up.nextDelay()).toBeNull();
    expect(up.add(["a.jsonl"], true)).toBe(0);
    expect(readdirSync(dir).filter((f) => f.endsWith(".gz"))).toEqual([]);
  });

  it("連不上：同一包再送，60、120、240、480、960 秒，然後不送了", async () => {
    const { up, s, sent, replies, files } = setup();
    replies.push(new Error("x"), ...[1, 2, 3, 4, 5].map(() => reply(503)));
    up.add(["a.jsonl"], false);
    await up.sendNext();
    // 重試之間檔案變了（或轉換器改版）也不能影響送出去的內容
    files.set("a.jsonl", kifuText("changed"));
    const waits: number[] = [];
    while (up.nextDelay() !== null) {
      waits.push(up.nextDelay()! / 1000);
      s.now += up.nextDelay()!;
      await up.sendNext();
    }
    expect(waits).toEqual([60, 120, 240, 480, 960]);
    expect(sent).toHaveLength(6);
    for (const b of sent) expect(b.equals(sent[0]!)).toBe(true);
    expect(gunzipSync(sent[0]!).toString()).not.toContain("changed");
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "stopped" });
    // 自動的不會再排，玩家自己選的可以
    expect(up.add(["a.jsonl"], false)).toBe(0);
    expect(up.add(["a.jsonl"], true)).toBe(1);
  });

  it("429 整條等，不算失敗", async () => {
    const { up, s, replies, sent } = setup();
    replies.push(reply(429, {}, { "Retry-After": "90" }));
    up.add(["a.jsonl", "b.jsonl"], true);
    await up.sendNext();
    expect(up.nextDelay()).toBe(90_000);
    s.now += 89_000;
    await up.sendNext();
    expect(sent).toHaveLength(1);
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("401 停住，後面的也不送；換了碼繼續", async () => {
    const { up, s, replies, sent } = setup();
    replies.push(reply(401, { ok: false, reason: "bad_token" }));
    up.add(["a.jsonl", "b.jsonl"], true);
    await up.sendNext();
    s.now += 3600_000;
    await up.sendNext();
    expect(sent).toHaveLength(1);
    expect(up.state()).toMatchObject({ pending: 2, paused: { status: 401 } });
    s.paused = null;
    await up.sendNext();
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "done" });
  });

  it("送的時候換了碼：舊碼的 401 不會把新碼停住", async () => {
    const { up, s, fetchFn } = setup();
    fetchFn.mockImplementationOnce(async () => {
      s.token = `ulk_${"b".repeat(64)}`;
      return reply(401);
    });
    up.add(["a.jsonl"], true);
    await up.sendNext();
    expect(s.paused).toBeNull();
    expect(up.state().pending).toBe(1);
  });

  it("422 與轉不出來的不重試", async () => {
    const { up, s, replies, files, sent } = setup();
    files.set("b.jsonl", kifuText().replace('"ranked"', '"duel"'));
    replies.push(reply(422, { ok: false, reason: "not_accepted" }));
    up.add(["a.jsonl", "b.jsonl"], true);
    await up.sendNext();
    s.now += 10_000;
    await up.sendNext();
    expect(sent).toHaveLength(1);
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "stopped", reason: "not_accepted" });
    expect(up.recordOf("b.jsonl")).toMatchObject({ state: "stopped", reason: "rule" });
    expect(up.nextDelay()).toBeNull();
  });

  it("重開接著送，次數與時間都記得", async () => {
    const { up, make, s, replies, sent } = setup();
    replies.push(reply(503));
    up.add(["a.jsonl"], false);
    await up.sendNext();
    const again = make();
    expect(again.nextDelay()).toBe(60_000);
    s.now += 60_000;
    await again.sendNext();
    expect(sent[1]!.equals(sent[0]!)).toBe(true);
    expect(again.recordOf("a.jsonl")).toMatchObject({ state: "done", attempts: 1 });
  });

  it("兩個托盤：不送別人排的；玩家在這邊選了就接手，對方不再送", async () => {
    const { up, make, sent } = setup();
    up.add(["a.jsonl"], false);
    const other = make({ owner: "other" });
    expect(other.nextDelay()).toBeNull();
    expect(other.add(["a.jsonl"], false)).toBe(0);
    expect(other.add(["a.jsonl"], true)).toBe(1);
    await up.sendNext();
    expect(sent).toHaveLength(0);
    await other.sendNext();
    expect(sent).toHaveLength(1);
  });

  it("取消：排著的不送；已經送出去而且收下了的照樣記", async () => {
    const { up, fetchFn, dir } = setup();
    up.add(["a.jsonl", "b.jsonl"], true);
    fetchFn.mockImplementationOnce(async () => {
      up.cancel();
      return reply(200, OK);
    });
    await up.sendNext();
    expect(up.nextDelay()).toBeNull();
    expect(up.recordOf("a.jsonl")).toMatchObject({ state: "done" });
    expect(up.recordOf("b.jsonl")).toBeNull();
    expect(readdirSync(dir)).toEqual(["a.jsonl.json"]);
  });

  it("記錄檔與落地的檔案裡沒有上傳碼", async () => {
    const { up, s, replies, logs, dir } = setup();
    replies.push(reply(401), reply(422), reply(200, OK));
    up.add(["a.jsonl", "b.jsonl"], true);
    for (let i = 0; i < 3; i++) {
      s.paused = null;
      s.now += 60_000;
      await up.sendNext();
    }
    expect(logs).toHaveLength(3);
    const disk = readdirSync(dir).map((f) => readFileSync(join(dir, f), "latin1"));
    expect([...logs, ...disk].join("\n")).not.toContain(TOKEN.slice(4, 20));
  });
});

/** 假的系統加密：前後顛倒 */
const box = (ok = true): SecretBox => ({
  isEncryptionAvailable: () => ok,
  encryptString: (t) => Buffer.from([...t].reverse().join("")),
  decryptString: (b) => [...b.toString()].reverse().join(""),
});

describe("設定", () => {
  const path = () => join(mkdtempSync(join(tmpdir(), "kifu-set-")), "ulgg-upload.json");

  it("預設關；上傳碼加密存、重開讀得回來", () => {
    const p = path();
    const a = new KifuUploadSettings(p, box());
    expect([a.enabled, a.token]).toEqual([false, null]);
    expect(a.setToken(TOKEN)).toBeNull();
    a.setEnabled(true);
    expect(readFileSync(p, "utf8")).not.toContain(TOKEN);
    const b = new KifuUploadSettings(p, box());
    expect([b.enabled, b.token]).toEqual([true, TOKEN]);
  });

  it("系統加密不能用就不存，不退回明文；格式不對也不存", () => {
    const a = new KifuUploadSettings(path(), box(false));
    expect(a.setToken(TOKEN)).toMatch(/加密/);
    expect(a.setToken("ulk_123")).toMatch(/不是上傳碼/);
    expect(a.token).toBeNull();
  });

  it("解不開就當沒有", () => {
    const p = path();
    new KifuUploadSettings(p, box()).setToken(TOKEN);
    const broken: SecretBox = {
      ...box(),
      decryptString: () => {
        throw new Error("bad key");
      },
    };
    expect(new KifuUploadSettings(p, broken).token).toBeNull();
  });

  it("換碼解除暫停；清除連自動上傳一起關", () => {
    const a = new KifuUploadSettings(path(), box());
    a.setToken(TOKEN);
    a.setEnabled(true);
    a.setPaused({ status: 401, reason: "bad_token" });
    a.setToken(TOKEN);
    expect(a.paused).toBeNull();
    a.clearToken();
    expect([a.enabled, a.token]).toEqual([false, null]);
  });
});

describe("托盤頁", () => {
  function page() {
    const q = setup();
    const settings = new KifuUploadSettings(join(q.dir, "set", "s.json"), box());
    const uploader = q.make({ token: () => settings.token });
    const up = { settings, uploader };
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const ipc = {
      handle: (ch: string, fn: (...a: unknown[]) => unknown) => void handlers.set(ch, fn),
    } as unknown as IpcHandle;
    registerKifuUploadPage(ipc, { log: () => {} }, up, () => ["a.jsonl", "b.jsonl"]);
    const call = (ch: string, ...a: unknown[]) => handlers.get(`ulr:kifu-upload-${ch}`)!({}, ...a);
    return { ...q, up, call };
  }
  const saved = (rule: string, partial = false) => ({
    path: join("x", "a.jsonl"),
    meta: { rule, partial },
  });

  it("打完自動傳：要開著、有碼、是完整的亞城", () => {
    const { up, call } = page();
    onKifuSaved(up, saved("ranked"));
    call("enable", true);
    onKifuSaved(up, saved("ranked"));
    expect(up.uploader.state().pending).toBe(0);
    call("token", TOKEN);
    // 貼碼、打開都不會把以前的送出去
    expect(up.uploader.state().pending).toBe(0);
    onKifuSaved(up, saved("duel"));
    onKifuSaved(up, saved("ranked", true));
    expect(up.uploader.state().pending).toBe(0);
    onKifuSaved(up, saved("ranked"));
    expect(up.uploader.state().pending).toBe(1);
  });

  it("畫面拿不到上傳碼", () => {
    const { call } = page();
    const s = call("token", ` ${TOKEN}\n`);
    expect(s).toMatchObject({ hasToken: true });
    expect(JSON.stringify([s, call("state")])).not.toContain(TOKEN.slice(4, 20));
  });

  it("補傳只認清單裡的檔名；沒有碼不排", () => {
    const { up, call } = page();
    call("files", ["a.jsonl"]);
    expect(up.uploader.state().pending).toBe(0);
    call("token", TOKEN);
    call("files", ["a.jsonl", "../../secret.jsonl", 3]);
    expect(up.uploader.state().pending).toBe(1);
  });

  it("關掉自動上傳：排著的一起取消", () => {
    const { up, call } = page();
    call("token", TOKEN);
    call("files", ["a.jsonl", "b.jsonl"]);
    expect(call("enable", false)).toMatchObject({ enabled: false, pending: 0 });
    expect(up.uploader.recordOf("a.jsonl")).toBeNull();
  });
});
