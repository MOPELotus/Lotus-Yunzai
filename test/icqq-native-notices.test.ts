import { expect, test } from "bun:test";
import { createIcqqNativeBridge } from "../lib/adapters/icqq-native-bridge.ts";
import { createOneBotLocalSession } from "../lib/adapters/onebot.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";
import type { NativeFriendRelationshipNotice } from "../lib/friend-message-notice.ts";
import type { BotEvent } from "../lib/messages.ts";
const signal = () => new AbortController().signal;
function fixture(history?: (seq: number, count?: number) => Promise<unknown[]>) {
  const target = { sendMsg: async () => ({ message_id: "sent" }), ...(history && { getChatHistory: history }) };
  const native = { uin: 50001, getFriendList: () => new Map([[50002, { user_id: 50002, nickname: "owner" }]]),
    getGroupList: () => new Map([[50003, { group_id: 50003, group_name: "group" }]]), getGroupInfo: async () => ({ group_id: 50003, group_name: "group" }),
    getGroupMemberInfo: async () => ({}), pickFriend: () => target, pickGroup: () => target };
  return { native, bridge: createIcqqNativeBridge(50001, native, () => true) };
}
const message = (fields: Record<string, unknown> = {}) => ({ self_id: 50001, post_type: "message", message_type: "group", sub_type: "normal", group_id: 50003,
  user_id: 50002, seq: 20, rand: 30, time: 40, message_id: "opaque-group-record", message: [{ type: "text", text: "old" }], ...fields });

test("SDK profile like, friend decrease, disband and poke map into existing host notices with bounded fields", () => {
  const { bridge } = fixture();
  expect(bridge.incoming({ post_type: "notice", notice_type: "friend", sub_type: "like", user_id: 50002, operator_id: 50002, nickname: "owner", times: 10 })).toMatchObject({ notice_type: "notify", sub_type: "profile_like", operator_nick: "owner", times: 10 });
  expect(bridge.incoming({ post_type: "notice", notice_type: "friend", sub_type: "decrease", user_id: 50004, nickname: "former" })).toMatchObject({ notice_type: "friend_decrease", nickname: "former" });
  expect(bridge.incoming({ post_type: "notice", notice_type: "group", sub_type: "decrease", group_id: 50003, user_id: 50004, operator_id: 50004, dismiss: true })).toMatchObject({ notice_type: "group_decrease", sub_type: "disband", dismiss: true });
  expect(bridge.incoming({ post_type: "notice", notice_type: "friend", sub_type: "poke", user_id: 50002, operator_id: 50002, target_id: 50001, action: "戳了戳", suffix: "肩膀" })).toMatchObject({ action: "戳了戳", suffix: "肩膀" });
  expect(bridge.incoming({ post_type: "notice", notice_type: "friend", sub_type: "like", self_id: 99999, user_id: 50002, operator_id: 50002, nickname: "owner", times: 10 })).toBeUndefined();
  expect(bridge.incoming({ post_type: "notice", notice_type: "friend", sub_type: "like", user_id: 50002, operator_id: 50004, nickname: "wrong", times: 10 })).toBeUndefined();
});

test("reaction selects observed same-group receipt and bounded history proves an uncached sequence", async () => {
  let reads = 0;
  const { bridge } = fixture(async (seq, count) => { reads++; expect(seq).toBe(21); expect(count).toBe(1); return [message({ seq: 21, message_id: "uncached" })]; });
  const known = bridge.incoming(message())!;
  const reaction = { post_type: "notice", notice_type: "group", sub_type: "reaction", group_id: 50003, user_id: 50004, id: "76", type: 1, set: true, seq: 20 };
  expect(bridge.incoming(reaction)).toMatchObject({ notice_type: "group_msg_emoji_like", message_id: known.message_id, is_add: true, likes: [{ emoji_id: "76", count: 1 }] });
  const fresh = await bridge.normalizeIncoming({ ...reaction, seq: 21, set: false }, signal());
  expect(fresh).toMatchObject({ notice_type: "group_msg_emoji_like", is_add: false, message_seq: 21, likes: [{ emoji_id: "76", count: 0 }] });
  expect(fresh?.message_id).not.toBe(known.message_id); expect(reads).toBe(1);
  expect(bridge.incoming({ ...reaction, group_id: 50005 })).toBeUndefined();
});

test("reaction history rejects another group and aborted lookup; no unknown receipt is invented", async () => {
  const { bridge } = fixture(async () => [message({ group_id: 50005 })]);
  const reaction = { post_type: "notice", notice_type: "group", sub_type: "reaction", group_id: 50003, user_id: 50004, id: "76", type: 1, set: true, seq: 20 };
  expect(await bridge.normalizeIncoming(reaction, signal())).toBeUndefined();
  const cancelled = new AbortController(); cancelled.abort();
  expect(await bridge.normalizeIncoming(reaction, cancelled.signal)).toBeUndefined();
});

test("actual local session delivers SDK profile-like/reaction/poke and friend-removal callback to existing business paths", async () => {
  const { bridge } = fixture(); const lifecycle = new AbortController(); const events: BotEvent[] = [], relationships: NativeFriendRelationshipNotice[] = [], dissolved: string[] = [];
  const session = createOneBotLocalSession(50001, async event => { events.push(event); }, { signal: lifecycle.signal, groups: new OneBotGroups(), isMaster: () => true,
    masterIds: () => [50002], groupWorkflowSignal: () => lifecycle.signal, prewarmGroupMembers: false, execute: bridge.execute,
    onFriendRelationship: notice => { relationships.push(notice); }, onGroupOwnerGroupNotice: notice => { dissolved.push(notice.kind); } });
  try {
    const record = bridge.incoming(message())!; await session.receive(record); events.length = 0;
    for (const raw of [
      { post_type: "notice", notice_type: "friend", sub_type: "like", user_id: 50002, operator_id: 50002, nickname: "owner", times: 5 },
      { post_type: "notice", notice_type: "group", sub_type: "reaction", group_id: 50003, user_id: 50004, id: "76", type: 1, set: true, seq: 20 },
      { post_type: "notice", notice_type: "friend", sub_type: "poke", user_id: 50002, operator_id: 50002, target_id: 50001, action: "戳了戳", suffix: "肩膀" },
      { post_type: "notice", notice_type: "friend", sub_type: "decrease", user_id: 50004, nickname: "former" },
      { post_type: "notice", notice_type: "group", sub_type: "decrease", group_id: 50003, user_id: 50004, operator_id: 50004, dismiss: true },
    ]) await session.receive(await bridge.normalizeIncoming(raw, lifecycle.signal));
    expect(events.some(event => event.post_type === "notice" && event.sub_type === "profile_like")).toBe(true);
    expect(events.some(event => event.post_type === "notice" && event.notice_type === "group_msg_emoji_like")).toBe(true);
    expect(events.some(event => event.post_type === "notice" && event.sub_type === "poke" && "action" in event && event.action === "戳了戳")).toBe(true);
    expect(relationships).toHaveLength(1); expect(relationships[0]!.kind).toBe("decrease"); expect(await relationships[0]!.readNickname(lifecycle.signal)).toBe("former");
    expect(dissolved).toEqual(["dissolved"]);
  } finally { lifecycle.abort(); session.close(); }
});
