import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readGroupDispatch } from "../lib/group-dispatch.ts";
import { createKeywords } from "../lib/keywords.ts";
import type { InboundSegment, MessageEvent, MessageReply } from "../lib/messages.ts";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture(files: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "lotus-keyword-defaults-"));
  temporary.push(directory);
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, "config", name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const policy = await readGroupDispatch(pathToFileURL(directory + "/"));
  const writes: { scope: number | "global"; word: string; parts: readonly InboundSegment[] }[] = [];
  const keywords = createKeywords({
    read: async () => new Map(),
    append: async (scope, word, parts) => { writes.push({ scope, word, parts }); return 1; },
    remove: async () => false,
    render: async parts => parts as MessageReply,
  }, (event, scope) => policy.keywordSettings(event, typeof scope === "number" ? scope : undefined));
  async function send(msg: string, fields: Partial<MessageEvent> = {}, continuing = false) {
    const replies: MessageReply[] = [];
    const event: MessageEvent = {
      msg, raw_message: msg, message: msg, post_type: "message", message_type: "group",
      self_id: 99, user_id: 42, group_id: 77, isGroup: true, isPrivate: false,
      boundAccount: true, isMaster: false,
      reply(message) { replies.push(message); return true; },
      ...fields,
    };
    const handled = await keywords[continuing ? "continue" : "dispatch"](event);
    return { handled, replies, text: replies[0] };
  }
  return { policy, writes, send };
}

const privateChat = { message_type: "private", isPrivate: true, isGroup: false, group_id: undefined } as const;

test("missing keyword configuration restricts edits to the bot owner in group and private sessions", async () => {
  const { send, writes } = await fixture();
  for (const fields of [{}, { member: { is_admin: true, is_owner: false } }, { member: { is_admin: false, is_owner: true } }, privateChat]) {
    expect((await send("#添加 sample", fields)).text).toContain("只有主人");
    expect((await send("#删除 sample", fields)).text).toContain("只有主人");
  }
  expect(writes).toEqual([]);
  const master = { ...privateChat, isMaster: true };
  expect((await send("#全局添加 sample", master)).text).toContain("#结束添加");
  await send("owner content", master, true);
  expect((await send("#结束添加", master, true)).text).toBe("添加成功：sample");
  expect(writes).toEqual([{ scope: "global", word: "sample", parts: [{ type: "text", text: "owner content" }] }]);
});

test("explicit group edit levels and private opt-in keep their configured behavior", async () => {
  const { send, writes } = await fixture({ "group.yaml": "default: {addLimit: 0, addPrivate: 1, groupCD: 0, singleCD: 0}\n" });
  expect((await send("#添加 sample")).text).toContain("#结束添加");
  await send("member content", {}, true);
  expect((await send("#结束添加", {}, true)).text).toBe("添加成功：sample");
  expect((await send("#添加 private", privateChat)).text).toContain("#结束添加");
  await send("private content", privateChat, true);
  expect((await send("#结束添加", privateChat, true)).text).toBe("添加成功：private");
  expect(writes.map(row => [row.scope, row.word])).toEqual([[77, "sample"], [77, "private"]]);
});

test("administrator-only overrides distinguish group owners, administrators and ordinary members", async () => {
  const { send, writes } = await fixture({ "group.yaml": 'default: {addLimit: 1, addPrivate: 0}\n"99:77": {addPrivate: 1}\n' });
  expect((await send("#添加 sample")).text).toContain("群管理员");
  for (const member of [{ is_admin: true, is_owner: false }, { is_admin: false, is_owner: true }]) {
    expect((await send("#添加 sample", { member })).text).toContain("#结束添加");
    await send("member content", { member }, true);
    expect((await send("#结束添加", { member }, true)).text).toBe("添加成功：sample");
  }
  const privateAdmin = { ...privateChat, getGroupRole: async () => "admin" as const };
  expect((await send("#添加 private", privateAdmin)).text).toContain("#结束添加");
  await send("private content", privateAdmin, true);
  expect((await send("#结束添加", privateAdmin, true)).text).toBe("添加成功：private");
  expect(writes).toHaveLength(3);
});

test("trimmed legacy defaults retain legacy replacement semantics while empty legacy files use current defaults", async () => {
  const partial = await fixture({ "config/group.yaml": "default: {onlyReplyAt: 1}\n" });
  const event = { self_id: 99, group_id: 77 } as MessageEvent;
  expect(partial.policy.keywordSettings(event)).toMatchObject({ addLimit: 0, addPrivate: false });
  const empty = await fixture({ "config/group.yaml": "{}\n" });
  expect(empty.policy.keywordSettings(event)).toMatchObject({ addLimit: 2, addPrivate: false });
  const old = await fixture({ "default_config/group.yaml": "default: {addLimit: 0, addPrivate: 1}\n", "config/group.yaml": "{}\n" });
  expect(old.policy.keywordSettings(event)).toMatchObject({ addLimit: 0, addPrivate: true });
});
