import { expect, test } from "bun:test";
import { OneBotCalls, type OneBotAction, type Send } from "../lib/adapters/onebot-calls.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";

function fixture() {
  const calls = new OneBotCalls(), groups = new OneBotGroups(), frames: OneBotAction[] = [];
  let answer: (frame: OneBotAction) => Record<string, unknown> | undefined = () => ({ status: "ok", retcode: 0, data: { marker: "fixture" }, extension: true });
  const send: Send = frame => {
    frames.push(frame);
    queueMicrotask(() => { const response = answer(frame); if (response) calls.receive({ ...response, echo: frame.echo }); });
    return true;
  };
  const detach = groups.connect(99, { calls, send });
  return { calls, groups, frames, send, detach, answer(value: typeof answer) { answer = value; } };
}

test("captured OneBot picks use existing echo transport and preserve successful API envelopes", async () => {
  const f = fixture();
  try {
    const bot = f.groups.legacyPickAccount(99)!;
    expect(bot.uin).toBe(99); expect(bot.self_id).toBe(99); expect(f.groups.legacyPickAccount(99)).toBe(bot);
    const reply = await bot.pickGroup(701).setReaction(-777, "76");
    expect(reply).toMatchObject({ status: "ok", retcode: 0, data: { marker: "fixture" }, extension: true });
    expect(f.frames[0]).toMatchObject({ action: "set_msg_emoji_like", params: { message_id: -777, emoji_id: "76", set: true } });
    await bot.pickFriend(42).poke(); await bot.pickMember(701, 43).poke(); await bot.pickGroup(701).pokeMember(44);
    expect(f.frames.slice(1).map(frame => ({ action: frame.action, params: frame.params }))).toEqual([
      { action: "send_poke", params: { user_id: 42 } },
      { action: "send_poke", params: { group_id: 701, user_id: 43 } },
      { action: "send_poke", params: { group_id: 701, user_id: 44 } },
    ]);
    f.answer(() => ({ status: "ok", retcode: 0, data: { isLastPage: false, cookie: "next", emojiLikesList: [{ tinyId: "42", nickName: "fixture", headUrl: "https://example.invalid/avatar", extra: 1 }] } }));
    expect(await bot.pickGroup(701).getReactionUsers(777, "76", { cookie: "cursor", count: 10 })).toMatchObject({ is_end: false, cookie: "next",
      users: [{ id: "42", nickname: "fixture", head_url: "https://example.invalid/avatar", extra: 1 }] });
    expect(f.frames.at(-1)).toMatchObject({ action: "fetch_emoji_like", params: { message_id: 777, emoji_id: "76", cookie: "cursor", count: 10 } });
  } finally { f.detach(); f.calls.close(); }
});

test("replacement and disconnect revoke existing bot, target and cached method without retargeting", async () => {
  const f = fixture();
  try {
    const bot = f.groups.legacyPickAccount(99)!, group = bot.pickGroup(701), cached = group.setReaction;
    const other = new OneBotCalls(), replacements: OneBotAction[] = [];
    const detachNew = f.groups.connect(99, { calls: other, send: frame => { replacements.push(frame); return true; } });
    expect(() => bot.uin).toThrow(); await expect(cached(1, 2)).rejects.toBeDefined(); await expect(group.pokeMember(42)).rejects.toBeDefined();
    expect(f.frames).toEqual([]); expect(replacements).toEqual([]);
    f.detach(); expect(f.groups.legacyPickAccount(99)?.uin).toBe(99);
    const current = f.groups.legacyPickAccount(99)!; detachNew(); expect(() => current.nickname).toThrow();
    expect(f.groups.legacyPickAccount(99)).toBeUndefined(); other.close();
  } finally { f.detach(); f.calls.close(); }
});

test("late responses, rejected writes and failed dispatch never replay a compatibility action", async () => {
  const f = fixture();
  try {
    const bot = f.groups.legacyPickAccount(99)!;
    f.answer(() => ({ status: "failed", retcode: 1404 }));
    await expect(bot.pickGroup(701).delReaction(777, 76)).rejects.toBeDefined(); expect(f.frames).toHaveLength(1);
    f.answer(() => undefined);
    const pending = bot.pickFriend(42).poke(); expect(f.frames).toHaveLength(2); f.detach();
    await expect(pending).rejects.toBeDefined();
    f.calls.receive({ status: "ok", retcode: 0, data: {}, echo: f.frames[1]!.echo });
    expect(f.frames).toHaveLength(2);
    const missing = new OneBotCalls();
    await expect(missing.requestLegacyPick(() => false, { action: "send_poke", params: { user_id: 42 } }, new AbortController().signal)).rejects.toBeDefined();
    expect(() => missing.requestLegacyPick(() => { throw Error("must not dispatch"); }, { action: "unapproved" as "send_poke", params: {} }, new AbortController().signal)).toThrow();
    missing.close();
  } finally { f.detach(); f.calls.close(); }
});

test("large emoji IDs preserve decimal strings and refuse rounded JavaScript integers", async () => {
  const f = fixture();
  try {
    const group = f.groups.legacyPickAccount(99)!.pickGroup(701);
    expect(() => group.setReaction(777, Number.MAX_SAFE_INTEGER + 1)).toThrow(); expect(f.frames).toHaveLength(0);
    await group.setReaction(777, "9007199254740992");
    expect(f.frames[0]).toMatchObject({ action: "set_msg_emoji_like", params: { message_id: 777, emoji_id: "9007199254740992", set: true } });
  } finally { f.detach(); f.calls.close(); }
});
