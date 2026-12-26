import { expect, test } from "bun:test";
import { createCheckinAudienceContacts, type CheckinAudienceContactAccount } from "../lib/checkin-audience-contacts.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";
import { OneBotCalls, type OneBotAction } from "../lib/adapters/onebot-calls.ts";
import { openMilkySession } from "../lib/adapters/milky-session.ts";

const request = () => ({ groups: "all" as const, friends: true, signal: new AbortController().signal });
function account(botId: number, friends: number[], groups: readonly [number, number[]][]): CheckinAudienceContactAccount {
  const controller = new AbortController();
  return { adapter: "onebot", botId, session: {}, signal: controller.signal, current: () => !controller.signal.aborted,
    friends: async () => new Set(friends), groups: async () => groups.map(([id]) => ({ id })),
    members: async id => { const found = groups.find(([group]) => group === id); return found ? new Set(found[1]) : undefined; } };
}

test("contact bridge aggregates all expected sessions and reads complete group rosters", async () => {
  const accounts = [account(99, [123], [[601, [99, 456]]]), { ...account(100, [789], [[602, [100, 555]]]), adapter: "milky" }];
  const read = createCheckinAudienceContacts({ accounts: () => accounts, expectedAccounts: () => accounts });
  const result = await read(request());
  expect(result.friends).toEqual(new Set(["123", "789"]));
  expect(result.groups).toEqual(new Map([[601, new Set(["99", "456"])], [602, new Set(["100", "555"])]]));
  expect(result.allGroupsComplete).toBe(true);
});

test("offline configured sessions, unsupported inventories and unknown startup identities remain unknown", async () => {
  const live = account(99, [], []);
  for (const expected of [[live, { adapter: "milky", botId: 100 }], undefined, []]) {
    const result = await createCheckinAudienceContacts({ accounts: () => [live], expectedAccounts: () => expected })(request());
    expect(result.friends).toBeUndefined(); expect(result.allGroupsComplete).toBe(false);
  }
  const incomplete = await createCheckinAudienceContacts({ accounts: () => [live], expectedAccounts: () => [live], inventoryComplete: () => false })(request());
  expect(incomplete.friends).toBeUndefined(); expect(incomplete.allGroupsComplete).toBe(false);
  const none = await createCheckinAudienceContacts({ accounts: () => [], expectedAccounts: () => [] })(request());
  expect(none.friends).toBeUndefined(); expect(none.allGroupsComplete).toBe(false);
});

test("a failed, duplicate or changing membership snapshot cannot become verified empty contacts", async () => {
  const base = account(99, [], [[601, [99, 123]]]);
  let groupsCalls = 0;
  const variants: CheckinAudienceContactAccount[] = [
    { ...base, members: async () => undefined },
    { ...base, groups: async () => [{ id: 601 }, { id: 601 }] },
    { ...base, members: async () => new Set([123]) },
    { ...base, groups: async () => ++groupsCalls === 1 ? [{ id: 601 }] : [] },
  ];
  for (const item of variants) {
    const result = await createCheckinAudienceContacts({ accounts: () => [item], expectedAccounts: () => [item] })(request());
    expect(result.friends).toBeUndefined(); expect(result.allGroupsComplete).toBe(false); expect(result.groups.size).toBe(0);
  }
});

test("connection replacement and inventory changes invalidate contacts read by the retired session", async () => {
  const first = account(99, [], [[601, [99, 123]]]), replacement = account(99, [], [[601, [99, 456]]]);
  let online = first;
  first.members = async () => { online = replacement; return new Set([99, 123]); };
  const result = await createCheckinAudienceContacts({ accounts: () => [online], expectedAccounts: () => [first] })(request());
  expect(result.friends).toBeUndefined(); expect(result.allGroupsComplete).toBe(false); expect(result.groups.size).toBe(0);
});

test("requested group scopes read only chosen rosters and preserve a verified empty friend list", async () => {
  const base = account(99, [], [[601, [99, 123]], [602, [99, 456]]]);
  const reads: number[] = [], members = base.members;
  base.members = async (id, signal) => { reads.push(id); return members(id, signal); };
  const result = await createCheckinAudienceContacts({ accounts: () => [base], expectedAccounts: () => [base] })({ ...request(), groups: [602] });
  expect(reads).toEqual([602]); expect(result.friends).toEqual(new Set());
  expect(result.groups).toEqual(new Map([[602, new Set(["99", "456"])]]));
  expect(result.allGroupsComplete).toBe(false);
});

test("real OneBotGroups read capabilities use fresh count-checked member APIs and remember disconnected bots", async () => {
  const groups = new OneBotGroups(), calls = new OneBotCalls(), frames: OneBotAction[] = [];
  let count = 2;
  const disconnect = groups.connect(99, { calls, send(frame) {
    frames.push(frame);
    const data = frame.action === "get_friend_list" ? [{ user_id: 123 }]
      : frame.action === "get_group_list" ? [{ group_id: 601 }]
      : frame.action === "get_group_info" ? { group_id: 601, member_count: count }
      : frame.action === "get_group_member_list" ? [{ group_id: 601, user_id: 99, role: "member" }, { group_id: 601, user_id: 456, role: "owner" }] : undefined;
    calls.receive({ status: "ok", retcode: 0, data, echo: frame.echo }); return true;
  } });
  try {
    const read = createCheckinAudienceContacts({ accounts: () => groups.audienceAccounts(),
      expectedAccounts: () => groups.audienceExpectedBots().map(botId => ({ adapter: "onebot", botId })) });
    expect(await read(request())).toEqual({ friends: new Set(["123"]), groups: new Map([[601, new Set(["99", "456"])]]), allGroupsComplete: true });
    expect(frames.filter(frame => frame.action === "get_group_info").every(frame => "no_cache" in frame.params && frame.params.no_cache === true)).toBe(true);
    expect(frames.every(frame => ["get_friend_list", "get_group_list", "get_group_info", "get_group_member_list"].includes(frame.action))).toBe(true);
    count = 3;
    const incomplete = await read(request());
    expect(incomplete.friends).toBeUndefined(); expect(incomplete.groups.size).toBe(0); expect(incomplete.allGroupsComplete).toBe(false);
    disconnect(); expect(groups.audienceExpectedBots()).toEqual([99]);
    expect(await read(request())).toEqual({ groups: new Map(), allGroupsComplete: false });
  } finally { disconnect(); calls.close(); }
});

test("real Milky read capabilities reject truncated group rosters and abort with their live connection", async () => {
  const controller = new AbortController(), actions: string[] = [];
  let count = 2;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const action = new URL(req.url).pathname.split("/").at(-1)!; actions.push(action);
    const params = await req.json() as Record<string, unknown>;
    const data = action === "get_login_info" ? { uin: 100 }
      : action === "get_friend_list" ? { friends: [{ user_id: 789 }] }
      : action === "get_group_list" ? { groups: [{ group_id: 602 }] }
      : action === "get_group_info" ? { group: { group_id: params.group_id, member_count: count } }
      : action === "get_group_member_list" ? { members: [{ group_id: 602, user_id: 100 }, { group_id: 602, user_id: 555 }] } : {};
    return Response.json({ status: "ok", retcode: 0, data });
  } });
  try {
    const session = await openMilkySession({ apiBase: new URL("api/", server.url), eventUrl: new URL("event", server.url), connection: "webhook", webhookPath: "/events",
      timeoutMs: 2000, reconnectMs: 100, heartbeatMs: 1000 }, { signal: controller.signal, dispatch: async () => {} });
    expect(session).toBeDefined();
    const read = createCheckinAudienceContacts({ accounts: () => [session!.audienceAccount], expectedAccounts: () => [{ adapter: "milky", botId: 100 }] });
    expect(await read(request())).toEqual({ friends: new Set(["789"]), groups: new Map([[602, new Set(["100", "555"])]]), allGroupsComplete: true });
    count = 3;
    const incomplete = await read(request());
    expect(incomplete.friends).toBeUndefined(); expect(incomplete.groups.size).toBe(0); expect(incomplete.allGroupsComplete).toBe(false);
    controller.abort();
    expect(await read(request())).toEqual({ groups: new Map(), allGroupsComplete: false });
    expect(actions.every(action => ["get_login_info", "get_friend_list", "get_group_list", "get_group_info", "get_group_member_list"].includes(action))).toBe(true);
  } finally { controller.abort(); server.stop(true); }
});

test("bridge timeouts retain slots for uncooperative calls and globally cap in-flight work", async () => {
  const finish = Promise.withResolvers<ReadonlySet<number> | undefined>();
  let started = 0;
  const base = account(99, [], []);
  base.friends = async () => { started++; return finish.promise; };
  const read = createCheckinAudienceContacts({ accounts: () => [base], expectedAccounts: () => [base], requestTimeoutMs: 10, deadlineMs: 40 });
  const results = await Promise.all([read(request()), read(request()), read(request()), read(request()), read(request())]);
  expect(started).toBe(3);
  expect(results.every(result => result.friends === undefined && result.allGroupsComplete === false)).toBe(true);
  await read(request()); expect(started).toBe(3);
  finish.resolve(new Set());
  await new Promise<void>(resolve => setImmediate(resolve));
  base.friends = async () => new Set();
  expect((await read(request())).allGroupsComplete).toBe(true);
});

test("overall deadlines and roster limits refuse partial destructive snapshots", async () => {
  const base = account(99, [], [[601, [99, 123]]]);
  const delayed = new Set<number>();
  base.members = async () => { await Bun.sleep(15); delayed.add(1); return new Set([99, 123]); };
  const timed = await createCheckinAudienceContacts({ accounts: () => [base], expectedAccounts: () => [base], requestTimeoutMs: 100, deadlineMs: 5 })(request());
  expect(timed.friends).toBeUndefined(); expect(timed.groups.size).toBe(0); expect(timed.allGroupsComplete).toBe(false);
  const many = Array.from({ length: 21 }, (_, index) => account(index + 1, [], []));
  expect(await createCheckinAudienceContacts({ accounts: () => many, expectedAccounts: () => many })(request())).toEqual({ groups: new Map(), allGroupsComplete: false });
  const oversized = account(99, [], Array.from({ length: 201 }, (_, index) => [index + 1, [99]]));
  const limited = await createCheckinAudienceContacts({ accounts: () => [oversized], expectedAccounts: () => [oversized] })(request());
  expect(limited.friends).toBeUndefined(); expect(limited.allGroupsComplete).toBe(false);
});
