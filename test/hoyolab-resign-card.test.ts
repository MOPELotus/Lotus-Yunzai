import { expect, test } from "bun:test";
import type { ProfileRequestContext } from "../packages/account/index.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";
import { openHoYoLabGenshinResignCards } from "../packages/hoyo-client/hoyolab-resign-card.ts";

const info = { sign_cnt_missed: 4, resign_cnt_daily: 0, resign_cnt_monthly: 1,
  resign_limit_daily: 1, resign_limit_monthly: 3, quality_cnt: 2, month_quality_cnt: 3,
  cost: 1, signed: true, sign_cnt: 20 };
const task = { id: 7, name: "Synthetic completed task", status: "TT_Done", type: "TT_JUMP",
  jump_url: "https://www.hoyolab.com/home", current: 1, total: 1 };
const verifyProfile = async () => {};
const ok = (data: unknown) => Response.json({ retcode: 0, data });

function source(): ProfileRequestContext {
  return { qq: "42", profileId: 2, game: "gs", revision: "synthetic-revision",
    role: { uid: "800000001", region: "os_asia", gameBiz: "hk4e_global", nickname: "Synthetic", chosen: true },
    account: { cookie: "domestic-must-never-be-sent" }, device: {},
    international: { accountId: "4201", realm: "EU", language: "ZH_CN", deviceId: "fixture-device",
      cookie: "ltuid_v2=4201; ltoken_v2=v2_activity-fixture; ltmid_v2=fixture-mid",
      passportCookie: "account_id_v2=4201; cookie_token_v2=v2_passport-fixture; account_mid_v2=fixture-mid" },
  } as unknown as ProfileRequestContext;
}

test("resign reads use current official Genshin routes and verified overseas credentials only", async () => {
  const profile = source();
  const trace: string[] = [];
  const session = openHoYoLabGenshinResignCards(profile, async (url, init) => {
    trace.push("GET");
    expect(url.origin).toBe("https://sg-act-public-api.hoyolab.com");
    expect(["/event/sol/resign_info", "/event/sol/task/list"]).toContain(url.pathname);
    expect(Object.fromEntries(url.searchParams)).toEqual({ act_id: "e202102251931481", lang: "zh-cn" });
    expect(init).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get("cookie")).toBe(profile.international!.passportCookie);
    expect(headers.get("cookie")).not.toContain("domestic");
    expect(headers.get("cookie")).not.toContain("activity-fixture");
    expect(headers.get("origin")).toBe("https://act.hoyolab.com");
    expect(headers.get("x-rpc-signgame")).toBe("hk4e");
    expect(headers.get("ds")).toBeNull();
    expect(headers.get("x-rpc-challenge")).toBeNull();
    expect(url.searchParams.has("uid")).toBe(false);
    return ok(url.pathname.endsWith("task/list") ? { list: [{}, task], user_info: { aid: 4201, mid: "fixture-mid" } } : info);
  }, { async verifyProfile() { trace.push("verify"); } });
  expect(trace).toEqual([]);
  expect(session).toMatchObject({ scope: "account", accountId: "4201", revision: "synthetic-revision" });
  expect(await session.readInfo()).toEqual({ missedDays: 4, resignsToday: 0, resignsThisMonth: 1,
    dailyLimit: 1, monthlyLimit: 3, cards: 2, cost: 1, cardsThisMonth: 3, signed: true,
    claimedRewards: 20, canResign: true });
  expect(await session.readTasks()).toEqual([{ id: 7, name: task.name, status: "TT_Done", type: "TT_JUMP",
    jumpUrl: task.jump_url, current: 1, total: 1 }]);
  expect(trace).toEqual(["verify", "GET", "verify", "verify", "GET", "verify"]);
});

test("resign writes require read state and explicit confirmation, then consume each session authorization", async () => {
  const calls: string[] = [];
  const transport: HoyoTransport = async (url, init) => {
    calls.push(`${init.method} ${url.pathname}`);
    if (init.method === "GET") return ok(url.pathname.endsWith("task/list") ? { list: [task,
      { ...task, id: 8, status: "TT_Ready" }, { ...task, id: 9, status: "TT_Future", type: "TT_Future" }] } : info);
    expect(init.readRetry).toBe(false);
    expect(url.search).toBe("?lang=zh-cn");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ act_id: "e202102251931481", lang: "zh-cn",
      ...(url.pathname.endsWith("award") && { id: 7 }) });
    expect(body.uid).toBeUndefined();
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    return ok({});
  };
  const session = openHoYoLabGenshinResignCards(source(), transport, { verifyProfile });
  await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  await expect(session.claimTask(7, { confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  await session.readInfo();
  await session.readTasks();
  await expect(session.claimTask(8, { confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  await expect(session.claimTask(9, { confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  await expect(session.claimTask(7, { confirm: false } as never)).rejects.toMatchObject({ reason: "invalid-input" });
  expect(await session.claimTask(7, { confirm: true })).toBe("accepted");
  await expect(session.claimTask(7, { confirm: true })).rejects.toMatchObject({ reason: "already-attempted" });
  await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  await session.readInfo();
  await expect(session.resign({ confirm: false } as never)).rejects.toMatchObject({ reason: "invalid-input" });
  expect(await session.resign({ confirm: true })).toBe("accepted");
  await session.readInfo();
  await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "already-attempted" });
  expect(calls.filter(line => line.startsWith("POST"))).toEqual(["POST /event/sol/task/award", "POST /event/sol/resign"]);
});

test("unverified profiles, mismatched identities, and non-Genshin regions never issue requests", async () => {
  let requests = 0;
  const transport = async () => { requests++; return ok(info); };
  const valid = source();
  const invalid = [
    { ...valid, international: undefined }, { ...valid, game: "sr" },
    { ...valid, role: { ...valid.role, gameBiz: "hk4e_cn" } },
    { ...valid, role: { ...valid.role, region: "cn_gf01" } },
    { ...valid, role: { ...valid.role, uid: "800000001&other=1" } },
    ...[
      { accountId: "4202" }, { realm: "CN" }, { language: "en@evil" }, { language: null },
      { cookie: "" }, { passportCookie: "" },
      { cookie: "ltuid=4201; ltoken=v2_wrong-key" },
      { passportCookie: valid.international!.passportCookie + "; stoken=unused" },
      { cookie: "ltuid_v2=4201; ltoken_v2=v2_fixture; ltmid_v2=wrong-mid" },
    ].map(change => ({ ...valid, international: { ...valid.international, ...change } })),
  ];
  for (const profile of invalid) {
    expect(() => openHoYoLabGenshinResignCards(profile as ProfileRequestContext, transport, { verifyProfile }))
      .toThrow("hoyolab-resign-invalid-input");
  }
  expect(() => openHoYoLabGenshinResignCards(valid, transport, {} as never)).toThrow("hoyolab-resign-invalid-input");
  expect(requests).toBe(0);
});

test("exhausted cards, missed days and server limits do not authorize a make-up request", async () => {
  let posts = 0;
  for (const changes of [{ sign_cnt_missed: 0 }, { quality_cnt: 0 }, { cost: 3 },
    { resign_cnt_daily: 1 }, { resign_cnt_monthly: 3 }, { resign_limit_daily: 0 }]) {
    const session = openHoYoLabGenshinResignCards(source(), async (_url, init) => {
      if (init.method === "POST") posts++;
      return ok({ ...info, ...changes });
    }, { verifyProfile });
    expect((await session.readInfo()).canResign).toBe(false);
    await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  }
  expect(posts).toBe(0);
});

test("malformed or foreign response fields cannot authorize activity writes", async () => {
  for (const changes of [{ sign_cnt_missed: "4" }, { cost: 0 }, { signed: "true" }, { quality_cnt: -1 },
    { resign_cnt_daily: 2 }, { sign_cnt: 32 }, { account_id: 4202 }, { aid: [4201] },
    { user_info: { mid: "foreign" } }, { ma_passport_region: "US" }, { game_biz: "hk4e_cn" }]) {
    const session = openHoYoLabGenshinResignCards(source(), async () => ok({ ...info, ...changes }), { verifyProfile });
    await expect(session.readInfo()).rejects.toMatchObject({ reason: "response" });
    await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
  }
  for (const list of [[task, task], [{ ...task, id: 0 }], [{ ...task, status: 0 }],
    [{ ...task, type: {} }], [{ ...task, jump_url: "https://www.hoyolab.com/\n" }]]) {
    const session = openHoYoLabGenshinResignCards(source(), async () => ok({ list }), { verifyProfile });
    await expect(session.readTasks()).rejects.toMatchObject({ reason: "response" });
  }
  const huge = openHoYoLabGenshinResignCards(source(), async () => ok({ ...info, extra: "x".repeat(140_000) }), { verifyProfile });
  await expect(huge.readInfo()).rejects.toMatchObject({ reason: "response" });
  const riskFormat = openHoYoLabGenshinResignCards(source(), async () => ok({ ...info, is_risk: "true" }), { verifyProfile });
  await expect(riskFormat.readInfo()).rejects.toMatchObject({ reason: "response" });
});

test("writes stop on risk, expiration, redirects or transport failure and are never automatically repeated", async () => {
  for (const [respond, expected] of [
    [() => Response.json({ retcode: -100, message: "raw-server-secret" }), { reason: "expired" }],
    [() => Response.json({ retcode: 1034, message: "raw-server-secret" }), { reason: "risk" }],
    [() => ok({ gt_result: { is_risk: true, challenge: "raw-server-secret" } }), { reason: "risk" }],
    [() => Response.json({ retcode: 0, data: {} }, { headers: { "x-rpc-aigis": "raw-server-secret" } }), { reason: "risk" }],
    [() => Response.json({ retcode: -100, message: "too frequently raw-server-secret" }), { reason: "rate-limited" }],
    [() => new Response(null, { status: 429 }), { reason: "rate-limited" }],
    [() => new Response(null, { status: 503 }), { reason: "http", status: 503 }],
    [() => Response.redirect("https://example.invalid/"), { reason: "http" }],
    [() => { throw Error("raw-server-secret"); }, { reason: "transport" }],
    [() => Response.json({ retcode: 123456, message: "raw-server-secret" }), { code: "api", retcode: 123456 }],
  ] as const) {
    let posts = 0;
    const session = openHoYoLabGenshinResignCards(source(), async (_url, init) => {
      if (init.method === "GET") return ok(info);
      posts++;
      return respond();
    }, { verifyProfile });
    await session.readInfo();
    const outcome = session.resign({ confirm: true });
    await expect(outcome).rejects.toMatchObject(expected);
    await expect(outcome).rejects.not.toThrow(/raw-server-secret|passport-fixture|activity-fixture/u);
    await session.readInfo();
    await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "already-attempted" });
    expect(posts).toBe(1);
  }
});

test("success fields do not imply risk while either official is_risk field still blocks writes", async () => {
  for (const success of [true, 1]) {
    for (const action of ["resign", "claim"] as const) {
      let posts = 0;
      const session = openHoYoLabGenshinResignCards(source(), async (url, init) => {
        if (init.method === "GET") return ok(url.pathname.endsWith("task/list") ? { list: [task] } : info);
        posts++;
        return ok({ success, is_risk: false, gt_result: { success, is_risk: 0 } });
      }, { verifyProfile });
      if (action === "resign") {
        await session.readInfo();
        expect(await session.resign({ confirm: true })).toBe("accepted");
      } else {
        await session.readTasks();
        expect(await session.claimTask(7, { confirm: true })).toBe("accepted");
      }
      expect(posts).toBe(1);
    }
  }
  for (const data of [
    { success: true, is_risk: true }, { success: 1, is_risk: 1 },
    { success: true, gt_result: { success: true, is_risk: true } },
    { success: 1, gt_result: { success: 1, is_risk: 1 } },
  ]) {
    for (const action of ["resign", "claim"] as const) {
      let posts = 0;
      const session = openHoYoLabGenshinResignCards(source(), async (url, init) => {
        if (init.method === "GET") return ok(url.pathname.endsWith("task/list") ? { list: [task] } : info);
        posts++;
        return ok(data);
      }, { verifyProfile });
      if (action === "resign") {
        await session.readInfo();
        await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "risk" });
      } else {
        await session.readTasks();
        await expect(session.claimTask(7, { confirm: true })).rejects.toMatchObject({ reason: "risk" });
      }
      expect(posts).toBe(1);
    }
  }
});

test("profile guards run before sending and after receiving, and aborted requests never send", async () => {
  const changed = new Error("synthetic-profile-changed");
  let current = true;
  let calls = 0;
  const session = openHoYoLabGenshinResignCards(source(), async () => {
    calls++;
    current = false;
    return ok(info);
  }, { async verifyProfile() { if (!current) throw changed; } });
  await expect(session.readInfo()).rejects.toBe(changed);
  await expect(session.readInfo()).rejects.toBe(changed);
  expect(calls).toBe(1);
  const controller = new AbortController();
  controller.abort();
  const aborted = openHoYoLabGenshinResignCards(source(), async () => { calls++; return ok(info); },
    { signal: controller.signal, verifyProfile });
  await expect(aborted.readInfo()).rejects.toMatchObject({ reason: "transport" });
  expect(calls).toBe(1);
  const profile = source();
  const mutation = openHoYoLabGenshinResignCards(profile, async () => { calls++; return ok(info); }, { verifyProfile });
  Object.assign(profile, { revision: "changed-revision" });
  await expect(mutation.readInfo()).rejects.toMatchObject({ code: "profile-changed" });
  expect(calls).toBe(1);
});

test("older concurrent reads cannot reopen authorization after a newer exhausted state", async () => {
  const waiting: Array<(response: Response) => void> = [];
  let ready!: () => void;
  const entered = new Promise<void>(resolve => { ready = resolve; });
  const session = openHoYoLabGenshinResignCards(source(), async () => new Promise<Response>(resolve => {
    waiting.push(resolve);
    if (waiting.length === 2) ready();
  }), { verifyProfile });
  const older = session.readInfo();
  const newer = session.readInfo();
  await entered;
  waiting[1]!(ok({ ...info, quality_cnt: 0 }));
  expect((await newer).canResign).toBe(false);
  waiting[0]!(ok(info));
  expect((await older).canResign).toBe(true);
  await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "not-ready" });
});

test("an in-flight write blocks reads and other writes, and a failed card claim remains consumed", async () => {
  let finish!: (response: Response) => void;
  let sent!: () => void;
  const entered = new Promise<void>(resolve => { sent = resolve; });
  let posts = 0;
  const session = openHoYoLabGenshinResignCards(source(), async (_url, init) => {
    if (init.method === "GET") return ok({ list: [task] });
    posts++;
    sent();
    return new Promise<Response>(resolve => { finish = resolve; });
  }, { verifyProfile });
  await session.readTasks();
  const claim = session.claimTask(7, { confirm: true });
  await entered;
  await expect(session.readInfo()).rejects.toMatchObject({ reason: "busy" });
  await expect(session.readTasks()).rejects.toMatchObject({ reason: "busy" });
  await expect(session.resign({ confirm: true })).rejects.toMatchObject({ reason: "busy" });
  await expect(session.claimTask(7, { confirm: true })).rejects.toMatchObject({ reason: "busy" });
  finish(new Response(null, { status: 503 }));
  await expect(claim).rejects.toMatchObject({ reason: "http" });
  await session.readTasks();
  await expect(session.claimTask(7, { confirm: true })).rejects.toMatchObject({ reason: "already-attempted" });
  expect(posts).toBe(1);
});
