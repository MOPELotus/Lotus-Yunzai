import { expect, test } from "bun:test";
import { createIcqqNativeRequests } from "../lib/adapters/icqq-native-requests.ts";
import { OneBotCalls, type Send } from "../lib/adapters/onebot-calls.ts";
const signal = () => new AbortController().signal;
const request = (fields: Record<string, unknown> = {}) => ({ self_id: 123, post_type: "request", request_type: "group", sub_type: "add",
  user_id: 789, group_id: 456, flag: "opaque-full-64bit-18446744073709551615", seq: Number.MAX_SAFE_INTEGER + 5,
  nickname: "user", group_name: "group", comment: "hi", ...fields });
function wire(calls: OneBotCalls, execute: ReturnType<typeof createIcqqNativeRequests>["execute"]): Send {
  return frame => { const command = frame; void execute(command.action, command.params as Record<string, unknown>, signal()).then(result => {
    calls.receive({ ...(result ?? { status: "failed", retcode: 1404 }), echo: command.echo, retcode: result?.status === "ok" ? 0 : 1404 });
  }); return true; };
}
test("snapshot and realtime share stable local flags while exact SDK flag is retained for one-shot approval", async () => {
  let next = 10; const writes: unknown[][] = [];
  const source = request();
  const helper = createIcqqNativeRequests(123, { uin: 123, getSystemMsg: async () => [source],
    setGroupAddRequest: async (...args) => { writes.push(args); return true; } }, () => true, () => ++next);
  const snapshot = await helper.execute("get_group_system_msg", { count: 100 }, signal());
  expect(snapshot?.status).toBe("ok");
  expect(JSON.stringify(snapshot)).not.toContain(source.flag);
  const observed = helper.observe(source)!;
  expect(observed.flag).toBe("11"); expect(helper.observe(source)).toBeUndefined();
  expect(await helper.execute("set_group_add_request", { flag: "11", sub_type: "invite", approve: true }, signal())).toEqual({ status: "failed", retcode: 1404 });
  expect(await helper.execute("set_group_add_request", { flag: "11", sub_type: "add", approve: false, reason: "no" }, signal())).toEqual({ status: "ok", data: null });
  expect(writes).toEqual([[source.flag, false, "no", false]]);
  expect((await helper.execute("set_group_add_request", { flag: "11", sub_type: "add", approve: true }, signal()))?.status).toBe("failed");
  expect(writes).toHaveLength(1);
});

test("unknown approval, expiration, conflict, cancellation and account replacement never replay or leak flags", async () => {
  let clock = 1, next = 20, writes = 0;
  const native = { uin: 123, setGroupAddRequest: async () => { writes++; throw new Error("private"); } };
  const helper = createIcqqNativeRequests(123, native, () => true, () => ++next, { clock: () => clock });
  const first = helper.observe(request())!;
  expect((await helper.execute("set_group_add_request", { flag: first.flag, sub_type: "add", approve: true }, signal()))?.status).toBe("unknown");
  expect((await helper.execute("set_group_add_request", { flag: first.flag, sub_type: "add", approve: true }, signal()))?.status).toBe("failed");
  const second = helper.observe(request({ flag: "another-opaque" }))!;
  clock += 31 * 60_000;
  expect((await helper.execute("set_group_add_request", { flag: second.flag, sub_type: "add", approve: true }, signal()))?.status).toBe("failed");
  const third = helper.observe(request({ flag: "conflict" }))!;
  expect(helper.observe(request({ flag: "conflict", group_id: 999 }))).toBeUndefined();
  expect((await helper.execute("set_group_add_request", { flag: third.flag, sub_type: "add", approve: true }, signal()))?.status).toBe("failed");
  expect(helper.observe(request({ self_id: 999, flag: "cross-account" }))).toBeUndefined();
  const cancel = new AbortController(); cancel.abort();
  expect((await helper.execute("get_group_system_msg", {}, cancel.signal))?.status).toBe("failed");
  native.uin = 999;
  expect(helper.observe(request({ flag: "replaced" }))).toBeUndefined();
  expect(writes).toBe(1);
});

test("trusted local snapshot supports host lists and caches owner approvals without impersonating NapCat", async () => {
  let next = 30; const writes: unknown[][] = [];
  const sources = [request(), request({ flag: "invite-opaque", sub_type: "invite", user_id: 790 }),
    request({ flag: "friend-opaque", request_type: "friend", group_id: undefined, user_id: 791 })];
  const helper = createIcqqNativeRequests(123, { uin: 123, getSystemMsg: async () => sources,
    setFriendAddRequest: async (...args) => { writes.push(args); return true; }, setGroupAddRequest: async (...args) => { writes.push(args); return true; } }, () => true, () => ++next);
  const calls = new OneBotCalls({ groupRequests: true }); const send = wire(calls, helper.execute);
  try {
    expect(await calls.isNapCat(send, signal())).toBe(false);
    const joins = await calls.listPendingGroupJoin(send, 456, signal());
    expect(joins).toEqual({ entries: [{ userId: 789, nickname: "user", comment: "风险状态未知 · hi" }], complete: false });
    expect(await calls.verifyPendingGroupJoin(send, { adapter: "onebot", botId: 123, groupId: 456, userId: 789, flag: "31" } as never, signal())).toBe("unavailable");
    expect((await calls.listPendingGroupInvitations(send, 123, signal()))?.entries).toEqual([{ groupId: 456, groupName: "group", inviterId: 790, nickname: "user" }]);
    expect(calls.listObservedFriendRequests().entries).toEqual([{ userId: 791, nickname: "user", comment: "hi" }]);
    expect(await calls.reviewFriendRequest(send, "33", true, "remark", signal())).toBe(true);
    expect(await calls.reviewGroupRequest(send, "32", "invite", true, "", signal())).toBe(true);
    await calls.refreshLocalRequests(send, signal());
    expect(calls.listObservedFriendRequests().entries).toEqual([]);
    expect(writes).toEqual([["friend-opaque", true, "remark", false], ["invite-opaque", true, "", false]]);
  } finally { calls.close(); }
});

test("network OneBot does not acquire trusted local capabilities from response fields", async () => {
  const calls = new OneBotCalls(); const actions: string[] = [];
  const send: Send = frame => { const q = frame; actions.push(q.action); calls.receive({ status: "ok", retcode: 0, echo: q.echo,
    data: q.action === "get_version_info" ? { app_name: "ICQQ", groupRequests: true, groupAnnouncements: true } : [] }); return true; };
  try { expect(await calls.listPendingGroupJoin(send, 456, signal())).toBeUndefined(); expect(await calls.listGroupAnnouncements(send, 456, signal())).toBeUndefined(); expect(actions).toEqual(["get_version_info", "get_version_info"]); }
  finally { calls.close(); }
});

test("actual local QQ session exposes native owner snapshots only within live owner scope", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const { createOneBotLocalSession } = await import("../lib/adapters/onebot.ts");
  const { OneBotGroups } = await import("../lib/adapters/onebot-groups.ts");
  let owner = true, reads = 0;
  const controller = new AbortController();
  const target = { sendMsg: async () => ({ message_id: "sent" }) };
  const native = { uin: 50001, getFriendList: () => new Map([[50002, { user_id: 50002 }]]), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}), pickGroup: () => target, pickFriend: () => target,
    getSystemMsg: async () => { reads++; return [request({ self_id: 50001, user_id: 50002, request_type: "friend", group_id: undefined, flag: "friend" }), request({ self_id: 50001, user_id: 50002, group_id: 50003, sub_type: "invite", flag: "invite" })]; } };
  const bridge = createIcqqNativeBridge(50001, native, () => true);
  let query: (() => Promise<unknown>) | undefined;
  let state: unknown; let friends: unknown; let invitations: unknown;
  const session = createOneBotLocalSession(50001, async event => {
    if (event.post_type !== "message") return;
    state = { master: event.isMaster, bound: event.boundAccount, subtype: event.sub_type };
    query = event.listPendingFriendRequests;
    friends = await event.listPendingFriendRequests?.();
    invitations = await event.listPendingGroupInvitations?.();
  }, { signal: controller.signal, groups: new OneBotGroups(), isMaster: () => owner, masterIds: () => [50002],
    execute: bridge.execute, groupWorkflowSignal: () => controller.signal, localCapabilities: { groupRequests: true } });
  try {
    await session.receive(bridge.incoming({ self_id: 50001, user_id: 50002, message_type: "private", sub_type: "friend", message_id: "question",
      message: [{ type: "text", text: "#pending" }] }));
    expect(state).toEqual({ master: true, bound: true, subtype: "friend" });
    expect(query).toBeDefined();
    expect(friends).toEqual({ entries: [{ userId: 50002, nickname: "user", comment: "hi" }], complete: false });
    expect(invitations).toEqual({ entries: [{ groupId: 50003, groupName: "group", inviterId: 50002, nickname: "user" }], complete: false });
    const before = reads;
    owner = false; expect(await query!()).toBeUndefined(); expect(reads).toBe(before);
    owner = true; controller.abort(); expect(await query!()).toBeUndefined(); expect(reads).toBe(before);
  } finally { controller.abort(); session.close(); }
});
