/**
 * 遊戲素材送 UL.GG 審查
 *
 * 要抓的坑：
 * 1. 只補對方缺的；沒確認授權、沒有素材碼就完全不送
 * 2. 新字型 v1 不收：不能送，索引也要拿掉（不然缺依賴 422）
 * 3. 429／5xx 等了再送同一個；507 與 4xx 直接停
 * 4. 自動送一天最多一次、對方不缺就不送審（待審件有上限）
 * 5. 素材碼不進記錄檔、不進畫面、不以明文落地
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@ulr/kifu";
import { KifuArtContributor, registerKifuArtPage } from "../src/kifu-art-page.js";
import { ART_FILE_LIMIT, shrinkArtPack } from "../src/kifu-art-shrink.js";
import { ULGG_ART_API, uploadKifuArt, type ArtUploadOptions } from "../src/kifu-art-upload.js";
import { KifuUploadSettings } from "../src/kifu-upload-page.js";
import type { IpcHandle } from "../src/tray-context.js";

const TOKEN = `ula_${"a1".repeat(32)}`;
const ID = "0f".repeat(32);

function pack(dir = mkdtempSync(join(tmpdir(), "kifu-art-"))) {
  for (const d of ["tables", "textures", "blobs"]) mkdirSync(join(dir, d), { recursive: true });
  const put = (kind: string, text: string, ext = "") => {
    const sha = sha256Hex(text);
    writeFileSync(join(dir, kind, sha + ext), text);
    return sha;
  };
  const image = put("blobs", "RIFF圖");
  const font = put("blobs", "OTTO字型");
  put("blobs", "RIFF沒被選上的圖");
  const table = put("tables", "[1]", ".json");
  const texture = put("textures", JSON.stringify({ sources: [image, null], frames: {} }), ".json");
  const index = {
    order: ["main.a.js"],
    games: { "main.a.js": { bg007: texture, "font:B.otf": font } },
  };
  writeFileSync(join(dir, "index.json"), JSON.stringify(index));
  writeFileSync(join(dir, "tables.json"), JSON.stringify([table]));
  return { dir, image, font, table, texture };
}

/** 假的 UL.GG：`have` 是已經有的 */
function server(have: Set<string>) {
  const calls: { op: string; init: RequestInit; body: string }[] = [];
  const replies: (Response | Error | null)[] = [];
  const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
  const fetchFn = vi.fn(async (url: unknown, init?: RequestInit) => {
    const q = new URL(String(url)).searchParams;
    const raw = init!.body;
    const body = typeof raw === "string" ? raw : Buffer.from(raw as Uint8Array).toString();
    calls.push({ op: q.get("op")!, init: init!, body });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    if (r) return r;
    if (q.get("op") === "missing") {
      const { objects } = JSON.parse(body) as { objects: { sha: string }[] };
      return json({ ok: true, missing: objects.filter((x) => !have.has(x.sha)) });
    }
    if (q.get("op") === "put") {
      expect(sha256Hex(body)).toBe(q.get("sha"));
      have.add(q.get("sha")!);
      return json({ ok: true, duplicate: false, sha: q.get("sha"), state: "staged" });
    }
    return json({ ok: true, id: ID, state: "pending" });
  });
  return { calls, replies, fetch: fetchFn as unknown as typeof fetch, fetchFn };
}

function setup() {
  const p = pack();
  const have = new Set<string>();
  const srv = server(have);
  const waits: number[] = [];
  const run = (over: Partial<ArtUploadOptions> = {}) =>
    uploadKifuArt({
      dir: p.dir,
      token: TOKEN,
      lastBody: null,
      onlyIfMissing: false,
      cancelled: () => false,
      fetch: srv.fetch,
      sleep: async (ms) => void waits.push(ms),
      ...over,
    });
  return { ...p, ...srv, have, waits, run };
}

describe("送素材", () => {
  it("查缺 → 只補缺的（圖先、貼圖後）→ 送審；字型與沒用到的圖不送", async () => {
    const { run, calls, have, table, texture, image, fetchFn } = setup();
    have.add(table);
    expect(await run()).toMatchObject({ state: "submitted", id: ID, sent: 2 });
    expect(calls.map((c) => c.op)).toEqual(["missing", "put", "put", "submit"]);
    expect(String(fetchFn.mock.calls[1]![0])).toBe(
      `${ULGG_ART_API}?op=put&kind=blobs&sha=${image}`,
    );
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: { "X-ULGG-Art-Token": TOKEN, "Content-Type": "application/json" },
    });
    expect(JSON.parse(calls[3]!.body)).toMatchObject({
      format: 1,
      source: "ULR-Companion",
      rights_confirmed: true,
      index: { order: ["main.a.js"], games: { "main.a.js": { bg007: texture } } },
      tables: [table],
    });
    expect(calls[3]!.body).not.toContain("font:");
  });

  it("對方已經有的字型留在索引裡", async () => {
    const { run, calls, have, font } = setup();
    have.add(font);
    await run();
    expect(calls.at(-1)!.body).toContain(`"font:B.otf":"${font}"`);
  });

  it("什麼都不缺：自動的不送審；手動的內容跟上次一樣也不送", async () => {
    const { run, calls } = setup();
    const first = await run();
    if (first.state !== "submitted") throw new Error("沒送成");
    calls.length = 0;
    expect(await run({ onlyIfMissing: true })).toEqual({ state: "nothing", tooBig: 0 });
    expect(await run({ lastBody: first.bodySha })).toEqual({ state: "nothing", tooBig: 0 });
    expect(calls.map((c) => c.op)).toEqual(["missing", "missing"]);
    expect(await run()).toMatchObject({ state: "submitted", sent: 0 });
  });

  it("429 照 Retry-After、斷線與 503 等了再送同一個", async () => {
    const { run, replies, waits } = setup();
    replies.push(
      new Response("{}", { status: 429, headers: { "Retry-After": "75" } }),
      new Error("ECONNRESET"),
      new Response("x", { status: 503 }),
    );
    const waiting = vi.fn();
    expect(await run({ waiting })).toMatchObject({ state: "submitted" });
    expect(waiting.mock.calls.map(([w]) => [w.op, w.status, w.waitMs])).toEqual([
      ["missing", 429, 75_000],
      ["missing", 0, 60_000],
      ["missing", 503, 120_000],
    ]);
    expect(waits.filter((w) => w > 1000)).toEqual([75_000, 60_000, 120_000]);
  });

  it.each([400, 401, 409, 415, 422, 507, 302])("HTTP %i 不重試", async (status) => {
    const { run, replies, calls } = setup();
    replies.push(new Response(JSON.stringify({ ok: false, reason: "<img>" }), { status }));
    expect(await run()).toEqual({ state: "failed", status, reason: "unexpected_response" });
    expect(calls).toHaveLength(1);
  });

  it("圖太大（413）：跳過那張與用到它的貼圖，其他照送；下次沒有別的就不重複送審", async () => {
    const { run, replies, calls, table, image, texture } = setup();
    const big = () => replies.push(null, new Response("<html>nginx", { status: 413 }));
    big();
    const first = await run();
    expect(first).toMatchObject({ state: "submitted", sent: 1, tooBig: 1 });
    if (first.state !== "submitted") return;
    expect(calls.map((c) => c.op)).toEqual(["missing", "put", "put", "submit"]);
    const body = calls[3]!.body;
    expect(JSON.parse(body)).toMatchObject({
      index: { games: { "main.a.js": {} } },
      tables: [table],
    });
    expect(body).not.toContain(texture);
    expect(body).not.toContain(image);
    big();
    expect(await run({ lastBody: first.bodySha })).toEqual({ state: "nothing", tooBig: 1 });
    big();
    expect(await run({ onlyIfMissing: true })).toEqual({ state: "nothing", tooBig: 1 });
    expect(calls.filter((c) => c.op === "submit")).toHaveLength(1);
  });

  it("對方回了沒問過的檔名就停（會拿去組路徑）", async () => {
    const { run, replies, calls } = setup();
    const missing = [{ kind: "blobs", sha: "../../secret" }];
    replies.push(new Response(JSON.stringify({ ok: true, missing }), { status: 200 }));
    expect(await run()).toMatchObject({ state: "failed" });
    expect(calls).toHaveLength(1);
  });

  it("取消：不再送下一個", async () => {
    const { run, calls } = setup();
    expect(await run({ cancelled: () => calls.length >= 2 })).toEqual({ state: "cancelled" });
    expect(calls).toHaveLength(2);
  });
});

describe("太大的圖先壓小", () => {
  function bigPack() {
    const p = pack();
    const bytes = Buffer.concat([Buffer.from("RIFF大圖"), Buffer.alloc(ART_FILE_LIMIT)]);
    const big = sha256Hex(bytes);
    writeFileSync(join(p.dir, "blobs", big), bytes);
    const text = JSON.stringify({ sources: [p.image, big, null], frames: { a: [1] } });
    const tex = sha256Hex(text);
    writeFileSync(join(p.dir, "textures", `${tex}.json`), text);
    const indexPath = join(p.dir, "index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    index.games["main.a.js"].skill = tex;
    writeFileSync(indexPath, JSON.stringify(index));
    const ids = () => JSON.parse(readFileSync(indexPath, "utf8")).games["main.a.js"];
    return { ...p, big, tex, ids };
  }

  it("只換太大的那張，貼圖與索引跟著改；下次用同一份，不重壓", async () => {
    const cache = mkdtempSync(join(tmpdir(), "kifu-art-small-"));
    const encode = vi.fn(async () => Buffer.from("RIFF小圖"));
    const p = bigPack();
    expect(await shrinkArtPack(p.dir, cache, encode)).toBe(1);
    const small = sha256Hex("RIFF小圖");
    const ids = p.ids();
    expect(ids).toMatchObject({ bg007: p.texture, "font:B.otf": p.font });
    expect(ids.skill).not.toBe(p.tex);
    const text = readFileSync(join(p.dir, "textures", `${ids.skill}.json`), "utf8");
    expect(sha256Hex(text)).toBe(ids.skill);
    expect(JSON.parse(text)).toEqual({ sources: [p.image, small, null], frames: { a: [1] } });
    expect(readFileSync(join(p.dir, "blobs", small), "utf8")).toBe("RIFF小圖");

    const again = bigPack();
    expect(await shrinkArtPack(again.dir, cache, encode)).toBe(1);
    expect(again.ids()).toEqual(ids);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it("壓不了就留原樣", async () => {
    const p = bigPack();
    const cache = mkdtempSync(join(tmpdir(), "kifu-art-small-"));
    expect(await shrinkArtPack(p.dir, cache, async () => null)).toBe(0);
    expect(p.ids().skill).toBe(p.tex);
  });
});

describe("托盤頁", () => {
  function page() {
    const root = mkdtempSync(join(tmpdir(), "kifu-art-page-"));
    const path = join(root, "ulgg-upload.json");
    const box = {
      isEncryptionAvailable: () => true,
      encryptString: (t: string) => Buffer.from([...t].reverse().join("")),
      decryptString: (b: Buffer) => [...b.toString()].reverse().join(""),
    };
    const settings = new KifuUploadSettings(path, box);
    const logs: string[] = [];
    const s = { now: 1_800_000_000_000 };
    const upload = vi.fn<typeof uploadKifuArt>(async () => ({
      state: "submitted",
      id: ID,
      sent: 3,
      tooBig: 0,
      bodySha: "b".repeat(64),
    }));
    const art = new KifuArtContributor({
      settings,
      dir: join(root, "pack"),
      build: async () => void pack(join(root, "pack")),
      log: (l) => logs.push(l),
      now: () => s.now,
      upload,
    });
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const ipc = {
      handle: (ch: string, fn: (...a: unknown[]) => unknown) => void handlers.set(ch, fn),
    } as unknown as IpcHandle;
    registerKifuArtPage(ipc, art, settings);
    const call = (ch: string, ...a: unknown[]) => handlers.get(`ulr:kifu-art-${ch}`)!({}, ...a);
    return { path, box, settings, logs, s, upload, art, call };
  }

  it("沒有素材碼、沒打開（沒確認授權）都不送", async () => {
    const { art, upload, call } = page();
    await art.run(false);
    call("token", TOKEN);
    await art.run(false);
    expect(upload).not.toHaveBeenCalled();
    call("enable", true);
    await art.run(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(art.state().last).toMatch(/等站務審查/);
  });

  it("等重試的時候畫面與記錄都看得到原因", async () => {
    const { art, upload, call, logs } = page();
    call("token", TOKEN);
    call("enable", true);
    upload.mockImplementationOnce(async (o) => {
      o.waiting!({ status: 503, reason: "unexpected_response", op: "put", waitMs: 30_000 });
      expect(art.state().busy).toBe("UL.GG 暫時不能用，30 秒後再試");
      return { state: "cancelled" };
    });
    await art.run(false);
    expect(logs[0]).toMatch(/30 秒後再試（put HTTP 503/);
    expect(logs.join()).not.toContain(TOKEN.slice(4, 20));
  });

  it("自動送一天最多一次", async () => {
    const { art, upload, call, s } = page();
    call("token", TOKEN);
    call("enable", true);
    const idle = () => vi.waitFor(() => expect(art.state().busy).toBeNull());
    art.onSaved();
    await idle();
    art.onSaved();
    await idle();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]![0].onlyIfMissing).toBe(true);
    s.now += 24 * 3600_000;
    art.onSaved();
    await idle();
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("401 關掉自動送；素材碼不進記錄、畫面與設定檔；重開讀得回來", async () => {
    const { art, upload, call, settings, logs, path, box } = page();
    expect(call("token", "ulk_123")).toMatchObject({
      hasToken: false,
      error: expect.stringMatching(/素材碼/),
    });
    call("token", ` ${TOKEN}\n`);
    call("enable", true);
    expect(new KifuUploadSettings(path, box).artToken).toBe(TOKEN);
    upload.mockResolvedValueOnce({ state: "failed", status: 401, reason: "bad_token" });
    await art.run(false);
    expect(settings.art.enabled).toBe(false);
    const seen = [...logs, JSON.stringify(call("state")), readFileSync(path, "utf8")].join("\n");
    expect(seen).not.toContain(TOKEN.slice(4, 20));
    call("token", null);
    expect(settings.artToken).toBeNull();
  });
});
