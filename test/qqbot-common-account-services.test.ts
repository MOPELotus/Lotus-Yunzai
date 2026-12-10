import { expect, test } from "bun:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "../packages/account/index.ts";
import { issueScopedBusinessIdentity, type ScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { createMiyousheBalanceQuery } from "../lib/miyoushe-balance.ts";
import { createAccountCookieStatus } from "../lib/account-cookie-status.ts";
import { createProfileHoyoClient } from "../packages/hoyo-client/index.ts";
import { accountCommands, removeSelectedGameLogin } from "../lib/account-commands.ts";
import { deviceCommands } from "../lib/device-commands.ts";
import { hoyoLabProfileCommands } from "../lib/hoyolab-profile-commands.ts";
import { cloudProfileCommands, createCloudGenshinWalletQuery } from "../lib/cloud-profile-commands.ts";
import type { ProtocolBusinessDelivery } from "../lib/protocol-business-tasks.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";
const principal = "a".repeat(64), owner = `qqbot_${principal}`;
const login = { stuid: "1234567", stoken: "fixture-stoken", mid: "fixture-mid", credentials: {
  cookie: "ltuid=1234567; cookie_token=fixture-cookie; ltoken=fixture-ltoken",
  stokenCookie: "stuid=1234567; stoken=fixture-stoken", ltoken: "fixture-ltoken" },
  roles: { gs: [{ uid: "100000001", region: "cn_gf01", nickname: "fixture", gameBiz: "hk4e_cn", chosen: true }], sr: [], zzz: [] } };
function context(scope: ScopedBusinessIdentity, message = "", type: "private" | "group" = "private"): MessageFallbackContext & { protocolDelivery?: ProtocolBusinessDelivery } {
  return { profileOwner: scope, normalizedMessage: message, message_type: type,
    isMaster: false, isBotMaster: () => false, reply: () => true,
    protocolDelivery: { available: true, subscribe: async () => true, unsubscribe: async () => true } };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-qqbot-common-account-"));
  const store = createProfileStore(root, { scopedOwner: owner });
  await store.saveLogin(await store.openLoginSlot(owner), login);
  const makeScope = (conversationKey = "private") => issueScopedBusinessIdentity({protocolActor:"fixture", principal, realmKey: "b".repeat(64),
    conversationKey, authRevision: "fixture-revision", store, dataRoot: root, storageOwnerKey: owner, current: () => true, signal: new AbortController().signal });
  return { root, store, makeScope, scope: makeScope(), close: () => rm(root, { recursive: true, force: true }) };
}

test("QQBot account list and clear use the injected opaque store without numeric QQ or production fallback", async () => {
  const f = await fixture();
  try {
    const module = accountCommands("/not-used", () => true, undefined, undefined, { profileScope: f.scope });
    const list = await module.commands["#登录列表"]!("", context(f.scope));
    expect(String(list)).toContain("档案 1"); expect(String(list)).not.toContain(owner);
    const otherConversation = f.makeScope("linked-group");
    expect(await module.commands["#清除登录"]!("", context(otherConversation))).toEqual([]);
    expect(await module.commands["#清除登录"]!("", { ...context(f.scope), profileOwner: { ...f.scope } })).toEqual([]);
    expect((await f.store.describe(owner, 1)).loggedIn).toBe(true);
    expect(await module.commands["#清除登录"]!("", context(f.scope))).toContain("清除");
    expect((await f.store.describe(owner, 1)).loggedIn).toBe(false);
    expect((await readdir(f.root)).filter(x => x.endsWith(".yaml"))).toEqual([`${owner}.yaml`]);
    const legacy = accountCommands(f.root, () => true);
    expect(String(await legacy.commands["#登录列表"]!("", context(f.scope)))).not.toContain("档案 1");
  } finally { await f.close(); }
});

test("QQBot international cookie and language settings use the private capability, with fake verification only", async () => {
  const f = await fixture(); let verified = 0;
  try {
    const module = hoyoLabProfileCommands("/not-used", f.scope.signal, { profileScope: f.scope,
      viewProfile: () => "saved", verifyCookie: async (cookie, _transport, options) => {
        verified++; await options?.verifyProfile?.();
        return { cookie, accountId: "800", realm: "EU", activityCookie: "ltuid=800; ltoken=fixture" };
      } });
    const bind = "#绑定国际服cookie account_id=800; cookie_token=fixture";
    expect(await module.fallback!(bind, context(f.scope, bind, "group"))).toContain("私聊");
    expect(verified).toBe(0);
    expect(await module.fallback!(bind, context(f.scope, bind))).toBe("saved");
    expect(verified).toBe(1);
    const change = "#设置海外服语言 EN_us";
    expect(await module.fallback!(change, context(f.scope, change, "group"))).toBe("saved");
    expect((await f.store.describe(owner, 1)).international.language).toBe("EN_us");
    f.scope.abort();
    expect(await module.fallback!(bind, context(f.scope, bind))).toBeUndefined();
    expect(verified).toBe(1);
  } finally { await f.close(); }
});

test("QQBot device pending state cannot cross conversations and does not need forged numeric transport ids", async () => {
  const f = await fixture(); const group = f.makeScope("group");
  try {
    const a = deviceCommands(undefined, f.scope.signal, () => "saved", undefined, { profileScope: f.scope });
    const b = deviceCommands(undefined, group.signal, () => "saved", undefined, { profileScope: group });
    const open = "#绑定设备";
    await a.fallback!(open, context(f.scope, open));
    const payload = '{"device_id":"01234567-0123-4567-89ab-0123456789ab","device_fp":"A1B2C3D4E5F67"}';
    expect(await a.fallback!(payload, context(group, payload))).toBeUndefined();
    await b.fallback!(payload, context(group, payload, "group"));
    expect((await f.store.describe(owner, 1)).deviceBound).toBe(false);
    expect(await a.fallback!(payload, context(f.scope, payload))).toBe("saved");
    expect((await f.store.describe(owner, 1)).deviceBound).toBe(true);
  } finally { f.scope.abort(); group.abort(); await f.close(); }
});

test("QQBot cloud binding uses injected transport, owner and cancellation; wallet query rejects cross-owner ids", async () => {
  const f = await fixture(); let saves = 0, requests = 0;
  const token = "ai=4;ci=1;oi=fixture-open;ct=fixture-secret;si=fixture-sig;bi=hk4e_cn";
  const transport = (async () => { throw new Error("fake wallets must not perform HTTP"); }) as unknown as typeof fetch;
  const readProfile = async (qq: string) => { expect(qq).toBe(owner); return { loggedIn: true, revision: "r1" }; };
  try {
    const module = cloudProfileCommands({ profileScope: f.scope, signal: f.scope.signal, transport, readProfile,
      readWallet: async (_token, received, options) => { expect(received).toBe(transport); requests++; await options?.verifyProfile?.(); return { freeTimeMinutes: 3 }; },
      saveToken: async (qq, _id, _revision, _game, _token, signal) => { expect(qq).toBe(owner); signal.throwIfAborted(); saves++; },
      setEnabled: async () => undefined, viewProfile: () => "saved" });
    const bind = `#绑定云原神token ${token}`;
    expect(await module.fallback!(bind, context(f.scope, bind))).toBe("saved"); expect(saves).toBe(1);
    const query = createCloudGenshinWalletQuery({ profileScope: f.scope, readProfile,
      readDomesticCloud: async () => ({ loggedIn: true, revision: "r1", token }),
      readWallet: async () => { requests++; return { freeTimeMinutes: 3 }; } });
    expect(await query(123, 1, f.scope.signal)).toBeUndefined();
    expect(await query(owner, 1, f.scope.signal)).toContain("3");
    f.scope.abort(); expect(await query(owner, 1, new AbortController().signal)).toBeUndefined();
    expect(await module.fallback!(bind, context(f.scope, bind))).toBeUndefined();
    expect(requests).toBe(2); expect(saves).toBe(1);
  } finally { await f.close(); }
});

test("revoking a capability during verification or an optional card suppresses late writes and replies", async () => {
  const f = await fixture();
  try {
    const module = hoyoLabProfileCommands(undefined, new AbortController().signal, { profileScope: f.scope,
      viewProfile: () => { throw new Error("must not render a revoked account"); },
      verifyCookie: async cookie => { f.scope.abort(); return { cookie, accountId: "800", realm: "EU" }; } });
    const bind = "#绑定国际服cookie account_id=800; cookie_token=fixture";
    expect(await module.fallback!(bind, context(f.scope, bind))).toBeUndefined();
    expect((await f.store.describe(owner, 1)).international.hasCookie).toBe(false);
    const second = f.makeScope("second");
    const account = accountCommands(undefined, () => true, undefined, async (_title, lead) => {
      expect(lead).not.toContain(owner); second.abort(); return { png: new Uint8Array([1]) };
    }, { profileScope: second });
    expect(await account.commands["#登录列表"]!("", context(second))).toEqual([]);
  } finally { await f.close(); }
});

test("cloud and international enable switches require a durable scheduler target before changing flags", async () => {
  const f = await fixture(); let writes = 0; const subscribed: unknown[] = [];
  try {
    const cloud = cloudProfileCommands({ profileScope: f.scope, signal: f.scope.signal,
      readProfile: async () => ({ loggedIn: true, revision: "r1" }),
      saveToken: async () => { writes++; }, setEnabled: async () => { writes++; }, viewProfile: () => "saved" });
    for (const delivery of [undefined, { available: false, subscribe: async () => true, unsubscribe: async () => true },
      { available: true, subscribe: async () => false, unsubscribe: async () => true }]) {
      const command = "#启用云原神";
      expect(await cloud.fallback!(command, Object.assign(context(f.scope, command), { protocolDelivery: delivery }))).toContain("未启用");
    }
    expect(writes).toBe(0);
    const os = hoyoLabProfileCommands(undefined, f.scope.signal, { profileScope: f.scope, viewProfile: () => "saved" });
    const toggle = "#开启国际服";
    expect(await os.fallback!(toggle, Object.assign(context(f.scope, toggle), { protocolDelivery: undefined }))).toContain("未启用");
    const ctx = { ...context(f.scope, "#启用云原神"), protocolDelivery: { available: true,
      subscribe: async (task: unknown) => { subscribed.push(task); return true; },
      unsubscribe: async () => { throw new Error("individual switch must not remove other tasks"); } } };
    expect(await cloud.fallback!(ctx.normalizedMessage, ctx)).toBe("saved");
    expect(subscribed).toEqual([{ key: "common-checkin", scope: "principal", type: "qqbot-common-checkin", intervalMs: 60_000, payload: { version: 1 } }]);
    expect(await cloud.fallback!("#关闭云原神", Object.assign({ ...ctx, normalizedMessage: "#关闭云原神" }, { protocolDelivery: undefined }))).toBe("saved");
    expect(writes).toBe(2);
  } finally { await f.close(); }
});


test("opaque balance and cookie status queries reject numeric/cross-owner calls and reuse the selected store", async () => {
  const f = await fixture(); let calls = 0;
  try {
    const transport: Parameters<typeof createMiyousheBalanceQuery>[1] = async url => {
      expect(url.pathname).toBe("/apihub/wapi/getUserMissionsState"); calls++;
      return Response.json({ retcode: 0, data: { uid: login.stuid, total_points: 123, can_get_points: 0 } });
    };
    const query = createMiyousheBalanceQuery("/not-used", transport, { profileScope: f.scope });
    expect(await query(42, 1, f.scope.signal)).toBeUndefined();
    expect(await query(owner, 1, f.scope.signal)).toContain("123");
    expect(calls).toBe(1);
    const client = createProfileHoyoClient(f.scope.store, transport);
    const cookie = createAccountCookieStatus(f.scope.store, { ...client, checkLoginCookie: async source => ({ state: "valid" as const, revision: source.revision }) }, { profileScope: f.scope });
    expect(await cookie({ user: 42, signal: f.scope.signal, isCurrent: () => true })).toBeUndefined();
    expect(await cookie({ user: owner, signal: f.scope.signal, isCurrent: () => true })).toContain("有效");
    f.scope.abort();
    expect(await query(owner, 1, new AbortController().signal)).toBeUndefined();
    expect(calls).toBe(1);
  } finally { await f.close(); }
});


test("selected-game login removal accepts only the injected scoped owner's store", async () => {
  const f = await fixture();
  try {
    const operation = { user: owner, signal: f.scope.signal, isCurrent: () => true, profileScope: f.scope };
    expect(await removeSelectedGameLogin(f.store, "gs", operation)).toBeUndefined();
    expect((await f.store.describe(owner, 1)).loggedIn).toBe(true);
    expect(await removeSelectedGameLogin(f.scope.store, "gs", operation)).toContain("清除");
    expect((await f.store.describe(owner, 1)).loggedIn).toBe(false);
  } finally { await f.close(); }
});
