import { expect, test } from "bun:test";
import { createIcqqNativeActions, type IcqqNativeActionClient } from "../lib/adapters/icqq-native-actions.ts";
const signal = () => new AbortController().signal;

test("ICQQ native actions translate existing host operations and SDK positional arguments without login", async () => {
  const calls: unknown[][] = [];
  const call = (name: string) => async (...args: unknown[]) => { calls.push([name, ...args]); return true; };
  const native: IcqqNativeActionClient = { uin: 123, setGroupName: call("name"), setGroupLeave: call("leave"),
    setGroupSpecialTitle: call("title"), deleteFriend: call("delete"), sendLike: call("like"), setNickname: call("nickname"),
    setGender: call("gender"), setSignature: call("signature"), setOnlineStatus: call("status") };
  const execute = createIcqqNativeActions(123, native, () => true);
  expect(await execute("set_group_name", { group_id: "456", group_name: "群" }, signal())).toEqual({ status: "ok", data: null });
  await execute("set_group_leave", { group_id: 456, is_dismiss: false }, signal());
  await execute("set_group_special_title", { group_id: 456, user_id: 789, special_title: "" }, signal());
  expect(await execute("delete_friend", { user_id: 789 }, signal())).toEqual({ status: "ok", data: { result: 0 } });
  await execute("send_like", { user_id: 789, times: 10 }, signal());
  await execute("set_qq_profile", { nickname: "新名字" }, signal());
  await execute("set_qq_profile", { nickname: "保留名", sex: "2" }, signal());
  await execute("set_self_longnick", { longNick: "签名" }, signal());
  await execute("set_online_status", { status: 31, ext_status: 0, battery_status: 0 }, signal());
  expect(calls).toEqual([["name", 456, "群"], ["leave", 456], ["title", 456, 789, "", -1], ["delete", 789, false],
    ["like", 789, 10], ["nickname", "新名字"], ["gender", 2], ["signature", "签名"], ["status", 31, 0, 0]]);
});

test("invalid scopes, paths, hidden extra profile writes and destructive group dismissal are rejected before SDK writes", async () => {
  let writes = 0;
  const write = async () => { writes++; return true; };
  const native: IcqqNativeActionClient = { uin: 123, setGroupLeave: write, setNickname: write, setGender: write,
    sendLike: write, setAvatar: async () => { writes++; } };
  const execute = createIcqqNativeActions(123, native, () => true);
  for (const [action, params] of [
    ["set_group_leave", { group_id: 456, is_dismiss: true }], ["set_qq_profile", { nickname: "new", birthday: "20000101" }],
    ["send_like", { user_id: 789, times: 21 }], ["set_qq_avatar", { file: "/etc/passwd" }],
    ["set_qq_avatar", { file: "https://example.com/avatar.png" }], ["set_qq_avatar", { file: "base64://cGxhaW4=" }],
  ] as const) expect((await execute(action, params, signal()))?.status).toBe("failed");
  const aborted = new AbortController(); aborted.abort();
  expect((await execute("set_qq_profile", { nickname: "x" }, aborted.signal))?.status).toBe("failed");
  expect((await createIcqqNativeActions(999, native, () => true)("delete_friend", { user_id: 789 }, signal()))?.status).toBe("failed");
  expect(await execute("unknown_action", {}, signal())).toBeUndefined();
  expect(writes).toBe(0);
});

test("PNG/JPEG avatar bytes reach SDK and required host account result shape is supplied", async () => {
  const inputs: unknown[] = [];
  const native: IcqqNativeActionClient = { uin: 123, setAvatar: async bytes => { inputs.push(bytes); }, setGroupPortrait: async (group, bytes) => { inputs.push(group, bytes); } };
  const execute = createIcqqNativeActions(123, native, () => true);
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const file = "base64://" + bytes.toString("base64");
  expect(await execute("set_qq_avatar", { file }, signal())).toEqual({ status: "ok", data: null });
  expect(await execute("set_group_portrait", { group_id: "456", file }, signal())).toEqual({ status: "ok", data: { result: 0 } });
  expect(inputs).toEqual([bytes, 456, bytes]);
});

test("essence uses observed group sequence and boolean API rather than deprecated always-success wrapper", async () => {
  const calls: unknown[][] = [];
  const execute = createIcqqNativeActions(123, { uin: 123, pickGroup(group) { return { essence: {
    add: async (...args: unknown[]) => { calls.push([group, "add", ...args]); return false; },
    remove: async (...args: unknown[]) => { calls.push([group, "remove", ...args]); return true; },
  }, announcement: { delete: async (fid: unknown) => { calls.push([group, "delete", fid]); return true; } } }; } }, () => true,
    { resolveEssenceMessage: id => id === 10 ? { group: 456, seq: 20, rand: 30 } : undefined });
  expect((await execute("set_essence_msg", { message_id: 99 }, signal()))?.status).toBe("failed");
  expect((await execute("set_essence_msg", { message_id: 10 }, signal()))?.status).toBe("failed");
  expect((await execute("delete_essence_msg", { message_id: 10 }, signal()))?.status).toBe("ok");
  expect((await execute("_del_group_notice", { group_id: "456", notice_id: "fid" }, signal()))?.status).toBe("ok");
  expect(calls).toEqual([[456, "add", 20, 30], [456, "remove", 20, 30], [456, "delete", "fid"]]);
});

test("SDK rejection, malformed receipt and cancellation remain unknown and are never replayed", async () => {
  let writes = 0;
  const execute = createIcqqNativeActions(123, { uin: 123, setNickname: async () => { writes++; throw new Error("private-details"); } }, () => true);
  expect(await execute("set_qq_profile", { nickname: "new" }, signal())).toEqual({ status: "unknown", retcode: 1500 });
  expect(writes).toBe(1);
  expect((await createIcqqNativeActions(123, { uin: 123, setNickname: async () => undefined as never }, () => true)("set_qq_profile", { nickname: "x" }, signal()))?.status).toBe("unknown");
  const cancel = new AbortController();
  const pending = createIcqqNativeActions(123, { uin: 123, setNickname: async () => { writes++; cancel.abort(); return true; } }, () => true)("set_qq_profile", { nickname: "x" }, cancel.signal);
  expect((await pending)?.status).toBe("unknown");
  expect(writes).toBe(2);
});

test("current stranger info supports own profile flow and rejects cross-user/malformed results", async () => {
  const execute = createIcqqNativeActions(123, { uin: 123, getStrangerInfo: async user => ({ user_id: user, nickname: "me", cookie: "private", age: 20, sex: "female" }) }, () => true);
  expect(await execute("get_stranger_info", { user_id: "123", no_cache: true }, signal())).toEqual({ status: "ok", data: { user_id: 123, nickname: "me", age: 20, sex: "female" } });
  expect((await createIcqqNativeActions(123, { uin: 123, getStrangerInfo: async () => ({ user_id: 999, nickname: "other" }) }, () => true)("get_stranger_info", { user_id: 123 }, signal()))?.status).toBe("unknown");
});

test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("installed SDK 1.13.8 actually delegates action wrappers to expected methods without login", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const source = new URL("../adapters/icqq/node_modules/@icqqjs/icqq/lib/index.js", import.meta.url).href;
  const sdk = await import(source);
  const directory = await mkdtemp(join(tmpdir(), "icqq-action-offline-"));
  const calls: unknown[][] = [];
  const stub = (key: string) => async (...args: unknown[]) => { calls.push([key, ...args]); return true; };
  const client = sdk.createClient({ data_dir: directory, log_level: "off", platform: 2 });
  try {
    expect(client.isOnline()).toBe(false);
    const facade = Object.create(client);
    Object.defineProperty(facade, "uin", { value: 123, configurable: true });
    Object.defineProperty(facade, "_setProfile", { value: stub("profile") });
    Object.defineProperty(facade, "pickGroup", { value: (group: number) => ({ setName: stub("name:" + group), quit: stub("leave:" + group) }) });
    Object.defineProperty(facade, "pickFriend", { value: (user: number) => ({ delete: stub("delete:" + user), thumbUp: stub("like:" + user) }) });
    const execute = createIcqqNativeActions(123, facade, () => true);
    for (const [action, params] of [["set_group_name", { group_id: 456, group_name: "group" }], ["set_group_leave", { group_id: 456 }],
      ["delete_friend", { user_id: 789 }], ["send_like", { user_id: 789, times: 10 }], ["set_qq_profile", { nickname: "me" }],
      ["set_qq_profile", { nickname: "me", sex: "2" }]] as const) expect((await execute(action, params, signal()))?.status).toBe("ok");
    expect(calls).toEqual([["name:456", "group"], ["leave:456"], ["delete:789", false], ["like:789", 10],
      ["profile", 0x14e22, Buffer.from("me")], ["profile", 0x14e29, Buffer.from([2])]]);
  } finally { client.terminate(); await rm(directory, { recursive: true, force: true }); }
});

test("real native bridge resolves only observed same-account group message receipts for essence", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const calls: unknown[][] = [];
  const target = { sendMsg: async () => ({ message_id: "sent" }), essence: { add: async (seq: number, rand: number) => { calls.push([seq, rand]); return true; } } };
  const bridge = createIcqqNativeBridge(123, { uin: 123, getFriendList: () => new Map(), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}), pickFriend: () => target,
    pickGroup: group => { expect(group).toBe(456); return target; } }, () => true);
  const input = { self_id: 123, group_id: 456, user_id: 789, message_type: "group", message_id: "opaque-group-id",
    seq: 20, rand: 30, message: [{ type: "text", text: "hello" }] };
  const frame = bridge.incoming(input)!;
  expect(await bridge.execute("set_essence_msg", { message_id: frame.message_id }, signal())).toEqual({ status: "ok", data: null });
  const privateFrame = bridge.incoming({ ...input, message_type: "private", message_id: "opaque-private-id" })!;
  expect((await bridge.execute("set_essence_msg", { message_id: privateFrame.message_id }, signal())).status).toBe("failed");
  const missing = bridge.incoming({ ...input, message_id: "no-sequence", seq: undefined })!;
  expect((await bridge.execute("set_essence_msg", { message_id: missing.message_id }, signal())).status).toBe("failed");
  expect(bridge.incoming({ ...input, self_id: 999 })).toBeUndefined();
  expect((await bridge.execute("set_essence_msg", { message_id: 99999999 }, signal())).status).toBe("failed");
  expect(calls).toEqual([[20, 30]]);
});

test("fresh mute roster preserves exact seconds and fails closed on cross-group or malformed member records", async () => {
  const until = Math.floor(Date.now() / 1000) + 123;
  const execute = createIcqqNativeActions(123, { uin: 123, getGroupMemberList: async (group, fresh) => {
    expect(group).toBe(456); expect(fresh).toBe(true);
    return new Map([[789, { user_id: 789, group_id: 456, shutup_time: until, role: "member", nickname: "name", card: "card" }],
      [790, { user_id: 790, group_id: 456, shutup_time: 0 }]]);
  } }, () => true);
  expect(await execute("get_group_shut_list", { group_id: 456 }, signal())).toEqual({ status: "ok", data: [{ group_id: 456, uin: 789, shutUpTime: until, role: 2, nick: "name", cardName: "card" }] });
  expect((await createIcqqNativeActions(123, { uin: 123, getGroupMemberList: async () => new Map([[789, { user_id: 789, group_id: 999, shutup_time: until }]]) }, () => true)("get_group_shut_list", { group_id: 456 }, signal()))?.status).toBe("unknown");
});

test("private history uses only scoped known provider receipt and validates actual from/to participants", async () => {
  let reads = 0;
  const source = { message_type: "private", message_id: "opaque-own-id", from_id: 123, to_id: 789, user_id: 123,
    sender: { user_id: 123 }, message: [{ type: "text", text: "old" }] };
  const options = { resolvePrivateHistoryMessage: (id: number, peer: number) => id === 10 && peer === 789 ? "opaque-own-id" : undefined,
    normalizeHistoryMessage: (raw: unknown) => ({ ...(raw as Record<string, unknown>), self_id: 123, message_id: 10 }) };
  const execute = createIcqqNativeActions(123, { uin: 123, getChatHistory: async (id, count) => { reads++; expect(id).toBe("opaque-own-id"); expect(count).toBe(10); return [source]; } }, () => true, options);
  const result = await execute("get_friend_msg_history", { user_id: 789, message_seq: 10, count: 10 }, signal());
  expect(result).toEqual({ status: "ok", data: { messages: [{ ...source, self_id: 123, message_id: 10 }] } });
  expect((await execute("get_friend_msg_history", { user_id: 999, message_seq: 10, count: 10 }, signal()))?.status).toBe("failed");
  expect(reads).toBe(1);
  expect((await createIcqqNativeActions(123, { uin: 123, getChatHistory: async () => [{ ...source, to_id: 999 }] }, () => true, options)("get_friend_msg_history", { user_id: 789, message_seq: 10, count: 10 }, signal()))?.status).toBe("unknown");
});

test("bridge binds sent private receipt history to its original peer and normalizes outgoing quote metadata", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const reads: unknown[][] = [];
  const native = { uin: 123, getFriendList: () => new Map(), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}),
    pickFriend: () => ({ sendMsg: async () => ({ message_id: "sdk-sent-private" }) }),
    pickGroup: () => ({ sendMsg: async () => ({ message_id: "sdk-sent-group" }) }),
    getChatHistory: async (...args: unknown[]) => { reads.push(args); return [{ message_type: "private", sub_type: "friend",
      message_id: "sdk-sent-private", from_id: 123, to_id: 456, user_id: 456, self_id: 123,
      time: 1000, seq: 20, rand: 30, message: [{ type: "text", text: "sent" }] }]; },
  };
  const bridge = createIcqqNativeBridge(123, native, () => true);
  const sent = await bridge.execute("send_msg", { message_type: "private", user_id: 456, message: "sent" }, signal());
  expect(sent.status).toBe("ok");
  const local = (sent as { data: { message_id: number } }).data.message_id;
  expect((await bridge.execute("get_friend_msg_history", { user_id: 789, message_seq: local, count: 1 }, signal())).status).toBe("failed");
  expect(reads).toHaveLength(0);
  const quote = await bridge.execute("get_msg", { message_id: local }, signal());
  expect(quote.status).toBe("ok");
  expect((quote as { data: unknown }).data).toMatchObject({ self_id: 123, user_id: 123, target_id: 456,
    sender: { user_id: 123 }, message_type: "private", message_id: local });
  expect(reads).toEqual([["sdk-sent-private", 1]]);
});

test("local capabilities enable owner account flow without pretending to be NapCat and preserve native status codes", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const { createOneBotLocalSession } = await import("../lib/adapters/onebot.ts");
  const { OneBotGroups } = await import("../lib/adapters/onebot-groups.ts");
  const { ownerAccountSession } = await import("../lib/adapters/owner-account.ts");
  const statuses: number[] = []; const outcomes: unknown[] = [];
  const native = { uin: 123, nickname: "fixture", getFriendList: () => new Map([[456, { user_id: 456 }]]), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}),
    pickFriend: () => ({ sendMsg: async () => ({ message_id: "fixture" }) }), pickGroup: () => ({ sendMsg: async () => ({ message_id: "fixture" }) }),
    setOnlineStatus: async (status: number) => { statuses.push(status); return true; } };
  const bridge = createIcqqNativeBridge(123, native, () => true);
  const c = new AbortController();
  const session = createOneBotLocalSession(123, async event => {
    if (event.post_type !== "message") return;
    outcomes.push(await event[ownerAccountSession]?.perform({ kind: "status", status: 10 }, c.signal, () => true));
  }, { signal: c.signal, groups: new OneBotGroups(), isMaster: (_bot, user) => user === 456, masterIds: () => [456],
    localCapabilities: { ownerAccount: ["status"] }, execute: bridge.execute });
  try {
    for (const user of [456, 789]) await session.receive(bridge.incoming({ self_id: 123, message_type: "private", sub_type: "friend", user_id: user,
      message_id: "fixture-in-" + user, message: [{ type: "text", text: "#status" }], sender: { user_id: user } }));
    expect(outcomes).toEqual(["confirmed", "unavailable"]);
    expect(statuses).toEqual([11]);
  } finally { c.abort(); }
});
