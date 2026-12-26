import { expect, test } from "bun:test";
import type { ProfileRequestContext } from "@lotus-yunzai/account";
import {
  bindHoYoLabGenshinMimo, readHoYoLabGenshinMimo, readHoYoLabGenshinServerAccount,
  readHoYoLabGenshinServers,
} from "../packages/hoyo-client/hoyolab-mimo.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";

const source = {
  game: "gs", role: { uid: "812345678", region: "os_asia", gameBiz: "hk4e_global" },
  account: { cookie: "domestic-secret=must-not-send" },
  international: { accountId: "4201", cookie: "ltuid=4201; ltoken=fixture-token", language: "en-us",
    passportCookie: "account_id=4201; cookie_token=passport-must-not-send", realm: "SG", deviceId: "fixture" },
} as unknown as ProfileRequestContext;
const role = { uid: "612345678", region: "os_usa", nickname: "fixture-role" };
const account = { game_uid: role.uid, region: role.region, nickname: role.nickname, game_biz: "hk4e_global" };
const index = { act_list: [{ uid: "0", region: "", act_info: { version_id: 12, game_id: 2 } }] };
const ok = (data: unknown) => Response.json({ retcode: 0, data });
const verifyProfile = async () => {};

test("public server metadata sends no credential and parses the actual official response shape", async () => {
  const servers = [{ name: "America Server", region: "os_usa" }, { name: "Europe Server", region: "os_euro" },
    { name: "Asia Server", region: "os_asia" }, { name: "TW, HK, MO Server", region: "os_cht" }];
  expect(await readHoYoLabGenshinServers(async (url, init) => {
    expect(url.href).toBe("https://api-account-os.hoyolab.com/account/binding/api/getAllRegions?game_biz=hk4e_global");
    expect(new Headers(init.headers).get("cookie")).toBeNull();
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.proxy).toBe(false);
    return ok({ list: servers });
  })).toEqual(servers.map(({ region, name }) => ({ region, name })));
});

test("MIMO status and server role use only the verified activity account, with guards before and after requests", async () => {
  const events: string[] = [];
  const options = { async verifyProfile() { events.push("verify"); } };
  const transport: HoyoTransport = async (url, init) => {
    events.push("request");
    const headers = new Headers(init.headers);
    expect(headers.get("cookie")).toBe("ltuid=4201; ltoken=fixture-token");
    expect(headers.has("DS")).toBe(false);
    expect(headers.get("x-rpc-language")).toBe("en-us");
    if (url.hostname === "sg-public-api.hoyolab.com") {
      expect(url.pathname).toBe("/event/e2023mimotravel/qiuqiu/index");
      expect(url.searchParams.get("game_id")).toBe("2");
      return ok(index);
    }
    expect(url.pathname).toBe("/binding/api/getUserGameRolesByLtoken");
    expect(url.searchParams.get("region")).toBe("os_usa");
    return ok({ list: [account] });
  };
  expect(await readHoYoLabGenshinMimo(source, transport, options)).toEqual({ versionId: 12 });
  expect(await readHoYoLabGenshinServerAccount(source, "os_usa", transport, options)).toEqual(role);
  expect(events).toEqual(["verify", "request", "verify", "verify", "request", "verify"]);
  const modern = { ...source, international: { ...source.international!, cookie:
    "ltuid_v2=4201; ltoken_v2=v2_fixture; ltmid_v2=fixture-mid; theme=dark" } };
  expect(await readHoYoLabGenshinMimo(modern, async (_url, init) => {
    expect(new Headers(init.headers).get("cookie")).toBe("ltuid_v2=4201; ltoken_v2=v2_fixture; ltmid_v2=fixture-mid");
    return ok({ act_list: [{ uid: role.uid, region: role.region, act_info: { version_id: 13 } }] });
  })).toEqual({ versionId: 13, boundUid: role.uid, boundRegion: role.region });
});

test("malformed account ownership and domestic profiles are rejected before transport", async () => {
  let calls = 0;
  const transport: HoyoTransport = async () => { calls++; return ok(index); };
  for (const candidate of [
    { ...source, international: undefined },
    { ...source, role: { ...source.role, gameBiz: "hk4e_cn" } },
    { ...source, game: "sr" },
    { ...source, international: { ...source.international!, cookie: "ltuid=4299; ltoken=fixture-token" } },
    { ...source, international: { ...source.international!, cookie: "ltuid=4201; ltoken=fixture-token; ltuid=4201" } },
    { ...source, international: { ...source.international!, cookie: "ltuid_v2=4201; ltoken_v2=v2_fixture" } },
  ] as ProfileRequestContext[]) await expect(readHoYoLabGenshinMimo(candidate, transport)).rejects.toMatchObject({ reason: "account" });
  expect(calls).toBe(0);
});

test("binding verifies fresh server ownership and event before exactly one explicit write", async () => {
  const calls: string[] = [], events: string[] = [];
  const transport: HoyoTransport = async (url, init) => {
    calls.push(`${init.method}:${url.pathname}`);
    events.push("request");
    if (url.pathname.endsWith("getUserGameRolesByLtoken")) return ok({ list: [account] });
    if (url.pathname.endsWith("/index")) return ok(index);
    expect(url.href).toBe("https://sg-public-api.hoyolab.com/event/e2023mimotravel/qiuqiu/bind_game_info?lang=en-us");
    expect(init.body).toBe(JSON.stringify({ uid: role.uid, region: role.region, game_id: 2, version_id: 12 }));
    expect(init.readRetry).toBe(false);
    return ok({});
  };
  await bindHoYoLabGenshinMimo(source, { role, state: { versionId: 12 } }, transport,
    { async verifyProfile() { events.push("verify"); } });
  expect(calls).toEqual(["GET:/binding/api/getUserGameRolesByLtoken", "GET:/event/e2023mimotravel/qiuqiu/index",
    "POST:/event/e2023mimotravel/qiuqiu/bind_game_info"]);
  expect(events).toEqual(Array.from({ length: 3 }, () => ["verify", "request", "verify"]).flat());
});

test("changed activity, role ownership, and already-bound state never reach a binding write", async () => {
  for (const [roleData, stateData] of [
    [{ list: [] }, index],
    [{ list: [{ ...account, game_uid: "612345679" }] }, index],
    [{ list: [account] }, { act_list: [{ uid: "0", region: "", act_info: { version_id: 13 } }] }],
    [{ list: [account] }, { act_list: [{ uid: "612345679", region: "os_usa", act_info: { version_id: 12 } }] }],
  ]) {
    let writes = 0;
    await expect(bindHoYoLabGenshinMimo(source, { role, state: { versionId: 12 } }, async (url, init) => {
      if (init.method === "POST") writes++;
      return ok(url.pathname.endsWith("/index") ? stateData : roleData);
    }, { verifyProfile })).rejects.toMatchObject({ reason: "changed" });
    expect(writes).toBe(0);
  }
});

test("unknown write outcome is not retried, and raw service messages stay private", async () => {
  let writes = 0;
  await expect(bindHoYoLabGenshinMimo(source, { role, state: { versionId: 12 } }, async (url, init) => {
    if (init.method === "POST") { writes++; throw new Error("fixture secret must not escape"); }
    return ok(url.pathname.endsWith("/index") ? index : { list: [account] });
  }, { verifyProfile })).rejects.toMatchObject({ reason: "unknown", message: "hoyolab-mimo:unknown" });
  expect(writes).toBe(1);
  await expect(readHoYoLabGenshinMimo(source, async () => Response.json({ retcode: -100, message: "fixture secret" })))
    .rejects.toMatchObject({ reason: "expired", message: "hoyolab-mimo:expired" });
});

test("invalid and interrupted binding responses preserve the unknown write outcome", async () => {
  for (const response of [new Response("{broken-json"), new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"retcode":0')); controller.error(new Error("fixture interrupted")); },
  }))]) {
    let writes = 0;
    await expect(bindHoYoLabGenshinMimo(source, { role, state: { versionId: 12 } }, async (url, init) => {
      if (init.method === "POST") { writes++; return response; }
      return ok(url.pathname.endsWith("/index") ? index : { list: [account] });
    }, { verifyProfile })).rejects.toMatchObject({ reason: "unknown" });
    expect(writes).toBe(1);
  }
});

test("malformed status/role data and redirects are rejected without fallback", async () => {
  for (const data of [{}, { act_list: [] }, { act_list: [{ uid: "0", region: "", act_info: { version_id: "12" } }] },
    { act_list: [{ uid: "612345678", region: "unknown", act_info: { version_id: 12 } }] }]) {
    await expect(readHoYoLabGenshinMimo(source, async () => ok(data))).rejects.toMatchObject({ reason: "response" });
  }
  for (const data of [{ list: [{ ...account, region: "os_asia" }] }, { list: [account, account] },
    { list: [{ ...account, game_biz: "hkrpg_global" }] }]) {
    await expect(readHoYoLabGenshinServerAccount(source, "os_usa", async () => ok(data))).rejects.toMatchObject({ reason: "response" });
  }
  await expect(readHoYoLabGenshinMimo(source, async () => Response.redirect("https://example.invalid")))
    .rejects.toMatchObject({ reason: "transport" });
});

test("profile guards invalidate reads before any output and stop writes before transport", async () => {
  let calls = 0, checks = 0;
  await expect(readHoYoLabGenshinMimo(source, async () => { calls++; return ok(index); }, {
    async verifyProfile() { if (++checks === 2) throw new Error("profile changed"); },
  })).rejects.toThrow("profile changed");
  expect(calls).toBe(1);
  await expect(bindHoYoLabGenshinMimo(source, { role, state: { versionId: 12 } }, async () => {
    calls++; return ok({});
  })).rejects.toMatchObject({ reason: "input" });
  expect(calls).toBe(1);
});
