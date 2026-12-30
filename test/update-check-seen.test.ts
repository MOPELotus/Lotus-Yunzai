import { expect, test } from "bun:test";
import { createUpdateCheckCommand } from "../lib/update-check-command.ts";
import type { MessageEvent } from "../lib/messages.ts";

test("manual update checks mark only a successfully delivered, nonaborted result as seen", async () => {
  const result = { branch: "main", current: "a".repeat(40), candidate: "b".repeat(40), behind: 1, dirty: false };
  let seen = 0, replies = 0, failReply = false;
  const event: MessageEvent = { msg: "#检查更新", raw_message: "#检查更新", message: [], isMaster: true,
    message_type: "terminal", post_type: "message", isGroup: false, isPrivate: false,
    async reply() { replies++; if (failReply && replies % 2 === 0) throw Error("delivery failed"); return true; } };
  const active = new AbortController();
  const command = createUpdateCheckCommand(async () => result, received => { expect(received).toBe(result); seen++; });
  await command(event, active.signal);
  expect(seen).toBe(1);
  failReply = true;
  await expect(command(event, active.signal)).rejects.toThrow("delivery failed");
  expect(seen).toBe(1);
  await createUpdateCheckCommand(async () => { throw Error("lookup failed"); }, () => { seen++; })({ ...event, reply: async () => true }, active.signal);
  expect(seen).toBe(1);
  await createUpdateCheckCommand(async () => undefined, () => { seen++; })({ ...event, reply: async () => true }, active.signal);
  expect(seen).toBe(1);
  await createUpdateCheckCommand(async () => result, () => { seen++; })({ ...event, reply: async () => false }, active.signal);
  expect(seen).toBe(1);
  await createUpdateCheckCommand(async () => result, () => { seen++; })({ ...event, reply: async () => { active.abort(); return true; } }, active.signal);
  expect(seen).toBe(1);
});
