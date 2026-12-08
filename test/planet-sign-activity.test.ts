import { expect, test } from "bun:test";
import { createPlanetSignActivityReader, planetSignPage } from "../packages/hoyo-client/planet-sign-activity.ts";
import { readCnGameCheckinInfo, submitCnGameCheckin, type CnGameCheckinSource } from "../packages/hoyo-client/game-checkin.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";

const page = await Bun.file(new URL("./data/planet-sign-config.html", import.meta.url)).text();
const first = "e202611241658231", next = "e202701011200001";
const source = {
  qq: "42", profileId: 1, revision: "fixture", game: "hyg",
  role: { uid: "100000042", region: "prod_gf_cn", gameBiz: "hyg_cn", chosen: true },
  account: { cookie: "cookie_token=fixture" }, device: { id: "fixture" },
} as CnGameCheckinSource;

test("official public config identifies the activity without sending profile credentials", async () => {
  const read = createPlanetSignActivityReader();
  expect(await read(async (url, init) => {
    expect(url.href).toBe(planetSignPage);
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(init.headers).keys()]).toEqual(["accept"]);
    return new Response(page);
  })).toBe(first);
});

test("activity rotates after TTL and concurrent readers share one public request", async () => {
  let now = 0, requests = 0;
  const read = createPlanetSignActivityReader(() => now);
  const transport: HoyoTransport = async () => { requests++; await Bun.sleep(5); return new Response(now ? page.replaceAll(first, next) : page); };
  expect(await Promise.all(Array.from({ length: 8 }, () => read(transport)))).toEqual(Array(8).fill(first));
  expect(requests).toBe(1);
  now = 3_599_999;
  expect(await read(transport)).toBe(first);
  now = 3_600_000;
  expect(await read(transport)).toBe(next);
  expect(requests).toBe(2);
});

test("ambiguous, absent, malformed, wrong business and duplicate config fail closed", async () => {
  for (const text of ["<html></html>", "window.__SIGNIN_CONFIG_CACHE__ = {};",
    `window.__SIGNIN_CONFIG_CACHE__ = {"${first}":{"biz":"hyg"},"${next}":{"biz":"hyg"}};`,
    page.replace('"biz":"hyg"', '"biz":"hk4e"'), page + page,
    'window.__SIGNIN_CONFIG_CACHE__ = {"e1":{"biz":"hyg"}};',
    'window.__SIGNIN_CONFIG_CACHE__ = {broken};']) {
    await expect(createPlanetSignActivityReader()(async () => new Response(text))).rejects.toBeInstanceOf(Error);
  }
});

test("size, HTTP, stream and timeout abort failures never fall back to a baked-in activity", async () => {
  for (const response of [new Response(page, { status: 503 }), new Response(page, { headers: { "Content-Length": "999999" } }),
    new Response("x".repeat(256 * 1024 + 1)),
    new Response(new ReadableStream({ start(controller) { controller.error(Error("stream lost")); } }))]) {
    await expect(createPlanetSignActivityReader()(async () => response)).rejects.toBeInstanceOf(Error);
  }
  await expect(createPlanetSignActivityReader()(async () => { throw new DOMException("timeout", "TimeoutError"); })).rejects.toBeInstanceOf(Error);
});

test("failed config is retriable and cancelling one reader does not poison other readers", async () => {
  const read = createPlanetSignActivityReader();
  let count = 0;
  const transport: HoyoTransport = async () => { if (!count++) throw Error("offline"); await Bun.sleep(10); return new Response(page); };
  await expect(read(transport)).rejects.toThrow("offline");
  const aborted = new AbortController();
  const cancelled = read(transport, aborted.signal);
  const retained = read(transport);
  aborted.abort();
  await expect(cancelled).rejects.toBeInstanceOf(Error);
  expect(await retained).toBe(first);
  expect(count).toBe(2);
});

test("info and sign resolve the same current ID and configuration failure sends no business request", async () => {
  let pages = 0;
  const ids: string[] = [];
  const transport: HoyoTransport = async (url, init) => {
    if (url.href === planetSignPage) { pages++; return new Response(page.replaceAll(first, next)); }
    ids.push(init.method === "POST" ? JSON.parse(String(init.body)).act_id : url.searchParams.get("act_id"));
    return Response.json({ retcode: 0, data: init.method === "POST" ? {} : { is_sign: false, first_bind: false } });
  };
  await readCnGameCheckinInfo(source, transport);
  await submitCnGameCheckin(source, transport);
  await readCnGameCheckinInfo(source, transport);
  expect(ids).toEqual([next, next, next]);
  expect(pages).toBe(1);
  let business = 0;
  for (const fn of [readCnGameCheckinInfo, submitCnGameCheckin]) {
    await expect(fn(source, async url => {
      if (url.href !== planetSignPage) business++;
      return new Response("missing config");
    })).rejects.toMatchObject({ code: "response" });
  }
  expect(business).toBe(0);
});
