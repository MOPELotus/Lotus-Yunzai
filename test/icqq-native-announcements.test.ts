import { expect, test } from "bun:test";
import { createIcqqNativeAnnouncements } from "../lib/adapters/icqq-native-announcements.ts";
import { OneBotCalls, type Send } from "../lib/adapters/onebot-calls.ts";
const signal = () => new AbortController().signal;

test("announcements list normalized strict IDs and text; mutations call only single-channel methods", async () => {
  const writes: unknown[][] = []; const target = { announcement: {
    list: async () => [{ fid: "id1", msg: { text: "notice" } }, { is_join_instruction: true, fid: "instruction", msg: { text: "rules" } }],
    add: async () => { throw new Error("retry-wrapper-must-not-run"); },
    addNt: async (content: string) => { writes.push(["addNt", content]); return true; },
    delete: async (fid: string) => { writes.push(["delete", fid]); return true; },
  } };
  const execute = createIcqqNativeAnnouncements(123, { uin: 123, pickGroup: group => { expect(group).toBe(456); return target; } }, () => true);
  expect(await execute("_get_group_notice", { group_id: "456" }, signal())).toEqual({ status: "ok", data: [{ group_id: 456, notice_id: "id1", message: { text: "notice" } }] });
  expect(await execute("_send_group_notice", { group_id: "456", content: "hello", pinned: 0, type: 1 }, signal())).toEqual({ status: "ok", data: null });
  expect(await execute("_del_group_notice", { group_id: "456", notice_id: "id1" }, signal())).toEqual({ status: "ok", data: null });
  expect(writes).toEqual([["addNt", "hello"], ["delete", "id1"]]);
});

test("unsupported images, absent pinned-version method and malformed lists are rejected without speculative fallback", async () => {
  let writes = 0;
  const announcement = { list: async () => [{ fid: "id", msg: { text: "a" } }, { fid: "id", msg: { text: "b" } }],
    add: async () => { writes++; return true; } };
  const execute = createIcqqNativeAnnouncements(123, { uin: 123, pickGroup: () => ({ announcement }) }, () => true);
  expect((await execute("_send_group_notice", { group_id: 456, content: "text", image: "base64://image" }, signal()))?.status).toBe("failed");
  expect((await execute("_send_group_notice", { group_id: 456, content: "text" }, signal()))?.status).toBe("failed");
  expect((await execute("_get_group_notice", { group_id: 456 }, signal()))?.status).toBe("unknown");
  expect(writes).toBe(0);
});

test("native announcement capability reaches shared host list/publish/delete without fake version info", async () => {
  const writes: string[] = [];
  const execute = createIcqqNativeAnnouncements(123, { uin: 123, pickGroup: () => ({ announcement: {
    list: async () => [{ fid: "id", msg: { text: "hello" } }], addNt: async () => { writes.push("add"); return true; }, delete: async () => { writes.push("delete"); return true; },
  } }) }, () => true);
  const calls = new OneBotCalls({ groupAnnouncements: true });
  const actions: string[] = [];
  const send: Send = frame => { actions.push(frame.action); void execute(frame.action, frame.params as Record<string, unknown>, signal()).then(result => {
    calls.receive({ ...(result ?? { status: "failed", retcode: 1404 }), echo: frame.echo, retcode: result?.status === "ok" ? 0 : 1404 });
  }); return true; };
  try {
    expect(await calls.listGroupAnnouncements(send, 456, signal())).toEqual([{ id: "id", text: "hello" }]);
    expect(await calls.publishGroupAnnouncement(send, 456, "new", undefined, signal())).toBe("confirmed");
    expect(await calls.deleteGroupAnnouncement(send, 456, "id", signal())).toBe("confirmed");
    expect(actions).toEqual(["_get_group_notice", "_send_group_notice", "_del_group_notice"]);
    expect(writes).toEqual(["add", "delete"]);
  } finally { calls.close(); }
});

test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("actual installed SDK addNt issues exactly one mocked POST on success or network failure", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../adapters/icqq/node_modules/@icqqjs/icqq/lib/group/announce.js", import.meta.url));
  const { GroupAnnounce } = require("./announce.js");
  const axios = require("axios");
  const saved = axios.defaults.adapter;
  const posts: unknown[] = []; let networkFailure = false;
  const owner = { uin: 123, sessionGeneration: 1, webTickets: { getGroupWebSession: async () => ({ params: { bkn: 1 }, headers: { Cookie: "synthetic-only" } }) } };
  const announcement = new GroupAnnounce(owner, 456);
  const execute = createIcqqNativeAnnouncements(123, { uin: 123, pickGroup: () => ({ announcement }) }, () => true);
  axios.defaults.adapter = async (config: { url: string; method: string; data: string }) => {
    posts.push({ url: config.url, method: config.method, form: config.data });
    if (networkFailure) throw Object.assign(new Error("synthetic-timeout"), { code: "ETIMEDOUT" });
    return { status: 200, statusText: "OK", headers: {}, config, data: { ec: 0 } };
  };
  try {
    expect((await execute("_send_group_notice", { group_id: 456, content: "one" }, signal()))?.status).toBe("ok");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ url: "https://web.qun.qq.com/cgi-bin/announce/add_qun_notice", method: "post" });
    expect(String((posts[0] as { form: string }).form)).toContain("qid=456");
    networkFailure = true;
    expect((await execute("_send_group_notice", { group_id: 456, content: "two" }, signal()))?.status).toBe("unknown");
    expect(posts).toHaveLength(2);
  } finally { axios.defaults.adapter = saved; }
});
