import { describe, expect, test } from "bun:test";
import { createPanelMessageHistory, panelMessageHistoryLimits, panelMessageHistoryPath } from "../lib/panel-message-history.ts";
import { panelApi } from "../lib/panel.ts";
import type { MessageEvent, MessageReply } from "../lib/messages.ts";
const token = "message-fixture-only";
function fixture(options: { now?: () => number; active?: () => boolean } = {}) {
  const lifecycle = new AbortController();
  const history = createPanelMessageHistory({ signal: lifecycle.signal, ...options });
  const api = panelApi(token, [], history.route);
  const call = async (suffix = "", body?: unknown, headers?: Record<string, string>, authenticated = true) =>
    (await api(new Request(`http://localhost${panelMessageHistoryPath}${suffix}`, {
      method: body === undefined ? "GET" : "POST", headers: { ...(authenticated ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })))!;
  const start = async (includePrivate = false) => {
    const current = await (await call()).json();
    expect((await call("/recording", { enabled: true, includePrivate, previous: current.revision })).status).toBe(200);
  };
  return { history, api, call, start, lifecycle };
}
function event(message: MessageEvent["message"] = "fixture text", patch: Partial<MessageEvent> = {}): MessageEvent {
  return { post_type: "message", message_type: "group", message_id: 123, self_id: 1001, user_id: 2001, group_id: 3001,
    isGroup: true, isPrivate: false, isMaster: false, boundAccount: true, canReadAttachments: true,
    msg: typeof message === "string" ? message : "fixture", raw_message: typeof message === "string" ? message : "fixture",
    message, reply: async () => true, ...patch };
}
const repeat = (id: string, requestId = crypto.randomUUID()) => ({ id, requestId, confirm: true });

describe("temporary owner panel message history", () => {
  test("starts off, requires existing panel auth and optimistic admin controls, excludes private and credential messages", async () => {
    const f = fixture();
    try {
      f.history.capture(event());
      expect((await f.call("", undefined, undefined, false)).status).toBe(401);
      expect((await (await f.call()).json()).count).toBe(0);
      await f.start();
      f.history.capture(event());
      f.history.capture(event("private", { message_type: "private", isPrivate: true, isGroup: false }));
      f.history.capture(event("ltoken=private-secret"));
      for (const text of ["井确认清理凭据 " + "a".repeat(32), "/撤销凭据清理 " + "b".repeat(32),
        "#原神胡桃云回调 fixture-secret", "https://registered.example/?code=fixture-code&state=fixture-state",
        "lotus-fixture://oauth/callback?code=fixture-code&state=fixture-state",
        "cn.example.lotus:/callback?code=fixture-code&state=fixture-state", "authkey=fixture-auth"]) {
        f.history.capture(event(text));
        f.history.capture(event([{ type: "text", text }]));
      }

      for (let depth = 1; depth <= 6; depth++) {
        let part: unknown = { type: "text", data: { text: "#确认清理凭据 " + "c".repeat(32) } };
        for (let i = 0; i < depth; i++) part = { type: "node", data: { content: [part] } };
        f.history.capture(event([part] as MessageEvent["message"]));
      }
      const metadata = Object.fromEntries(Array.from({ length: 34 }, (_, i) => ["metadata" + i, "safe"]));
      f.history.capture(event([{ ...metadata, type: "text", data: { text: "#确认清理凭据 " + "d".repeat(32) } }] as MessageEvent["message"]));
      f.history.capture(event("delegated", { isDelegated: true }));
      expect((await (await f.call()).json()).count).toBe(1);
      expect((await f.call("/clear", { previous: -1 })).status).toBe(409);
      await f.start(true);
      f.history.capture(event("private", { message_type: "private", isPrivate: true, isGroup: false }));
      expect((await (await f.call()).json()).rows[0].kind).toBe("private");
      expect((await f.call("/recording", { enabled: false, includePrivate: true, previous: 2 })).status).toBe(200);
      expect((await (await f.call()).json()).count).toBe(0);
    } finally { f.lifecycle.abort(); }
  });
  test("separates adapter account and protocol conversations, filters and pages, renders rich data as inert text", async () => {
    const f = fixture();
    try {
      await f.start();
      const protocolMessage = { scope: { adapter: "qqbot", instance: "fixture-b", account: "open-b" }, conversation: { kind: "channel" as const, id: "channel-b", parentId: "guild-b" }, actor: "actor-b", messageId: "id-b", parts: [] };
      f.history.capture(event([{ type: "text", text: "hello" }, { type: "at", qq: 888 }, { type: "face", id: 2 },
        { type: "reply", id: 4 }, { type: "markdown", content: "<script>alert(1)</script>" }, { type: "json", data: { token: "secret", title: "card" } },
        { type: "xml", data: "<msg>card</msg>" }, { type: "location", address: "place", lat: 1, lng: 2 },
        { type: "node", content: [{ message: [{ type: "text", text: "nested" }] }] }, { type: "future-kind", title: "unknown" }], { protocolMessage }));
      for (let n = 0; n < 52; n++) f.history.capture(event(`other text ${n}`));
      const all = await (await f.call()).json();
      expect(all.count).toBe(53); expect(all.pages).toBe(2); expect(all.rows.length).toBe(50); expect(all.conversations.length).toBe(2);
      const channel = await (await f.call("?kind=channel&q=hello")).json();
      expect(channel.count).toBe(1); expect(channel.rows[0].account).toBe("open-b");
      expect(channel.rows[0].parts.map((p: { type: string }) => p.type)).toEqual(["text", "mention", "face", "reply", "markdown", "json", "xml", "location", "node", "future-kind"]);
      expect(JSON.stringify(channel)).not.toContain('"token":"secret"');
      expect(channel.rows[0].parts[8].children[0].text).toBe("nested");
      expect(channel.rows[0].parts[4].text).toBe("<script>alert(1)</script>");
      expect((await (await f.call("?page=2")).json()).rows.length).toBe(3);
    } finally { f.lifecycle.abort(); }
  });
  test("caps rows, truncates previews without allowing partial repeats, expires memory and invalidates captured sessions", async () => {
    let now = 1000; const f = fixture({ now: () => now }); const session = new AbortController();
    try {
      await f.start();
      for (let n = 0; n < panelMessageHistoryLimits.rows + 3; n++) f.history.capture(event(`row ${n}`));
      let data = await (await f.call()).json(); expect(data.count).toBe(panelMessageHistoryLimits.rows);
      f.history.capture(event("x".repeat(20_000)));
      data = await (await f.call()).json(); expect(data.rows[0].repeatable).toBe(false); expect(data.rows[0].parts[0].text.length).toBe(16_384);
      f.history.capture(event("session", { privateCredentialSignal: session.signal }));
      data = await (await f.call()).json(); const id = data.rows[0].id; session.abort();
      expect((await f.call("/repeat", repeat(id))).status).toBe(409);
      now += panelMessageHistoryLimits.lifetimeMs;
      data = await (await f.call()).json(); expect(data.count).toBe(0); expect(data.enabled).toBe(false);
    } finally { f.lifecycle.abort(); }
  });
  test("+1 needs explicit confirmation, sends immutable payload to the original channel, deduplicates and rechecks auth", async () => {
    const sent: MessageReply[] = []; const f = fixture();
    try {
      await f.start(); const parts = [{ type: "text", text: "original" }, { type: "at", qq: 999 }];
      f.history.capture(event(parts, { reply: async payload => { sent.push(payload); return true; } })); parts[0]!.text = "mutated";
      const data = await (await f.call()).json(), id = data.rows[0].id;
      expect((await f.call("/repeat", { id })).status).toBe(400); expect(sent.length).toBe(0);
      const body = repeat(id);
      expect((await (await f.call("/repeat", body)).json()).result).toBe("confirmed");
      expect((await (await f.call("/repeat", body)).json()).result).toBe("confirmed");
      expect(sent).toEqual([["original", { type: "at", qq: "999" }]]);
      expect((await f.call("/repeat", repeat(id))).status).toBe(429);
      let authorized = true;
      const endpoint = f.history.route(panelMessageHistoryPath + "/repeat")!;
      const bodyStream = new ReadableStream({ start(controller) { authorized = false; controller.enqueue(new TextEncoder().encode(JSON.stringify(repeat(id)))); controller.close(); } });
      const denied = await endpoint(new Request(`http://localhost${panelMessageHistoryPath}/repeat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: bodyStream }), () => authorized);
      expect(denied.status).toBe(401); expect(sent.length).toBe(1);
    } finally { f.lifecycle.abort(); }
  });
  test("repeats existing validated native rich cards without executing their markup or accepting arbitrary controls", async () => {
    const f = fixture(); const sent: MessageReply[] = [];
    try {
      await f.start();
      for (const part of [{ type: "markdown", content: "<script>fixture</script>" }, { type: "json", data: { title: "fixture" } },
        { type: "xml", data: "<msg>fixture</msg>" }, { type: "location", address: "fixture", lat: 1, lng: 2 }, { type: "dice", id: 2 }]) {
        f.history.capture(event([part], { reply: async payload => { sent.push(payload); return true; } }));
        const row = (await (await f.call()).json()).rows[0]; expect(row.repeatable).toBe(true);
        expect((await (await f.call("/repeat", repeat(row.id))).json()).result).toBe("confirmed");
      }
      expect(sent.length).toBe(5);
      f.history.capture(event([{ type: "dice", id: 999 }]));
      expect((await (await f.call()).json()).rows[0].repeatable).toBe(false);
      f.history.capture(event([{ type: "unknown-control", command: "fixture" }]));
      expect((await (await f.call()).json()).rows[0].repeatable).toBe(false);
    } finally { f.lifecycle.abort(); }
  });
  test("serves only registered audio with correct WAV bytes and Range, rejects external paths and malformed ranges", async () => {
    const f = fixture();
    try {
      await f.start();
      const pcm = new Uint8Array(16000); const wav = Buffer.alloc(44 + pcm.length);
      wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(pcm.length, 40);
      f.history.capture(event([{ type: "record", file: wav }, { type: "image", file: "/etc/passwd" }]));
      const row = (await (await f.call()).json()).rows[0]; const path = `/media/${row.id}/${row.parts[0].mediaId}`;
      const response = await f.call(path); expect(response.status).toBe(200); expect(response.headers.get("Content-Type")).toBe("audio/wav");
      const bytes = Buffer.from(await response.arrayBuffer()); expect(bytes.toString("ascii", 0, 4)).toBe("RIFF"); expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
      const range = await f.call(path, undefined, { Range: "bytes=0-43" }); expect(range.status).toBe(206); expect((await range.arrayBuffer()).byteLength).toBe(44);
      expect((await f.call(path, undefined, { Range: "bytes=0-2,5-8" })).status).toBe(416);
      expect((await f.call(`/media/${row.id}/${row.parts[1].mediaId}`)).status).toBe(422);
      expect((await f.call("/media/etc/passwd")).status).toBe(404);
      f.lifecycle.abort(); expect((await f.call(path)).status).toBe(401);
    } finally { f.lifecycle.abort(); }
  });
  test("revocation during attachment loading prevents media and repeat delivery", async () => {
    const f = fixture(); let reads = 0, sends = 0, authorized = true;
    try {
      await f.start();
      f.history.capture(event([{ type: "record", url: "https://invalid.example/audio" }], { canReadAttachments: false, reply: async () => { sends++; return true; } }));
      let row = (await (await f.call()).json()).rows[0]; expect(row.parts[0].mediaId).toBeUndefined(); expect(row.repeatable).toBe(false);
      f.history.capture(event([{ type: "file", name: "fixture.bin" }], { attachment: { name: "fixture.bin", read: async () => { reads++; authorized = false; return new Uint8Array([1,2,3]); } } }));
      row = (await (await f.call()).json()).rows[0];
      const path = `${panelMessageHistoryPath}/media/${row.id}/${row.parts[0].mediaId}`;
      const response = await f.history.route(path)!(new Request(`http://localhost${path}`), () => authorized);
      expect(response.status).toBe(401); expect(reads).toBe(1); expect(sends).toBe(0);
    } finally { f.lifecycle.abort(); }
  });
});
