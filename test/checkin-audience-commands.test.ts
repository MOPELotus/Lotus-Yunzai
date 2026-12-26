import { expect, test } from "bun:test";
import { checkinAudienceCommands } from "../lib/checkin-audience-commands.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";
import type { CheckinAudienceAccess, CheckinAudienceScope, createCheckinAudienceService } from "../lib/checkin-audience.ts";

type Service = ReturnType<typeof createCheckinAudienceService>;
function fixture() {
  const trace: unknown[] = [];
  const controller = new AbortController();
  let owner = true;
  const context = { message_type: "private", sub_type: "friend", self_id: 99, user_id: 42,
    isMaster: true, isBotMaster: () => owner, authorizeCheckinOwner: () => owner,
    normalizedMessage: "", reply: () => true, privateCredentialSignal: controller.signal } as const satisfies MessageFallbackContext;
  const service = {
    scope: async () => { trace.push("scope"); return { mode: "profiles" } as const; },
    setScope: async (scope: CheckinAudienceScope, access: CheckinAudienceAccess) => { trace.push(["set", scope, access.actor, access.administrator()]); return scope; },
    audit: async (qq: string, id: number | undefined, access: CheckinAudienceAccess) => {
      trace.push(["audit", qq, id, access.actor, access.session]);
      return { qq, rows: [{ qq, profileId: id ?? 1, status: "linked" as const }], token: undefined };
    },
    confirm: async (token: string, access: CheckinAudienceAccess) => { trace.push(["confirm", token, access.session]); return { token, count: 1, skipped: 0 }; },
    restore: async (token: string, access: CheckinAudienceAccess) => { trace.push(["restore", token, access.session]); return { count: 1, skipped: 0 }; },
  } as unknown as Service;
  const command = checkinAudienceCommands({ service, signal: controller.signal });
  const run = (message: string, changes: Partial<MessageFallbackContext> = {}) => command.fallback!(message, { ...context, ...changes, normalizedMessage: message });
  return { context, service, trace, run, revoke() { owner = false; }, controller };
}

test("scope commands require current host owner and normalize explicit group choices", async () => {
  const f = fixture();
  await f.run("#设置签到范围 群成员或好友 602，601 601");
  expect(f.trace).toEqual([["set", { mode: "either", groups: [602, 601] }, "42", true]]);
  f.trace.length = 0;
  await f.run("#设置签到范围 群成员");
  await f.run("#设置签到范围 档案 601");
  await f.run("#设置签到范围 群成员 99999999999999999");
  expect(f.trace).toEqual([]);
  f.revoke();
  await f.run("#签到范围");
  await f.run("#设置签到范围 好友");
  expect(f.trace).toEqual([]);
});

test("audit requires explicit owner selection, permits self and denies another owner without authority", async () => {
  const f = fixture();
  f.revoke();
  await f.run("#凭据体检 本人 2");
  expect(f.trace).toEqual([["audit", "42", 2, "42", JSON.stringify([undefined, 99, 42, "private", null])]]);
  f.trace.length = 0;
  await f.run("#凭据体检 123");
  await f.run("#凭据体检");
  await f.run("#凭据体检 全部");
  expect(f.trace).toEqual([]);
});

test("credential operations reject delegated, temporary, group and unbound contexts before reading profiles", async () => {
  const f = fixture();
  await f.run("#凭据体检 123", { isDelegated: true });
  await f.run("#凭据体检 123", { sub_type: "group" });
  await f.run("#凭据体检 123", { message_type: "group", group_id: 601, groupActivitySignal: f.controller.signal });
  await f.run("#凭据体检 123", { privateCredentialSignal: undefined });
  await f.run("#凭据体检 123", { user_id: undefined });
  expect(f.trace).toEqual([]);
});

test("confirm and restore forward only bounded tokens and keep adapter bot and user in their session", async () => {
  const f = fixture(), token = "a".repeat(32);
  await f.run(`#确认清理凭据 ${token}`);
  await f.run(`#撤销凭据清理 ${token}`, { adapter: "milky", self_id: 100 });
  expect(f.trace).toEqual([["confirm", token, JSON.stringify([undefined, 99, 42, "private", null])],
    ["restore", token, JSON.stringify(["milky", 100, 42, "private", null])]]);
  f.trace.length = 0;
  await f.run("#确认清理凭据 ../credentials");
  await f.run(`#确认清理凭据 ${token} extra`);
  expect(f.trace).toEqual([]);
});

test("an overlapping operation is refused while the original session retains dynamic authority", async () => {
  const f = fixture(), entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let access: CheckinAudienceAccess | undefined;
  f.service.audit = async (qq, _id, value) => { access = value; entered.resolve(); await finish.promise; return { qq, rows: [], token: undefined }; };
  const pending = f.run("#凭据体检 123");
  await entered.promise;
  expect(access!.administrator()).toBe(true);
  f.revoke();
  expect(access!.administrator()).toBe(false);
  await f.run("#凭据体检 本人");
  expect(f.trace).toEqual([]);
  finish.resolve();
  await pending;
});
