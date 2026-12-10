import { expect, test } from "bun:test";
import { createRuntimeStatus } from "../lib/runtime-status.ts";
import { protocolCountScopes } from "../lib/protocol-message-counts.ts";
import { protocolConversationKey } from "../lib/adapters/optional-protocol.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { createProfileStore } from "@lotus-yunzai/account";
import type { CommandContext } from "../lib/commands.ts";

const message = { scope: { adapter: "qqbot", instance: "bot", account: "app" }, conversation: { kind: "group" as const, id: "room" },
  actor: "opaque-user", messageId: "request", parts: [] };
const context = { protocolMessage: message, message_type: "group", isMaster: false, isBotMaster: () => false } as CommandContext;

test("actual runtime status supports unbound QQBot with distinct conversation counters and no numeric account lookup", async () => {
  let numeric = 0, redis = 0;
  const status = createRuntimeStatus({ accounts: () => [{ id: 99, adapter: "onebot", seconds: 30 }],
    async readCounts() { numeric++; throw new Error("numeric counters forbidden"); },
    async readProtocolCounts(kind, scope, bucket) {
      expect(scope).toBe(protocolCountScopes(message)!.group!); expect(bucket).toBe("total");
      return kind === "msg" ? { send: "3", receive: "7" } : { send: "2", receive: "1" };
    }, countImages: true, loadedNames: () => ["@lotus-yunzai/system", "synthetic.ts"],
    async readRedisStatus() { redis++; return "redis_version:8.1.1\nused_memory:10\n"; },
  });
  const snapshot = await status(context, true);
  expect(snapshot).toMatchObject({ accounts: [{ name: "QQBot", adapter: "qqbot", uptimeScope: "host", sent: "3", received: "7", images: "2" }], pluginCount: 1, scriptCount: 1 });
  expect(snapshot?.accounts).toHaveLength(1); expect(numeric).toBe(0); expect(redis).toBe(0); expect(snapshot?.redis).toBeUndefined();
});

test("runtime status rejects cap replay under another protocol actor and restricts detailed Redis to explicit authority", async () => {
  const principal = "a".repeat(64), storageOwnerKey = `qqbot_${principal}`;
  const cap = issueScopedBusinessIdentity({ realmKey: "b".repeat(64), principal, storageOwnerKey, authRevision: "v1", protocolActor: message.actor,
    conversationKey: protocolConversationKey(message), store: createProfileStore("/var/tmp/runtime-qqbot-fixture-unused"), dataRoot: "/var/tmp/runtime-qqbot-fixture-unused",
    signal: new AbortController().signal, current: () => true, permissions: ["host-maintenance"] });
  let reads = 0;
  const status = createRuntimeStatus({ accounts: () => [], readCounts: async () => ({ send: "0", receive: "0" }), countImages: false,
    loadedNames: () => [], async readRedisStatus() { reads++; return "redis_version:8.1.1\nused_memory:10\n"; } });
  expect(await status({ ...context, profileOwner: cap, protocolMessage: { ...message, actor: "other" } }, true)).toBeUndefined();
  expect(reads).toBe(0);
  expect((await status({ ...context, profileOwner: cap }, true))?.redis?.version).toBe("8.1.1");
  expect(reads).toBe(1);
  cap.abort(); expect(await status({ ...context, profileOwner: cap }, true)).toBeUndefined();
});
