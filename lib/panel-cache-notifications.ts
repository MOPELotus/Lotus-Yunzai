import { AsyncLocalStorage } from "node:async_hooks";
import { MAX_PROFILE_ID } from "@lotus-yunzai/account";
import type { CaptchaEvent } from "@lotus-yunzai/hoyo-client";
import type { CheckinNotifyTransport } from "./checkin-notify.ts";
import { createTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTranslator("core", messageCatalog.messages);

type Game = "gs" | "sr" | "zzz";
export type PanelRefreshOutcome = "refreshed" | "failed" | "busy" | "skipped";
interface Counts { refreshed: number; failed: number; busy: number; skipped: number }
export interface PanelNotificationProfile extends Counts {
  profileId: number; automatic: number; accepted: number; rejected: number;
}
export interface PanelNotificationRecipient {
  qq: number; game: Game; startedAt: number; endedAt: number; taskId: string;
  profiles: readonly PanelNotificationProfile[];
}
interface Batch {
  taskId: string; game: Game; startedAt: number; closed: boolean;
  users: Map<number, { touched: boolean; profiles: Map<number, PanelNotificationProfile>; lastCaptcha: Map<number, CaptchaEvent["type"]> }>;
}
const batches = new AsyncLocalStorage<Batch>();

function profile(qq: string, profileId: number) {
  const batch = batches.getStore(), userId = Number(qq);
  if (!batch || batch.closed || !Number.isSafeInteger(userId) || userId < 1 || String(userId) !== qq ||
      !Number.isSafeInteger(profileId) || profileId < 1 || profileId > MAX_PROFILE_ID) return;
  let user = batch.users.get(userId);
  if (!user) batch.users.set(userId, user = { touched: false, profiles: new Map(), lastCaptcha: new Map() });
  let value = user.profiles.get(profileId);
  if (!value) user.profiles.set(profileId, value = { profileId, automatic: 0, accepted: 0, rejected: 0,
    refreshed: 0, failed: 0, busy: 0, skipped: 0 });
  return { user, value };
}

/** Only a live panel batch can absorb automatic notices. Manual links remain immediate. */
export function collectPanelCaptcha(context: { qq: string; profileId: number }, event: CaptchaEvent) {
  if (event.type === "manual") return false;
  if (batches.getStore()?.closed) return true;
  const entry = profile(context.qq, context.profileId);
  if (!entry) return false;
  entry.user.touched = true;
  entry.user.lastCaptcha.set(context.profileId, event.type);
  if (event.type === "automatic") entry.value.automatic++;
  else if (event.type === "accepted") entry.value.accepted++;
  else if (event.type === "failed") entry.value.rejected++;
  return true;
}

export function recordPanelRefresh(qq: string, profileId: number, outcome: PanelRefreshOutcome) {
  const entry = profile(qq, profileId);
  if (!entry) return;
  entry.value[outcome]++;
  // The solver's generic failed event also covers queue exhaustion. Its typed
  // business outcome distinguishes that unfinished verification from rejection.
  if (outcome === "busy" && entry.user.lastCaptcha.get(profileId) === "failed") {
    entry.value.rejected = Math.max(0, entry.value.rejected - 1);
    entry.user.lastCaptcha.delete(profileId);
  }
}

export async function withPanelCacheNotifications<T>(game: Game, taskId: string, signal: AbortSignal,
  run: () => Promise<T>, deliver: (recipient: PanelNotificationRecipient) => Promise<void>) {
  const batch: Batch = { game, taskId, startedAt: Date.now(), closed: false, users: new Map() };
  return batches.run(batch, async () => {
    try { return await run(); }
    finally {
      batch.closed = true;
      const endedAt = Date.now();
      try {
        for (const [qq, user] of batch.users) {
          if (signal.aborted) break;
          if (!user.touched) continue;
          await deliver({ qq, game, taskId, startedAt: batch.startedAt, endedAt,
            profiles: [...user.profiles.values()].sort((a, b) => a.profileId - b.profileId) }).catch(() => {});
        }
      } finally { batch.users.clear(); }
    }
  });
}

const emptyCounts = (): Counts => ({ refreshed: 0, failed: 0, busy: 0, skipped: 0 });
const finished = (row: Counts) => row.refreshed + row.failed + row.busy + row.skipped;
const displayTime = (stamp: number) => new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
}).format(stamp);

export function panelNotificationMessages(recipient: PanelNotificationRecipient) {
  const { profiles } = recipient;
  const game = $t(`lib.panel-cache-notifications.game-${recipient.game}`);
  const totals = profiles.reduce((sum, row) => ({ refreshed: sum.refreshed + row.refreshed, failed: sum.failed + row.failed,
    busy: sum.busy + row.busy, skipped: sum.skipped + row.skipped }), emptyCounts());
  const counts = $t("lib.panel-cache-notifications.counts", { profiles: profiles.length, ...totals,
    unfinished: profiles.filter(row => !finished(row)).length });
  const period = $t("lib.panel-cache-notifications.period", { start: displayTime(recipient.startedAt), end: displayTime(recipient.endedAt) });
  // Keep the existing 99-content-node budget used by gacha-image-reply, plus one heading.
  const perPage = 99, pages = Math.ceil(profiles.length / perPage);
  const heading = (page: number) => [$t("lib.panel-cache-notifications.heading", { game, page, pages }), period, counts].join("\n");
  const nodes = profiles.map(row => [
    $t("lib.panel-cache-notifications.profile", { profileId: row.profileId }),
    ...(row.automatic || row.accepted || row.rejected ? [$t("lib.panel-cache-notifications.captcha", {
      accepted: row.accepted, failed: row.rejected, pending: Math.max(0, row.automatic - row.accepted - row.rejected),
    })] : []),
    finished(row) ? $t("lib.panel-cache-notifications.panel", { ...row }) : $t("lib.panel-cache-notifications.unfinished"),
  ].join("\n"));
  const batches: string[][] = [];
  for (let offset = 0; offset < nodes.length; offset += perPage) batches.push([heading(offset / perPage + 1), ...nodes.slice(offset, offset + perPage)]);
  return { batches, fallback: [heading(1), $t("lib.panel-cache-notifications.profiles", { profiles: profiles.map(row => row.profileId).join("、") })].join("\n") };
}

export async function deliverPanelNotification(recipient: PanelNotificationRecipient, transports: readonly CheckinNotifyTransport[],
  signal: AbortSignal, active: () => boolean) {
  const current = () => !signal.aborted && active();
  const messages = panelNotificationMessages(recipient);
  for (const transport of transports) {
    if (!current()) return;
    let friend: boolean | undefined;
    try { friend = await transport.friendship?.(recipient.qq) ?? await transport.isFriend(recipient.qq); } catch { continue; }
    if (!friend || !current()) continue;
    for (const nodes of messages.batches) {
      if (!current()) return;
      let result: "confirmed" | "rejected" | "unknown";
      try { result = transport.sendForward ? await transport.sendForward({ userId: recipient.qq }, nodes) : "rejected"; }
      catch { return; }
      if (!current() || result === "unknown") return;
      if (result === "rejected") {
        if (current()) await transport.sendPrivate(recipient.qq, messages.fallback).catch(() => {});
        return;
      }
    }
    return;
  }
}
