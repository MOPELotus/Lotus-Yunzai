import { expect, test } from "bun:test";
import { decodeIcqqNativeRichPart, encodeIcqqNativeRichReply } from "../lib/adapters/icqq-native-rich.ts";
import { createIcqqNativeBridge } from "../lib/adapters/icqq-native-bridge.ts";
import { createOneBotLocalSession } from "../lib/adapters/onebot.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";
const keyboard = { type: "keyboard", appId: 12345, rows: [{ buttons: [{ id: "one", label: "Test", action: { type: "command", data: "test" } }] }] } as const;
const parts = [{ type: "markdown", content: "**test**" }, keyboard, { type: "dice", id: 6 }, { type: "rps", id: 2 },
  { type: "sface", id: 1 }, { type: "bface", file: "0".repeat(64) + "1", text: "test" }, { type: "mirai", data: "test" },
  { type: "json", data: { app: "test" } }, { type: "xml", data: "<msg/>" }, { type: "location", address: "test", lat: 0, lng: 0 }, { type: "poke", id: 1 }] as const;
function fixture() {
  const sent: unknown[] = [], shared: unknown[] = [];
  const target = { sendMsg: async (content: unknown) => { sent.push(content); return { message_id: "real-sdk-result" }; },
    share: async (content: unknown) => { shared.push(content); } };
  const native = { uin: 50001, getFriendList: () => new Map([[50002, { user_id: 50002 }]]), getGroupList: () => new Map([[50003, { group_id: 50003 }]]),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}), pickFriend: () => target, pickGroup: () => target };
  return { bridge: createIcqqNativeBridge(50001, native, () => true), sent, shared, native, target };
}
test("native rich DTO rejects guessed templates, malformed buttons, unsafe paths and mixed non-chain cards", () => {
  for (const part of parts) expect(decodeIcqqNativeRichPart(part)).toBeDefined();
  for (const part of [{ type: "markdown", templateId: "unknown" }, { ...keyboard, appId: undefined }, { ...keyboard, appId: 2 ** 32 },
    { type: "dice", id: 7 }, { type: "flash", file: "C:/private" }, { type: "share", url: "https://127.0.0.1/", title: "bad" }]) expect(decodeIcqqNativeRichPart(part)).toBeUndefined();
  expect(encodeIcqqNativeRichReply(["text", { type: "json", data: {} }])).toBeUndefined();
  let getter = 0; expect(decodeIcqqNativeRichPart({ type: "json", data: { get secret() { getter++; return "bad"; } } })).toBeUndefined(); expect(getter).toBe(0);
});
test("bridge sends native rich once with genuine mapped receipt; share confirms without inventing receipt", async () => {
  const { bridge, sent, shared } = fixture(), signal = new AbortController().signal;
  for (const part of parts) expect(await bridge.sendRich({ group_id: 50003 }, part, {}, signal)).toMatchObject({ status: "accepted", messageId: expect.any(Number) });
  expect(sent).toHaveLength(parts.length);
  const share = { type: "share", url: "https://example.com/page", title: "Title" } as const;
  expect(await bridge.sendRich({ user_id: 50002 }, share, {}, signal)).toEqual({ status: "accepted" });
  for (const options of [{ requireReceipt: true }, { quoteId: 1 }]) expect(await bridge.sendRich({ user_id: 50002 }, share, options, signal)).toEqual({ status: "unsupported" });
  expect(shared).toHaveLength(1);
});
test("normalized local message replies use native rich and deliver actual mapped receipt; unsupported local capability cannot be forged", async () => {
  const { bridge, sent } = fixture(), c = new AbortController(); let receipt: number | undefined;
  const session = createOneBotLocalSession(50001, async event => {
    if (event.post_type !== "message") return;
    expect(await event.reply({ type: "markdown", content: "**hello**" }, false, { onDelivered: id => { receipt = id; } })).toBe(true);
  }, { signal: c.signal, groups: new OneBotGroups(), isMaster: () => false, masterIds: () => [], prewarmGroupMembers: false,
    execute: bridge.execute, sendRich: bridge.sendRich });
  try { await session.receive(bridge.incoming({ message_type: "private", sub_type: "friend", user_id: 50002, message_id: "incoming", message: [{ type: "text", text: "hi" }], sender: { user_id: 50002 } })!);
    expect(sent).toEqual([[{ type: "markdown", content: "**hello**" }]]); expect(receipt).toBeNumber();
  } finally { c.abort(); session.close(); }
});
test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("actual private SDK Converter encodes each validated rich payload offline without login or HTTP", async () => {
  const root = "../adapters/icqq/node_modules/@icqqjs/icqq/lib/";
  const { Converter } = await import(root + "message/converter.mjs"), pb = await import(root + "core/protobuf/index.mjs");
  const client = { useQQNT: true, uin: 50001 };
  for (const part of parts) { const value = decodeIcqqNativeRichPart(part)!; const converter = new Converter(client, value, { dm: true, nt: true });
    expect(converter.elems.length).toBeGreaterThan(0); expect(pb.encode(converter.rich).length).toBeGreaterThan(0); }
});
test("rich incoming strips signing tokens; local forward uses native Converter input without leaking internal wire types", async () => {
  const { bridge, target, sent } = fixture(); const nodes: unknown[] = [];
  Object.assign(target, { makeForwardMsg: async (value: unknown[]) => { nodes.push(...value); return { type: "json", data: "forward" }; } });
  const incoming = bridge.incoming({ message_type: "private", sub_type: "friend", user_id: 50002, message_id: "rich-incoming",
    message: [{ type: "markdown", content: "hello", config: { token: "deadbeef", time: 10 } }, { type: "dice", id: 2 }], sender: { user_id: 50002 } })!;
  expect(incoming.message).toEqual([{ type: "markdown", data: { content: "hello" } }, { type: "dice", data: { id: 2 } }]);
  const c = new AbortController(); const session = createOneBotLocalSession(50001, async event => {
    if (event.post_type === "message") expect(await event.forward?.([[{ type: "markdown", content: "forward" }, keyboard]])).toBe(true);
  }, { signal: c.signal, groups: new OneBotGroups(), isMaster: () => false, masterIds: () => [], prewarmGroupMembers: false, execute: bridge.execute, sendRich: bridge.sendRich });
  try { await session.receive(incoming); expect(nodes).toHaveLength(1); expect(nodes[0]).toMatchObject({ message: [{ type: "markdown", content: "forward" }, { type: "button" }] }); expect(sent).toHaveLength(1); }
  finally { c.abort(); session.close(); }
});
test("uncertain native rich write is not replayed; absent trusted callback rejects rich before sending", async () => {
  const { bridge, target, native } = fixture(); let writes = 0;
  target.sendMsg = async () => { writes++; throw Error("reset"); };
  expect(await bridge.sendRich({ user_id: 50002 }, { type: "dice", id: 1 }, {}, new AbortController().signal)).toEqual({ status: "unknown" }); expect(writes).toBe(1);
  const c = new AbortController(); let actions = 0;
  const session = createOneBotLocalSession(50001, async event => { if (event.post_type === "message") expect(await event.reply(keyboard)).toBe(false); }, {
    signal: c.signal, groups: new OneBotGroups(), isMaster: () => false, masterIds: () => [], prewarmGroupMembers: false,
    execute: async (...args) => { actions++; return bridge.execute(...args); } });
  try { await session.receive(bridge.incoming({ message_type: "private", sub_type: "friend", user_id: 50002, message_id: "no-hook", message: [{ type: "text", text: "hi" }], sender: { user_id: 50002 } })!);
    expect(writes).toBe(1); native.uin = 99999; expect(await bridge.sendRich({ user_id: 50002 }, keyboard, {}, c.signal)).toEqual({ status: "rejected" });
  } finally { c.abort(); session.close(); }
});
test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("actual SDK link share executes exactly one OIDB and no ordinary message fallback", async () => {
  const root = "../adapters/icqq/node_modules/@icqqjs/icqq/lib/";
  const { Contactable } = await import(root + "internal/contactable.mjs"), pb = await import(root + "core/protobuf/index.mjs"); let writes = 0;
  const { bridge, target } = fixture();
  Object.assign(target, { uin: 50002, dm: true, c: { sendOidb: async (command: string, bytes: Uint8Array) => { writes++; expect(command).toBe("OidbSvc.0xdc2_34"); expect(String(pb.decode(bytes)[1][12][13])).toBe("https://example.com/page"); return pb.encode({ 3: 0 }); } },
    share(content: unknown) { return Contactable.prototype.share.call(this, content); } });
  expect(await bridge.sendRich({ user_id: 50002 }, { type: "share", title: "Test", url: "https://example.com/page" }, {}, new AbortController().signal)).toEqual({ status: "accepted" }); expect(writes).toBe(1);
});
