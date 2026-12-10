import { expect, test } from "bun:test";
import { qzoneSession } from "../lib/adapters/qzone.ts";
import { createIcqqNativeQzone } from "../lib/adapters/icqq-native-qzone.ts";
import { createIcqqNativeAnnouncementImage } from "../lib/adapters/icqq-native-announcement-image.ts";
import { createIcqqWebSession, icqqWebHash, parseIcqqWebResponse, type IcqqWebClient } from "../lib/adapters/icqq-web-session.ts";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
const signal = () => new AbortController().signal;
function fixture() {
  const calls: string[] = [];
  const native = { uin: 50001, sessionGeneration: 1,
    cookies: { "qzone.qq.com": "uin=o0000050001; p_uin=o0000050001; skey=fake-skey; p_skey=fake-pskey" },
    webTickets: { getPSkey: async (domain: string) => { calls.push(domain); return []; },
      getGroupWebSession: async () => ({ headers: { Cookie: "uin=o0000050001; p_uin=o0000050001; skey=fake-skey; p_skey=fake-qun-pskey" }, params: { bkn: icqqWebHash("fake-skey") } }) } };
  return { native, calls };
}

test("existing Qzone list/publish/delete contracts use SDK tickets, owner-only route and observed timestamps", async () => {
  const { native, calls } = fixture(); const routes: string[] = [], bodies: URLSearchParams[] = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); routes.push(url.pathname); expect(new Headers(init?.headers).get("Cookie")).toContain("fake-pskey");
    expect(init?.redirect).toBe("error");
    if (url.pathname.endsWith("msglist_v6")) return new Response('_preloadCallback({"code":0,"total":1,"msglist":[{"tid":"known-post","content":"hello","created_time":123,"cmtnum":2,"secret":"0"}]});');
    bodies.push(new URLSearchParams(String(init?.body)));
    if (url.pathname.endsWith("publish_v6")) return Response.json({ code: 0, subcode: 0, t1_tid: "created-post", t1_time: "22:08", now: 456 });
    if (url.pathname.endsWith("delete_v6")) return Response.json({ code: 0 });
    throw new Error("unexpected-route");
  }) as unknown as typeof fetch;
  const execute = createIcqqNativeQzone(50001, native, () => true, { request });
  expect(await execute("get_qzone_msg_list", { target_uin: "50001", pos: 0, num: 5 }, signal())).toEqual({ status: "ok", data: { total: 1, total_known: true,
    msglist: [{ tid: "known-post", content: "hello", time: 123, comment_num: 2, is_private: false }] } });
  expect(await execute("send_qzone_msg", { content: "new", ugc_right: 1 }, signal())).toEqual({ status: "ok", data: { tid: "created-post", time: 456 } });
  expect(await execute("delete_qzone_msg", { tid: "known-post" }, signal())).toEqual({ status: "ok", data: null });
  expect(bodies[0]!.get("con")).toBe("new"); expect(bodies[0]!.get("hostuin")).toBe("50001"); expect(bodies[1]!.get("tid")).toBe("known-post");
  expect(routes).toHaveLength(3); expect(calls).toEqual(["qzone.qq.com", "qzone.qq.com", "qzone.qq.com"]);
});

test("Qzone images are validated inline bytes and uploaded before a single publish with correct richval", async () => {
  const { native } = fixture(); const stages: string[] = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname, body = new URLSearchParams(String(init?.body));
    if (path.includes("cgi_upload_image")) { stages.push("upload"); expect(body.get("picfile")).toBe(png);
      return new Response('<html><script>frameElement.callback({"code":0,"data":{"albumid":"album","lloc":"location","type":"1","height":"1","width":"1"}});</script></html>'); }
    stages.push("publish"); expect(body.get("richval")).toBe(",album,location,location,1,1,1,,1,1");
    return Response.json({ code: 0, t1_tid: "post" });
  }) as unknown as typeof fetch;
  const execute = createIcqqNativeQzone(50001, native, () => true, { request });
  expect(await execute("send_qzone_msg", { content: "", ugc_right: 1, images: ["base64://" + png] }, signal())).toEqual({ status: "ok", data: { tid: "post", time: 0 } });
  expect(stages).toEqual(["upload", "publish"]);
});

test("image announcement uses explicit multipart CRLF and single submit with upload ID and true dimensions", async () => {
  const { native } = fixture(); const stages: string[] = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); expect(url.hostname).toBe("web.qun.qq.com");
    if (url.pathname.endsWith("upload_img")) { stages.push("upload"); const bytes = Buffer.from(init?.body as Uint8Array);
      expect(bytes.toString()).toContain('name="pic_up"'); expect(bytes.subarray(-4).toString()).toBe("--\r\n");
      expect(bytes.includes(Buffer.from(png, "base64"))).toBe(true); return Response.json({ ec: 0, id: "uploaded-picture" }); }
    stages.push("publish"); const body = new URLSearchParams(String(init?.body));
    expect(body.get("pic")).toBe("uploaded-picture"); expect(body.get("imgWidth")).toBe("1"); expect(body.get("imgHeight")).toBe("1");
    expect(body.get("qid")).toBe("50003"); expect(body.get("bkn")).toBe(String(icqqWebHash("fake-skey")));
    expect(url.searchParams.get("bkn")).toBe(String(icqqWebHash("fake-qun-pskey"))); return Response.json({ ec: 0 });
  }) as unknown as typeof fetch;
  const execute = createIcqqNativeAnnouncementImage(50001, native, () => true, { request });
  expect(await execute("_send_group_notice", { group_id: "50003", content: "notice", image: "base64://" + png }, signal())).toEqual({ status: "ok", data: null });
  expect(stages).toEqual(["upload", "publish"]);
});

test("cancelled or switched sessions, arbitrary paths/URLs, privacy widening and cross-account lists make no web calls", async () => {
  const { native } = fixture(); let calls = 0;
  const request = (async () => { calls++; throw new Error("must-not-call"); }) as unknown as typeof fetch;
  const qzone = createIcqqNativeQzone(50001, native, () => true, { request }), notice = createIcqqNativeAnnouncementImage(50001, native, () => true, { request });
  for (const images of [["/etc/passwd"], ["https://example.com/private"], ["base64://c2VjcmV0"]])
    expect((await qzone("send_qzone_msg", { content: "x", ugc_right: 1, images }, signal()))?.status).toBe("failed");
  expect((await qzone("send_qzone_msg", { content: "x", ugc_right: 4 }, signal()))?.status).toBe("failed");
  expect((await qzone("get_qzone_msg_list", { target_uin: "99999", pos: 0, num: 5 }, signal()))?.status).toBe("failed");
  const cancel = new AbortController(); cancel.abort();
  expect((await qzone("delete_qzone_msg", { tid: "old" }, cancel.signal))?.status).toBe("failed");
  native.sessionGeneration++;
  expect((await qzone("delete_qzone_msg", { tid: "old" }, signal()))?.status).toBe("failed");
  expect((await notice("_send_group_notice", { group_id: 50003, content: "x", image: "base64://" + png }, signal()))?.status).toBe("failed");
  expect(calls).toBe(0);
});

test("network uncertainty, 503, malformed success and upload failure are bounded and never retry writes", async () => {
  for (const response of [new Response("unavailable", { status: 503 }), Response.json({}), Response.json({ code: 0 })]) {
    const { native } = fixture(); let calls = 0;
    const execute = createIcqqNativeQzone(50001, native, () => true, { request: (async () => { calls++; return response; }) as unknown as typeof fetch });
    expect((await execute("send_qzone_msg", { content: "x", ugc_right: 1 }, signal()))?.status).toBe("unknown"); expect(calls).toBe(1);
  }
  const { native } = fixture(); let calls = 0;
  const notice = createIcqqNativeAnnouncementImage(50001, native, () => true, { request: (async () => { calls++; throw new Error("token-must-not-escape"); }) as unknown as typeof fetch });
  expect((await notice("_send_group_notice", { group_id: 50003, content: "x", image: "base64://" + png }, signal()))?.status).toBe("unknown"); expect(calls).toBe(1);
});

test("strict data wrapper parser never executes JavaScript and bounded response rejects oversized streams", async () => {
  expect(parseIcqqWebResponse('_preloadCallback({"code":0,"name":"literal name: \\\"safe\\\"","items":[{name:"user"}]});')).toEqual({ code: 0, name: 'literal name: "safe"', items: [{ name: "user" }] });
  expect(() => parseIcqqWebResponse('callback({"code":0}); globalThis.executed=true')).toThrow();
  expect(() => parseIcqqWebResponse('callback({"code":0,"value":(()=>{throw 1})()})')).toThrow();
  const { native } = fixture();
  const web = createIcqqWebSession(50001, native, () => true, { request: (async () => new Response(new Uint8Array(3 * 1024 * 1024 + 1))) as unknown as typeof fetch });
  const auth = await web.auth("qzone.qq.com", signal());
  await expect(web.call("qzoneList", auth, signal())).rejects.toThrow("icqq-web-unknown");
});

test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("actual SDK 1.13.8 cookie getter feeds isolated Qzone auth without invoking login or ticket network", async () => {
  const { createRequire } = await import("node:module");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const require = createRequire(new URL("../adapters/icqq/node_modules/@icqqjs/icqq/lib/index.js", import.meta.url));
  const sdk = require("./index.js"), metadata = require("../package.json"); expect(metadata.version).toBe("1.13.8");
  const directory = await mkdtemp(join(tmpdir(), "icqq-web-offline-"));
  const client = sdk.createClient({ data_dir: directory, log_level: "off", platform: 2 }); let tickets = 0;
  try {
    expect(client.isOnline()).toBe(false);
    Object.defineProperty(client, "uin", { value: 50001, configurable: true });
    client.sig.skey = Buffer.from("fake-skey"); client.pskey["qzone.qq.com"] = Buffer.from("fake-pskey");
    Object.defineProperty(client.webTickets, "getPSkey", { value: async (domain: string) => { expect(domain).toBe("qzone.qq.com"); tickets++; return []; } });
    const web = createIcqqWebSession(50001, client, () => true, { request: (async () => { throw new Error("no-web-request-in-auth-check"); }) as unknown as typeof fetch });
    const auth = await web.auth("qzone.qq.com", signal());
    expect(auth.cookie).toContain("uin=o0000050001"); expect(auth.cookie).toContain("p_skey=fake-pskey");
    expect(auth.gtk).toBe(icqqWebHash("fake-pskey")); expect(auth.legacyGtk).toBe(icqqWebHash("fake-skey")); expect(tickets).toBe(1);
  } finally { client.terminate(); await rm(directory, { recursive: true, force: true }); }
});

test("native runtime routes actual owner Qzone commands through bridge and trusted capability without a vendor alias", async () => {
  const { runIcqqNativeInstance } = await import("../lib/adapters/icqq-native-runtime.ts");
  const { OneBotGroups } = await import("../lib/adapters/onebot-groups.ts");
  const { createOwnerQzoneCommand } = await import("../lib/owner-qzone-command.ts");
  const { mkdtemp, rm } = await import("node:fs/promises"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "icqq-runtime-web-")), lifecycle = new AbortController();
  const { native: webNative } = fixture(); const webCalls: string[] = []; const outbound: unknown[][] = [];
  let owner = true, online = true, handled = 0, receive: ((value: unknown) => void) | undefined;
  const target = { sendMsg: async (parts: unknown[]) => { outbound.push(parts); return { message_id: "sent-" + outbound.length }; } };
  const native = { ...webNative, getFriendList: () => new Map([[50002, { user_id: 50002 }]]), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}), pickFriend: () => target, pickGroup: () => target,
    on: () => () => {} };
  const lease = { native, client: { uin: 50001, isOnline: () => online, on: (_event: string, callback: (value: unknown) => void) => { receive = callback; return () => { receive = undefined; }; } },
    offlineSignal: new AbortController().signal, close: async () => { online = false; } };
  const request = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname; webCalls.push(path);
    if (path.endsWith("msglist_v6")) return Response.json({ code: 0, total: 1, msglist: [{ tid: "old-post", content: "old", created_time: 123, cmtnum: 0, secret: 0 }] });
    if (path.endsWith("delete_v6")) return Response.json({ code: 0 });
    if (path.endsWith("publish_v6")) return Response.json({ code: 0, tid: "new-post", now: 456 });
    throw new Error("unexpected-web-route");
  }) as unknown as typeof fetch;
  const commands = createOwnerQzoneCommand(); const failures: unknown[] = [];
  const done = runIcqqNativeInstance({ account: "50001", instance: "fixture", factory: (async () => lease) as unknown as Parameters<typeof runIcqqNativeInstance>[0]["factory"] }, async event => {
    if (event.post_type !== "message") return;
    try {
      expect(await event[qzoneSession]?.supported(lifecycle.signal)).toBe(true);
      expect(await commands(event, lifecycle.signal, () => true)).toBe(true);
    } catch (error) { failures.push(error); }
    finally { handled++; }
  }, { signal: lifecycle.signal, messageIdDirectory: directory, groups: new OneBotGroups(),
    isMaster: () => owner, masterIds: () => [50002], groupWorkflowSignal: () => lifecycle.signal, webOptions: { request } });
  const waitFor = async (condition: () => boolean) => { for (let step = 0; step < 200 && !condition(); step++) await Bun.sleep(5); expect(condition()).toBe(true); };
  const send = async (text: string) => { const before = handled; receive!({ self_id: 50001, message_type: "private", sub_type: "friend", user_id: 50002,
    message_id: "command-" + before, sender: { user_id: 50002 }, message: [{ type: "text", text }] }); await waitFor(() => handled > before); };
  try {
    await waitFor(() => receive !== undefined);
    await send("#获取说说列表"); await send("#删除说说1"); await send("#发说说new text");
    expect(failures).toEqual([]);
    expect(webCalls.filter(path => path.endsWith("delete_v6"))).toHaveLength(1);
    expect(webCalls.filter(path => path.endsWith("publish_v6"))).toHaveLength(1);
    const before = webCalls.length; owner = false; await send("#发说说must not publish"); expect(webCalls).toHaveLength(before);
    expect(outbound.length).toBeGreaterThanOrEqual(4);
  } finally { lifecycle.abort(); await done; await rm(directory, { recursive: true, force: true }); }
});

test("actual bridge dispatches image announcement before the text-only SDK announcement handler", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const { native: webNative } = fixture(); const routes: string[] = [];
  const target = { sendMsg: async () => ({ message_id: "sent" }) };
  const native = { ...webNative, getFriendList: () => new Map(), getGroupList: () => new Map(), getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}), pickFriend: () => target, pickGroup: () => target };
  const request = (async (input: string | URL | Request) => { const path = new URL(String(input)).pathname; routes.push(path); return Response.json(path.endsWith("upload_img") ? { ec: 0, id: "notice-pic" } : { ec: 0 }); }) as unknown as typeof fetch;
  const bridge = createIcqqNativeBridge(50001, native, () => true, undefined, undefined, { request });
  expect(await bridge.execute("_send_group_notice", { group_id: "50003", content: "picture", image: "base64://" + png }, signal())).toEqual({ status: "ok", data: null });
  expect(routes).toEqual(["/cgi-bin/announce/upload_img", "/cgi-bin/announce/add_qun_notice"]);
});
