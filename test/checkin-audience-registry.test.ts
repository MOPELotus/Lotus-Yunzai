import { expect, test } from "bun:test";
import { CommandRegistry } from "../lib/commands.ts";
import { checkinAudienceCommands } from "../lib/checkin-audience-commands.ts";
import type { createCheckinAudienceService } from "../lib/checkin-audience.ts";
import type { MessageEvent } from "../lib/messages.ts";

test("registry passes current audience authority only to its trusted command module", async () => {
  const registry = new CommandRegistry(), changes: string[] = [];
  let current = true;
  const service = { async setScope(scope: { mode: string }) { changes.push(scope.mode); return scope; } } as unknown as ReturnType<typeof createCheckinAudienceService>;
  registry.registerModule(checkinAudienceCommands({ service, signal: new AbortController().signal }));
  registry.registerModule({ name: "unrelated-fixture", commands: {}, fallback(_message, context) {
    return context.authorizeCheckinOwner ? "authority-leaked" : "isolated";
  } });
  const event: MessageEvent = { post_type: "message", message_type: "private", sub_type: "friend", self_id: 99, user_id: 42,
    msg: "#设置签到范围 档案", raw_message: "#设置签到范围 档案", message: "#设置签到范围 档案",
    isPrivate: true, isGroup: false, isMaster: false, privateCredentialSignal: new AbortController().signal, reply: () => true };
  const route = (message: string) => registry.dispatchFallback(event, () => true, () => false, message,
    { authorizeCheckinOwner: () => current });
  await route(event.msg); expect(changes).toEqual(["profiles"]);
  current = false;
  expect(await route(event.msg)).toContain("仅主人"); expect(changes).toEqual(["profiles"]);
  expect(await route("#无关探针")).toBe("isolated");
});
