import { expect, test } from "bun:test";
import { createOneBotLegacyPick } from "../lib/adapters/onebot-legacy-pick.ts";

type Options = Parameters<typeof createOneBotLegacyPick>[0];
type Request = Parameters<Options["request"]>[0];
type Response = Awaited<ReturnType<Options["request"]>>;
type Call = { readonly request: Request; readonly signal: AbortSignal };

function fixture(response: (request: Request, signal: AbortSignal) => Promise<Response> = async () => ({ status: "ok", retcode: 0 })) {
  const controller = new AbortController(), calls: Call[] = [];
  let online = true, nickname: string | undefined = "fixture bot";
  const bot = createOneBotLegacyPick({ botId: 99, signal: controller.signal, current: () => online, nickname: () => nickname,
    async request(request, signal) { calls.push({ request, signal }); return response(request, signal); } });
  return { bot, controller, calls, offline() { online = false; }, setNickname(value: string | undefined) { nickname = value; } };
}

const rejected = (run: () => unknown) => expect(Promise.resolve().then(run)).rejects.toThrow();

test("OneBot legacy picks expose current account identity and normalize live QQ targets", () => {
  const f = fixture();
  expect(f.bot.uin).toBe(99);
  expect(f.bot.self_id).toBe(99);
  expect(f.bot.nickname).toBe("fixture bot");
  f.setNickname("renamed fixture");
  expect(f.bot.nickname).toBe("renamed fixture");
  const group = f.bot.pickGroup("100"), member = f.bot.pickMember("100", "43");
  expect(group.group_id).toBe(100);
  expect(member.user_id).toBe(43);
  expect(group.pickMember(44).user_id).toBe(44);
  expect(f.calls).toHaveLength(0);
});

test("private, group-member and group poke methods each issue one scoped send_poke request", async () => {
  const f = fixture();
  await f.bot.pickFriend("43").poke();
  await f.bot.pickMember(100, 44).poke();
  await f.bot.pickGroup(101).pokeMember("45");
  await f.bot.pickGroup(102).pickMember(46).poke();
  expect(f.calls.map(call => call.request)).toEqual([
    { action: "send_poke", params: { user_id: 43 } },
    { action: "send_poke", params: { group_id: 100, user_id: 44 } },
    { action: "send_poke", params: { group_id: 101, user_id: 45 } },
    { action: "send_poke", params: { group_id: 102, user_id: 46 } },
  ]);
  expect(f.calls.every(call => call.signal instanceof AbortSignal && !call.signal.aborted)).toBe(true);
});

test("reaction writes preserve zero and negative message IDs and map set versus delete without retries", async () => {
  const f = fixture();
  const group = f.bot.pickGroup(100);
  await group.setReaction(0, "76");
  await group.delReaction(-12, "76");
  expect(f.calls.map(call => call.request)).toEqual([
    { action: "set_msg_emoji_like", params: { message_id: 0, emoji_id: "76", set: true } },
    { action: "set_msg_emoji_like", params: { message_id: -12, emoji_id: "76", set: false } },
  ]);
});

test("successful poke and reaction calls preserve the confirmed OneBot response envelope", async () => {
  const receipt: Response = { status: "ok", retcode: 0, data: { accepted: true }, echo: "fixture echo", gateway: "fixture" };
  const f = fixture(async () => receipt), group = f.bot.pickGroup(100);
  expect(await f.bot.pickFriend(43).poke()).toEqual(receipt);
  expect(await group.setReaction("0", 76)).toEqual(receipt);
  expect(await group.delReaction("-12", "76")).toEqual(receipt);
  expect(f.calls.map(call => call.request.params)).toEqual([
    { user_id: 43 }, { message_id: 0, emoji_id: "76", set: true }, { message_id: -12, emoji_id: "76", set: false },
  ]);
});

test("invalid QQ and message IDs fail locally before any adapter request", async () => {
  const f = fixture();
  for (const id of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "0", "-1", "1e3", "all", ""]) {
    await rejected(() => f.bot.pickFriend(id));
    await rejected(() => f.bot.pickGroup(id));
    await rejected(() => f.bot.pickMember(100, id));
    await rejected(() => f.bot.pickMember(id, 43));
  }
  const group = f.bot.pickGroup(100);
  for (const id of [1.5, Number.NaN, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    await rejected(() => group.setReaction(id, "76"));
    await rejected(() => group.delReaction(id, "76"));
    await rejected(() => group.getReactionUsers(id, "76"));
  }
  expect(f.calls).toHaveLength(0);
});

test("invalid emoji IDs and bot identities are rejected before a transport call", async () => {
  const f = fixture(), group = f.bot.pickGroup(100);
  for (const id of [-1, 1.5, Number.NaN, "", "all", "1e3", " 76", "7".repeat(21)]) {
    await rejected(() => group.setReaction(0, id));
    await rejected(() => group.delReaction(0, id));
    await rejected(() => group.getReactionUsers(0, id));
  }
  for (const botId of [0, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => createOneBotLegacyPick({ botId, signal: f.controller.signal, current: () => true,
      request: async () => ({ status: "ok", retcode: 0 }) })).toThrow();
  }
  expect(f.calls).toHaveLength(0);
});

test("reaction-user pagination normalizes users and end markers while preserving gateway fields", async () => {
  const rows = [
    { tinyId: "opaque-user_1", nickName: "Fixture A", headUrl: "https://fixture.invalid/a.png", gatewayFlag: 7 },
    { tinyId: 43, nickName: "Fixture B", headUrl: "https://fixture.invalid/b.png", gatewayFlag: 8 },
  ];
  for (const isLastPage of [false, true]) {
    const data = { isLastPage, emojiLikesList: rows, next: "next-page", service_version: 2 };
    const f = fixture(async () => ({ status: "ok", retcode: 0, data }));
    const result = await f.bot.pickGroup(100).getReactionUsers(-12, "76", { cursor: "current-page", count: 50, include_self: false });
    expect(result).toEqual({ ...data, is_end: isLastPage, users: [
      { ...rows[0], id: "opaque-user_1", nickname: "Fixture A", head_url: "https://fixture.invalid/a.png" },
      { ...rows[1], id: 43, nickname: "Fixture B", head_url: "https://fixture.invalid/b.png" },
    ] });
    expect(f.calls.map(call => call.request)).toEqual([{ action: "fetch_emoji_like", params: {
      message_id: -12, emoji_id: "76", cursor: "current-page", count: 50, include_self: false,
    } }]);
    expect(data).toEqual({ isLastPage, emojiLikesList: rows, next: "next-page", service_version: 2 });
  }
});

test("pagination options accept at most sixteen bounded scalar keys and reject target overrides", async () => {
  const f = fixture(async () => ({ status: "ok", retcode: 0, data: { isLastPage: true, emojiLikesList: [] } }));
  const group = f.bot.pickGroup(100);
  const sixteen: Record<string, string | number | boolean | null> = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`option_${i}`, i]));
  sixteen.option_0 = null;
  sixteen.option_1 = false;
  sixteen.option_2 = "cursor";
  await group.getReactionUsers(-12, "76", sixteen);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]!.request.params).toEqual({ ...sixteen, message_id: -12, emoji_id: "76" });
  const invalid: unknown[] = [
    { ...sixteen, option_16: "too many" }, { message_id: -99 }, { emoji_id: "77" }, { cursor: { nested: true } },
    { cursor: ["array"] }, { cursor: undefined }, { cursor: "x".repeat(4097) }, { count: 0 }, { count: 101 },
    { count: 1.5 }, { offset: Number.POSITIVE_INFINITY }, { offset: Number.MAX_SAFE_INTEGER + 1 },
    { "invalid-key": 1 }, { ["x".repeat(33)]: "too long" }, { constructor: "overwrite" },
    JSON.parse('{"__proto__":"overwrite"}'), [], null, new Date(0),
  ];
  for (const query of invalid) await rejected(() => group.getReactionUsers(-12, "76", query));
  let reads = 0;
  const accessor = Object.defineProperty({}, "cursor", { enumerable: true, get() { reads++; return "side effect"; } });
  await rejected(() => group.getReactionUsers(-12, "76", accessor));
  expect(reads).toBe(0);
  expect(f.calls).toHaveLength(1);
});

test("reaction-user responses enforce the one-thousand-row bound and reject malformed pages", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ tinyId: String(i + 1), nickName: `Fixture ${i}`, headUrl: "" }));
  const f = fixture(async () => ({ status: "ok", retcode: 0, data: { isLastPage: true, emojiLikesList: rows } }));
  const result = await f.bot.pickGroup(100).getReactionUsers(0, "76");
  expect(result.users).toHaveLength(1000);
  expect(result.users[999]).toMatchObject({ id: "1000", nickname: "Fixture 999", head_url: "" });
  const malformed: unknown[] = [
    { isLastPage: true, emojiLikesList: [...rows, rows[0]] }, { isLastPage: "false", emojiLikesList: [] },
    { isLastPage: true, emojiLikesList: {} }, { isLastPage: true, emojiLikesList: [{ tinyId: 0, nickName: "A", headUrl: "" }] },
    { isLastPage: true, emojiLikesList: [{ tinyId: "43", nickName: 1, headUrl: "" }] },
    { isLastPage: true, emojiLikesList: [{ tinyId: "43", nickName: "A" }] }, undefined, null,
  ];
  for (const data of malformed) {
    const bad = fixture(async () => ({ status: "ok", retcode: 0, data }));
    await rejected(() => bad.bot.pickGroup(100).getReactionUsers(0, "76"));
    expect(bad.calls).toHaveLength(1);
  }
});

test("disconnection and session replacement revoke getters, picks and methods captured from old objects", async () => {
  for (const stop of ["disconnect", "replacement"] as const) {
    const f = fixture(), friend = f.bot.pickFriend(43), group = f.bot.pickGroup(100), member = f.bot.pickMember(100, 44);
    const oldPoke = friend.poke, oldMemberPoke = member.poke, oldGroupPoke = group.pokeMember;
    const oldSet = group.setReaction, oldDelete = group.delReaction, oldRead = group.getReactionUsers;
    if (stop === "disconnect") f.controller.abort(); else f.offline();
    for (const read of [() => f.bot.uin, () => f.bot.self_id, () => f.bot.nickname, () => group.group_id, () => member.user_id]) {
      expect(read).toThrow();
    }
    for (const run of [() => f.bot.pickFriend(43), () => f.bot.pickMember(100, 44), () => f.bot.pickGroup(100), () => group.pickMember(44),
      () => oldPoke(), () => oldMemberPoke(), () => oldGroupPoke(44), () => oldSet(-12, "76"), () => oldDelete(-12, "76"), () => oldRead(-12, "76")]) {
      await rejected(run);
    }
    expect(f.calls).toHaveLength(0);
  }
});

test("uncertain poke, reaction and read failures propagate after exactly one request", async () => {
  const failures: ((bot: ReturnType<typeof createOneBotLegacyPick>) => unknown)[] = [
    bot => bot.pickFriend(43).poke(), bot => bot.pickMember(100, 44).poke(), bot => bot.pickGroup(100).pokeMember(44),
    bot => bot.pickGroup(100).setReaction(-12, "76"), bot => bot.pickGroup(100).delReaction(-12, "76"),
    bot => bot.pickGroup(100).getReactionUsers(-12, "76"),
  ];
  for (const run of failures) {
    const f = fixture(async () => { throw Error("fixture unconfirmed transport"); });
    await rejected(() => run(f.bot));
    expect(f.calls).toHaveLength(1);
  }
});

test("unconfirmed gateway envelopes fail once and never become a successful write", async () => {
  for (const receipt of [{ status: "failed", retcode: 1404 }, { status: "unknown", retcode: 0 },
    { status: "ok", retcode: "0" }, { status: "ok", retcode: 1 }, undefined, null]) {
    const f = fixture(async () => receipt as unknown as Response);
    await rejected(() => f.bot.pickGroup(100).setReaction(-12, "76"));
    expect(f.calls).toHaveLength(1);
  }
});

test("responses from a replaced session cannot complete an operation on the old pick", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const f = fixture(async () => { started.resolve(); return pending.promise; });
  const result = Promise.resolve().then(() => f.bot.pickGroup(100).getReactionUsers(-12, "76"));
  await started.promise;
  f.offline();
  pending.resolve({ status: "ok", retcode: 0, data: { isLastPage: true, emojiLikesList: [] } });
  await expect(result).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
});
