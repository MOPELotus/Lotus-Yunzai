import { test, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore, type ProfileRequestContext } from "../packages/account/index.ts";
import { createHoyoClient, type PublicGameRecordRole } from "../packages/hoyo-client/index.ts";

const caller = { qq: "42", profileId: 1, revision: "fixture-v1", game: "zzz", account: { cookie: "ltuid=42;ltoken=caller-only" }, device: { id: "fixture-device", fp: "fixture-fp" },
  role: { uid: "12345678", region: "prod_gf_cn", gameBiz: "nap_cn", nickname: "caller", chosen: true } } as ProfileRequestContext;
const target: PublicGameRecordRole = { uid: "23456789", region: "prod_qd_cn", gameBiz: "nap_cn", nickname: "member" };
const empty = { hadal_ver: "v2", hadal_info_v2: null, unlock: false, has_data: false };

test("five public ZZZ readers keep caller Cookie while signing a separate explicit member target", async () => {
  const paths: string[] = [];
  const client = createHoyoClient(async (url, init) => {
    paths.push(url.pathname);
    expect(new Headers(init.headers).get("cookie")).toBe(caller.account.cookie);
    expect(url.searchParams.get("uid") ?? url.searchParams.get("role_id")).toBe(target.uid);
    expect(url.searchParams.get("region") ?? url.searchParams.get("server")).toBe(target.region);
    expect(url.href).not.toContain(caller.role.uid);
    return Response.json({ retcode: 0, data: empty });
  });
  const options = { scheduleType: 1 as const };
  for (const read of [client.fetchPublicZzzShiyu, client.fetchPublicZzzDeadly, client.fetchPublicZzzHoloBoss, client.fetchPublicZzzVoidFront, client.fetchPublicZzzClimbingTower]) {
    expect(await read(caller, target, options)).toMatchObject({ uid: target.uid, region: target.region, revision: caller.revision });
  }
  expect(paths).toHaveLength(5);
  expect(new Set(paths).size).toBe(5);
  expect(caller.role.uid).toBe("12345678");
});

test("public target survives a caller credential renewal and caller's actual selected role remains unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "zzz-public-renewal-"));
  try {
    await writeFile(join(root, "42.yaml"), `user: { qq: '42' }\nprofile: { id: 1 }\naccount:\n  stuid: '42'\n  stoken: fixture-stoken\n  stoken_cookie: 'stuid=42;stoken=fixture-stoken'\n  cookie: 'ltuid=42;ltoken=old'\n  game_roles: { zzz: [{ uid: '12345678', region: prod_gf_cn, game_biz: nap_cn }] }\n  current_uid: { zzz: '12345678' }\ndevice: { id: fixture-device, fp: fixture-fp }\n`);
    const profiles = createProfileStore(root), source = await profiles.requestSelectedContext("42", 1, "zzz");
    const queries: string[][] = []; let renewals = 0;
    const client = createHoyoClient(async (url, init) => {
      queries.push([url.searchParams.get("role_id")!, new Headers(init.headers).get("cookie")!]);
      return Response.json(queries.length === 1 ? { retcode: -100 } : { retcode: 0, data: empty });
    }, { profiles, async exchange(source) { renewals++; expect(source.qq).toBe("42"); return { cookie: "ltuid=42;ltoken=renewed", ltoken: "renewed" }; } });
    expect(await client.fetchPublicZzzShiyu(source, target, { scheduleType: 1 })).toMatchObject({ uid: target.uid, region: target.region, refreshedCookie: true });
    expect(renewals).toBe(1);
    expect(queries).toEqual([[target.uid, "ltuid=42;ltoken=old"], [target.uid, "ltuid=42;ltoken=renewed"]]);
    expect((await profiles.requestSelectedContext("42", 1, "zzz")).role.uid).toBe(caller.role.uid);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("public privacy responses remain classified and do not renew or retry a member request", async () => {
  let requests = 0, renewals = 0;
  const client = createHoyoClient(async () => { requests++; return Response.json({ retcode: 10102 }); }, {
    profiles: { async accountContext() { return caller; }, async saveRefreshedCredentials() { throw new Error("must not save"); }, async saveRoles() { throw new Error("must not save"); } },
    async exchange() { renewals++; throw new Error("must not renew"); },
  });
  await expect(client.fetchPublicZzzShiyu(caller, target, { scheduleType: 1 })).rejects.toMatchObject({ retcode: 10102 });
  expect(requests).toBe(1); expect(renewals).toBe(0);
});

test("public StarRail panels use caller realm and target role; cross-realm ZZZ targets are rejected before HTTP", async () => {
  let requests = 0;
  const sr = { ...caller, game: "sr", role: { ...caller.role, uid: "123456789", gameBiz: "hkrpg_cn" } } as ProfileRequestContext;
  const srTarget = { uid: "223456789", region: "prod_gf_cn", gameBiz: "hkrpg_cn" };
  const client = createHoyoClient(async (url, init) => {
    requests++;
    expect(new Headers(init.headers).get("cookie")).toBe(caller.account.cookie);
    expect(url.searchParams.get("role_id")).toBe(srTarget.uid);
    return Response.json({ retcode: 0, data: { uid: srTarget.uid, server: srTarget.region, avatar_list: [] } });
  });
  expect(await client.fetchPublicStarRailPanel(sr, srTarget)).toMatchObject({ avatars: [], revision: caller.revision });
  expect(() => client.fetchPublicStarRailPanel(sr, { ...srTarget, gameBiz: "hkrpg_global", region: "prod_official_asia" })).toThrow();
  expect(() => client.fetchPublicZzzShiyu({ ...caller, international: {} } as ProfileRequestContext, target, { scheduleType: 1 })).toThrow();
  expect(requests).toBe(1);
  const overseasTarget = { uid: "812345678", region: "prod_official_asia", gameBiz: "hkrpg_global" };
  const overseas = { ...sr, role: { ...sr.role, uid: "822345678", region: "prod_official_asia", gameBiz: "hkrpg_global" },
    international: { cookie: "ltuid_v2=81;ltoken_v2=overseas-only", passportCookie: "", language: "zh-cn", deviceId: "fixture-device", accountId: "81", realm: "SG", game: "sr" } } as ProfileRequestContext;
  const osClient = createHoyoClient(async (url, init) => {
    expect(url.hostname).toBe("bbs-api-os.hoyolab.com");
    expect(new Headers(init.headers).get("cookie")).toBe(overseas.international!.cookie);
    expect(url.searchParams.get("role_id")).toBe(overseasTarget.uid);
    return Response.json({ retcode: 0, data: { uid: overseasTarget.uid, server: overseasTarget.region, avatar_list: [] } });
  });
  expect(await osClient.fetchPublicStarRailPanel(overseas, overseasTarget)).toMatchObject({ avatars: [] });
});

test("overseas public panel guards verify the caller's owned role rather than requiring ownership of the public target", async () => {
  const source = { ...caller, game: "sr", role: { ...caller.role, uid: "822345678", region: "prod_official_asia", gameBiz: "hkrpg_global" },
    international: { cookie: "ltuid_v2=81;ltoken_v2=overseas-only", passportCookie: "", language: "zh-cn", deviceId: "fixture-device", accountId: "81", realm: "SG" } } as ProfileRequestContext;
  const target = { uid: "812345678", region: "prod_official_asia", gameBiz: "hkrpg_global" };
  let guarded = 0;
  const client = createHoyoClient(async (url, init) => {
    expect(url.searchParams.get("role_id")).toBe(target.uid);
    expect(new Headers(init.headers).get("cookie")).toBe(source.international!.cookie);
    return Response.json({ retcode: 0, data: { uid: target.uid, server: target.region, avatar_list: [] } });
  }, { profiles: {
    async accountContext() { return source; }, async requestContext(owner, id, game, uid) { guarded++; expect([owner, id, game, uid]).toEqual([source.qq, source.profileId, "sr", source.role.uid]); return source; },
    async saveRefreshedCredentials() { throw new Error("no renewal expected"); }, async saveRoles() { throw new Error("no save expected"); },
  }, async exchange() { throw new Error("no exchange expected"); } });
  expect(await client.fetchPublicStarRailPanel(source, target)).toMatchObject({ avatars: [], revision: source.revision });
  expect(guarded).toBeGreaterThan(1);
});

test("revoked public target authority stops a retry before a second HTTP attempt", async () => {
  let requests = 0, checks = 0, allowed = true;
  const client = createHoyoClient(async () => { requests++; allowed = false; return new Response("temporary", { status: 503 }); });
  await expect(client.fetchPublicZzzShiyu(caller, target, { scheduleType: 1, async verifyTarget() { checks++; if (!allowed) throw new Error("target-withdrawn"); } })).rejects.toThrow("target-withdrawn");
  expect(requests).toBe(1); expect(checks).toBeGreaterThan(1);
});

test("five overseas ZZZ public endpoints use OS Cookie and target selectors while guards retain caller ownership", async () => {
  const own = { ...caller, role: { ...caller.role, uid: "1000000042", region: "prod_gf_us", gameBiz: "nap_global" },
    international: { cookie: "ltuid_v2=81;ltoken_v2=os-caller", passportCookie: "", language: "zh-cn", deviceId: "fixture-device", accountId: "81", realm: "SG" } } as ProfileRequestContext;
  const publicRole = { uid: "1000000043", region: "prod_gf_us", gameBiz: "nap_global" };
  let current = own, guards = 0;
  const calls: string[][] = [];
  const client = createHoyoClient(async (url, init) => {
    expect(url.hostname).toBe("sg-act-public-api.hoyolab.com");
    expect(url.searchParams.get("uid") ?? url.searchParams.get("role_id")).toBe(publicRole.uid);
    expect(url.searchParams.get("region") ?? url.searchParams.get("server")).toBe(publicRole.region);
    const cookie = new Headers(init.headers).get("cookie")!;
    expect(cookie).toBe(current.international!.cookie);
    expect(cookie).not.toContain(caller.account.cookie);
    calls.push([url.pathname, cookie]);
    return Response.json({ retcode: 0, data: empty });
  }, { profiles: {
    async accountContext() { return current; }, async requestContext(owner, id, game, uid) { guards++; expect([owner, id, game, uid]).toEqual([own.qq, own.profileId, "zzz", own.role.uid]); return current; },
    async saveRefreshedCredentials() { throw new Error("no CN renewal on OS"); }, async saveRoles() { throw new Error("no save"); },
  }, async exchange() { throw new Error("no CN exchange on OS"); } });
  const options = { scheduleType: 1 as const };
  for (const read of [client.fetchPublicZzzShiyu, client.fetchPublicZzzDeadly, client.fetchPublicZzzHoloBoss, client.fetchPublicZzzVoidFront, client.fetchPublicZzzClimbingTower]) {
    expect(await read(current, publicRole, options)).toMatchObject({ uid: publicRole.uid, region: publicRole.region });
  }
  expect(calls).toHaveLength(5); expect(new Set(calls.map(call => call[0])).size).toBe(5); expect(guards).toBeGreaterThan(5);
  current = { ...own, revision: "renewed-os-revision", international: { ...own.international!, cookie: "ltuid_v2=81;ltoken_v2=os-renewed" } };
  expect(await client.fetchPublicZzzShiyu(current, publicRole, options)).toMatchObject({ uid: publicRole.uid, region: publicRole.region, revision: current.revision });
  expect(calls.at(-1)?.[1]).toBe(current.international!.cookie);
  expect(() => client.fetchPublicZzzShiyu(current, target, options)).toThrow();
  expect(() => client.fetchPublicZzzShiyu(caller, publicRole, options)).toThrow();
});

test("overseas public ZZZ privacy denial stays one classified read and never falls into CN credentials", async () => {
  let reads = 0;
  const source = { ...caller, role: { ...caller.role, uid: "1000000042", region: "prod_gf_us", gameBiz: "nap_global" },
    international: { cookie: "ltuid_v2=81;ltoken_v2=os-caller", passportCookie: "", language: "zh-cn", deviceId: "fixture-device", accountId: "81", realm: "SG" } } as ProfileRequestContext;
  const client = createHoyoClient(async (url, init) => { reads++; expect(url.hostname).toBe("sg-act-public-api.hoyolab.com"); expect(new Headers(init.headers).get("cookie")).toBe(source.international!.cookie); return Response.json({ retcode: 10102 }); });
  await expect(client.fetchPublicZzzShiyu(source, { uid: "1000000043", region: "prod_gf_us", gameBiz: "nap_global" }, { scheduleType: 1 })).rejects.toMatchObject({ retcode: 10102, code: "api" });
  expect(reads).toBe(1);
});
