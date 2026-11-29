import { expect, test } from "bun:test";
import { AsyncResource } from "node:async_hooks";
import { collectPanelCaptcha, recordPanelRefresh, withPanelCacheNotifications, deliverPanelNotification,
  panelNotificationMessages, type PanelNotificationRecipient } from "../lib/panel-cache-notifications.ts";
import type { CheckinNotifyTransport } from "../lib/checkin-notify.ts";
import { captchaManualAllowed, withCaptchaInteraction } from "../packages/hoyo-client/captcha.ts";

const signal = () => new AbortController().signal;
const context = (qq: number, profileId: number) => ({ qq: String(qq), profileId });
const make = (count = 1): PanelNotificationRecipient => ({ qq: 42, game: "sr", taskId: "task", startedAt: 1, endedAt: 2,
  profiles: Array.from({ length: count }, (_, i) => ({ profileId: i + 1, refreshed: 1, failed: 0, busy: 0, skipped: 0,
    automatic: 1, accepted: 1, rejected: 0 })) });
const transport = (forward: NonNullable<CheckinNotifyTransport["sendForward"]>, plain: CheckinNotifyTransport["sendPrivate"]): CheckinNotifyTransport => ({
  isFriend: async () => true, isGroupMember: async () => false, sendPrivate: plain, sendGroup: async () => "rejected", sendForward: forward,
});

test("a batch groups only by recipient, sorts all profiles, and separates verification from refresh", async () => {
  const delivered: PanelNotificationRecipient[] = [];
  await withPanelCacheNotifications("gs", "one", signal(), async () => {
    recordPanelRefresh("42", 4, "skipped");
    collectPanelCaptcha(context(42, 2), { type: "automatic" });
    collectPanelCaptcha(context(42, 2), { type: "accepted" });
    recordPanelRefresh("42", 2, "failed");
    collectPanelCaptcha(context(42, 1), { type: "automatic" });
    recordPanelRefresh("42", 1, "busy");
    collectPanelCaptcha(context(43, 3), { type: "automatic" });
    collectPanelCaptcha(context(43, 3), { type: "accepted" });
    recordPanelRefresh("43", 3, "refreshed");
    recordPanelRefresh("44", 9, "skipped");
  }, async value => { delivered.push(value); });
  expect(delivered.map(x => x.qq).sort()).toEqual([42, 43]);
  expect(delivered[0]!.profiles.map(x => x.profileId)).toEqual([1, 2, 4]);
  expect(delivered[1]!.profiles.map(x => x.profileId)).toEqual([3]);
  expect(delivered[0]!.profiles[1]!.accepted).toBe(1);
  expect(delivered[0]!.profiles[1]!.refreshed).toBe(0);
  expect(delivered[0]!.profiles[1]!.failed).toBe(1);
  expect(delivered[0]!.profiles[0]!.busy).toBe(1);
  const messages = panelNotificationMessages(delivered[0]!);
  expect(messages.batches).toHaveLength(1);
  expect(messages.batches[0]).toHaveLength(4);
  expect(messages.batches[0]![2]).toContain("1");
});

test("manual links and foreground notices do not enter automatic batches", async () => {
  expect(collectPanelCaptcha(context(42, 1), { type: "automatic" })).toBe(false);
  let sends = 0;
  await withPanelCacheNotifications("sr", "two", signal(), async () => {
    expect(collectPanelCaptcha(context(42, 1), { type: "manual", link: "https://private.invalid/token", expiresAt: 123 })).toBe(false);
    recordPanelRefresh("42", 1, "refreshed");
  }, async () => { sends++; });
  expect(sends).toBe(0);
});

test("a solver failed event caused by typed local capacity exhaustion stays unfinished, not rejected", async () => {
  let captured!: PanelNotificationRecipient;
  await withPanelCacheNotifications("sr", "busy", signal(), async () => {
    collectPanelCaptcha(context(42, 1), { type: "automatic" });
    collectPanelCaptcha(context(42, 1), { type: "failed" });
    recordPanelRefresh("42", 1, "busy");
  }, async row => { captured = row; });
  expect(captured.profiles[0]!.rejected).toBe(0);
  expect(captured.profiles[0]!.accepted).toBe(0);
  expect(captured.profiles[0]!.busy).toBe(1);
});

test("collecting automatic notices cannot enable manual verification in a scheduled task", async () => {
  await withPanelCacheNotifications("sr", "background", signal(), async () => {
    await withCaptchaInteraction(() => false, async () => {
      expect(collectPanelCaptcha(context(42, 1), { type: "automatic" })).toBe(true);
      expect(captchaManualAllowed(true)).toBe(false);
    });
  }, async () => {});
});

test("a cancelled batch is cleared, late callbacks are suppressed, and another batch starts empty", async () => {
  const abort = new AbortController();
  let late!: () => boolean;
  let sends = 0;
  await withPanelCacheNotifications("zzz", "cancelled", abort.signal, async () => {
    collectPanelCaptcha(context(42, 1), { type: "automatic" });
    const resource = new AsyncResource("late-panel-test");
    late = () => resource.runInAsyncScope(() => collectPanelCaptcha(context(42, 1), { type: "accepted" }));
    abort.abort();
  }, async () => { sends++; });
  expect(late()).toBe(true);
  await withPanelCacheNotifications("zzz", "new", signal(), async () => {}, async () => { sends++; });
  expect(sends).toBe(0);
});

test("unfinished work is kept distinct when the batch throws", async () => {
  const error = new Error("fixture-secret-token-must-not-be-in-chat");
  let captured!: PanelNotificationRecipient;
  await expect(withPanelCacheNotifications("sr", "broken", signal(), async () => {
    collectPanelCaptcha(context(42, 1), { type: "automatic" });
    throw error;
  }, async row => { captured = row; })).rejects.toBe(error);
  const text = JSON.stringify(panelNotificationMessages(captured));
  expect(text).not.toContain("fixture-secret-token");
  expect(captured.profiles[0]!.refreshed).toBe(0);
  expect(text).toContain("1");
});

test("large summaries use the established 100-node forwarding budget", () => {
  const result = panelNotificationMessages(make(255));
  expect(result.batches.map(page => page.length)).toEqual([100, 100, 58]);
  expect(result.fallback.length).toBeLessThan(2000);
});

test.each(["unknown", "throw"])("uncertain forward %s never retries or downgrades", async outcome => {
  let forwards = 0, plains = 0;
  const sender = transport(async () => { forwards++; if (outcome === "throw") throw Error("timeout"); return "unknown"; }, async () => { plains++; return "confirmed"; });
  await deliverPanelNotification(make(255), [sender, sender], signal(), () => true);
  expect(forwards).toBe(1); expect(plains).toBe(0);
});

test("explicit rejection downgrades once, while cancellation prevents further sends", async () => {
  let forwards = 0, plains = 0;
  const sender = transport(async target => { expect(target).toEqual({ userId: 42 }); forwards++; return "rejected"; }, async (qq, body) => {
    expect(qq).toBe(42); expect(typeof body).toBe("string"); plains++; return "confirmed";
  });
  await deliverPanelNotification(make(255), [sender], signal(), () => true);
  expect(forwards).toBe(1); expect(plains).toBe(1);
  const abort = new AbortController();
  const cancelling = transport(async () => { abort.abort(); return "rejected"; }, sender.sendPrivate);
  await deliverPanelNotification(make(), [cancelling], abort.signal, () => true);
  expect(plains).toBe(1);
});
