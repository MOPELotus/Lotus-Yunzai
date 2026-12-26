import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "@lotus-yunzai/account";
import { hoyoLabResignCardCommands, matchHoYoLabResignCardCommand } from "../lib/hoyolab-resign-card-commands.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { protocolConversationKey } from "../lib/adapters/optional-protocol.ts";

function document(id = 1, owner = "42") {
  return { version: 1, enabled: false, user: { qq: owner }, profile: { id }, account: {
    stuid: "9001", stoken: "domestic-fixture", cookie: "account_id=9001; cookie_token=domestic-fixture",
    current_uid: { gs: "100123456" }, game_roles: { gs: [{ uid: "100123456", region: "cn_gf01", game_biz: "hk4e_cn" }] },
  }, games: { cn: { enable: true }, os: { enable: false, lang: "en-us", genshin: { checkin: false },
    cookie: "account_id=4201; cookie_token=fixture-passport", verified_account_id: "4201", verified_realm: "SG",
    verified_activity_cookie: "ltuid=4201; ltoken=fixture-activity", current_uid: { gs: "812345678" },
    game_roles: { gs: [{ uid: "812345678", region: "os_asia", game_biz: "hk4e_global" }] },
  } } };
}
async function fixture(owner = "42") {
  const directory = await mkdtemp(join(tmpdir(), "lotus-resign-commands-"));
  await writeFile(join(directory, `${owner}.yaml`), Bun.YAML.stringify(document(1, owner)));
  await writeFile(join(directory, `${owner}-2.yaml`), Bun.YAML.stringify(document(2, owner)));
  return { directory, profiles: createProfileStore(directory, owner.startsWith("qqbot_") ? { scopedOwner: owner } : {}),
    async close() { await rm(directory, { recursive: true, force: true }); } };
}
function apiFixture() {
  const api = { reads: 0, writes: [] as string[], info: { sign_cnt_missed: 2, resign_cnt_daily: 0, resign_cnt_monthly: 0,
    resign_limit_daily: 1, resign_limit_monthly: 3, quality_cnt: 2, cost: 1 },
    task: { id: 123, name: "fixture task", status: "TT_Done", type: "TT_BBS", current: 1, total: 1 },
    unknown: false, failAfterWrite: false, updateAfterWrite: true, beforeRead: undefined as undefined | (() => Promise<void>),
    transport: undefined as unknown as HoyoTransport };
  api.transport = async (url, init) => {
    expect(url.origin).toBe("https://sg-act-public-api.hoyolab.com");
    expect(new Headers(init.headers).get("cookie")).toBe("account_id=4201; cookie_token=fixture-passport");
    expect(url.searchParams.has("uid")).toBe(false);
    expect(url.searchParams.has("region")).toBe(false);
    if (init.method === "POST") {
      api.writes.push(url.pathname);
      expect(init.readRetry).toBe(false);
      if (api.updateAfterWrite) {
        if (url.pathname.endsWith("/task/award")) { api.task.status = "TT_Award"; api.info.quality_cnt++; }
        else { api.info.sign_cnt_missed--; api.info.quality_cnt--; api.info.resign_cnt_daily++; api.info.resign_cnt_monthly++; }
      }
      if (api.unknown) throw new Error("fixture provider secret");
      return Response.json({ retcode: 0, data: {} });
    }
    api.reads++;
    await api.beforeRead?.();
    if (api.failAfterWrite && api.writes.length) throw new Error("fixture read unavailable");
    return Response.json({ retcode: 0, data: url.pathname.endsWith("/task/list") ? { list: [api.task] } : api.info });
  };
  return api;
}
function context(message: string, overrides: Partial<MessageFallbackContext> = {}): MessageFallbackContext {
  return { normalizedMessage: message, message_type: "private", user_id: 42, self_id: 99,
    isMaster: false, isBotMaster: () => false, reply: () => true, ...overrides };
}
function confirmation(value: unknown) {
  const code = /#国际服原神确认补签卡 ([a-f0-9]{12})/u.exec(String(value))?.[1];
  expect(code).toBeDefined();
  return code!;
}

test("make-up card commands retain explicit Genshin overseas scope and do not take the existing retry command", () => {
  expect(matchHoYoLabResignCardCommand("#国际服原神补签卡")).toEqual({ kind: "status", profileId: 1 });
  expect(matchHoYoLabResignCardCommand("#国际服原神补签卡任务 档案2")).toEqual({ kind: "tasks", profileId: 2 });
  expect(matchHoYoLabResignCardCommand("#国际服原神领取补签卡 123")).toEqual({ kind: "claim", id: 123, profileId: 1 });
  expect(matchHoYoLabResignCardCommand("#国际服原神使用补签卡")).toEqual({ kind: "resign", profileId: 1 });
  for (const message of ["#补签", "#国际服星铁补签卡", "#国际服绝区零补签卡", "#国际服原神购买补签卡",
    "#国际服原神领取补签卡 -1", "#国际服原神确认补签卡 1", "别人 #国际服原神补签卡"]) {
    expect(matchHoYoLabResignCardCommand(message)).toBeUndefined();
  }
});

test("status and task reads use the selected profile's verified overseas account without changing domestic selection or schedules", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  try {
    const before = await readFile(join(f.directory, "42.yaml"));
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    const run = (message: string) => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
    expect(await run("#国际服原神补签卡")).toContain("HoYoLAB账户级");
    expect(await run("#国际服原神补签卡任务")).toContain("[123]");
    expect(await run("#国际服原神补签卡任务")).toContain("可领取");
    expect(await run("#国际服原神补签卡帮助")).toBe("https://www.lotusshared.cn/yunzai/");
    expect(await readFile(join(f.directory, "42.yaml"))).toEqual(before);
    expect((await f.profiles.savedRole("42", 1, "gs")).uid).toBe("100123456");
    expect(api.writes).toEqual([]);
  } finally { await f.close(); }
});

test("claiming a completed task requires the original private session and profile, then verifies its receipt by readback", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    const run = (message: string, changes: Partial<MessageFallbackContext> = {}) => module.fallback!(message,
      context(message, { privateCredentialSignal: signal, ...changes }));
    const prepared = await run("#国际服原神领取补签卡 123"), code = confirmation(prepared);
    expect(prepared).toContain("fixture task");
    expect(api.writes).toEqual([]);
    expect(await run(`#国际服原神确认补签卡 ${code}`, { privateCredentialSignal: new AbortController().signal })).toContain("确认码无效");
    expect(await run(`#国际服原神确认补签卡 ${code} 档案2`)).toContain("确认码无效");
    expect(await run(`#国际服原神确认补签卡 ${code}`)).toContain("已领取任务 [123]");
    expect(api.writes).toEqual(["/event/sol/task/award"]);
    expect(await run(`#国际服原神确认补签卡 ${code}`)).toContain("确认码无效");
    expect(api.writes).toHaveLength(1);
  } finally { await f.close(); }
});

test("using a card confirms one explicit account-level make-up operation and verifies the changed monthly count", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    const run = (message: string) => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
    const prepared = await run("#国际服原神使用补签卡"), code = confirmation(prepared);
    expect(prepared).toContain("本次消耗：1 张");
    expect(api.writes).toEqual([]);
    expect(await run(`#国际服原神确认补签卡 ${code}`)).toContain("已完成本月一次补签");
    expect(api.writes).toEqual(["/event/sol/resign"]);
    expect(api.info.quality_cnt).toBe(1);
  } finally { await f.close(); }
});

test("group, delegated and missing private credentials cannot read cards or prepare writes", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    for (const changes of [{ message_type: "group" as const }, { isDelegated: true }, { privateCredentialSignal: undefined },
      { profileOwner: {} as never }]) {
      const message = "#国际服原神使用补签卡";
      expect(await module.fallback!(message, context(message, { privateCredentialSignal: signal, ...changes }))).toContain("本人");
    }
    expect(api.reads).toBe(0); expect(api.writes).toEqual([]);
  } finally { await f.close(); }
});

test("expiry, profile revision, task progress and card changes invalidate the confirmation before any write", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  let clock = 1000;
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport, now: () => clock });
    const run = (message: string) => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
    const expired = confirmation(await run("#国际服原神使用补签卡"));
    clock += 5 * 60_000;
    expect(await run(`#国际服原神确认补签卡 ${expired}`)).toContain("确认码无效");
    const changedCards = confirmation(await run("#国际服原神使用补签卡"));
    api.info.quality_cnt++;
    expect(await run(`#国际服原神确认补签卡 ${changedCards}`)).toContain("发生变化");
    const changedTask = confirmation(await run("#国际服原神领取补签卡 123"));
    api.task.status = "TT_Award";
    expect(await run(`#国际服原神确认补签卡 ${changedTask}`)).toContain("发生变化");
    const changedProfile = confirmation(await run("#国际服原神使用补签卡"));
    await writeFile(join(f.directory, "42.yaml"), Bun.YAML.stringify({ ...document(), fixture_revision: "new" }));
    expect(await run(`#国际服原神确认补签卡 ${changedProfile}`)).toContain("发生变化");
    expect(api.writes).toEqual([]);
  } finally { await f.close(); }
});

test("incomplete tasks and exhausted cards or limits never produce a confirmation", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    const run = (message: string) => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
    api.task.status = "TT_Ready";
    expect(await run("#国际服原神领取补签卡 123")).toContain("不满足执行条件");
    api.info.quality_cnt = 0;
    expect(await run("#国际服原神使用补签卡")).toContain("不满足执行条件");
    api.info.quality_cnt = 2; api.info.resign_cnt_daily = 1; api.info.resign_cnt_monthly = 1;
    expect(await run("#国际服原神使用补签卡")).toContain("不满足执行条件");
    expect(api.writes).toEqual([]);
  } finally { await f.close(); }
});

test("unknown writes and accepted but unreadable receipts never retry and do not claim verified success", async () => {
  for (const mode of ["unknown", "fail-read", "unchanged-state"] as const) {
    const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
    api.unknown = mode === "unknown"; api.failAfterWrite = mode === "fail-read"; api.updateAfterWrite = mode !== "unchanged-state";
    try {
      const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
      const run = (message: string) => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
      const code = confirmation(await run("#国际服原神使用补签卡"));
      const reply = await run(`#国际服原神确认补签卡 ${code}`);
      expect(reply).toContain(mode === "unknown" ? "网络结果不明" : "已收到官方成功回执");
      expect(reply).not.toContain("已通过只读回查核实");
      expect(await run(`#国际服原神确认补签卡 ${code}`)).toContain("确认码无效");
      expect(api.writes).toHaveLength(1);
    } finally { await f.close(); }
  }
});

test("busy reads keep the account lock for every profile until the first operation finishes", async () => {
  const f = await fixture(), api = apiFixture(), signal = new AbortController().signal;
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  api.beforeRead = async () => { entered(); await held; };
  try {
    const module = hoyoLabResignCardCommands(f.directory, signal, { transport: api.transport });
    const run = (message = "#国际服原神补签卡") => module.fallback!(message, context(message, { privateCredentialSignal: signal }));
    const first = run(); await started;
    expect(await run()).toContain("正在进行中");
    expect(await run("#国际服原神补签卡 档案2")).toContain("正在进行中");
    expect(await run()).toContain("正在进行中");
    expect(api.reads).toBe(1);
    release(); expect(await first).toContain("补签卡状态");
  } finally { release(); await f.close(); }
});

test("opaque protocol scopes isolate conversations and suppress replies after revocation", async () => {
  const principal = "a".repeat(64), owner = `qqbot_${principal}`, f = await fixture(owner), api = apiFixture();
  const message = { scope: { adapter: "qqbot", instance: "fixture", account: "bot" }, conversation: { kind: "private" as const, id: "owner" },
    actor: "fixture-user", messageId: "request", parts: [] };
  const makeScope = (conversation = message) => issueScopedBusinessIdentity({ principal, storageOwnerKey: owner, realmKey: "b".repeat(64),
    conversationKey: protocolConversationKey(conversation), authRevision: "revision-one", protocolActor: conversation.actor,
    dataRoot: f.directory, store: f.profiles, current: () => true, signal: new AbortController().signal });
  const scope = makeScope(), otherMessage = { ...message, conversation: { kind: "private" as const, id: "other" } }, other = makeScope(otherMessage);
  try {
    const module = hoyoLabResignCardCommands("/never-use-global", scope.signal, { profileScope: scope, transport: api.transport });
    const run = (input: string, changes: Partial<MessageFallbackContext> = {}) => module.fallback!(input,
      context(input, { user_id: undefined, profileOwner: scope, protocolMessage: message, ...changes }));
    const code = confirmation(await run("#国际服原神领取补签卡 123"));
    expect(await run(`#国际服原神确认补签卡 ${code}`, { profileOwner: other, protocolMessage: otherMessage })).toBeUndefined();
    expect(await run(`#国际服原神确认补签卡 ${code}`, { protocolMessage: { ...message, actor: "other" } })).toContain("本人");
    expect(api.writes).toEqual([]);
    scope.abort();
    expect(await run(`#国际服原神确认补签卡 ${code}`)).toBeUndefined();
    expect(api.writes).toEqual([]);
  } finally { scope.abort(); other.abort(); await f.close(); }
});
