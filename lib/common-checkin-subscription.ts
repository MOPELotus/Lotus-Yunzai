import { createTranslator } from "../packages/i18n/index.ts";
import commonMessageCatalog from "../i18n/zh-CN.json";
const $t = createTranslator("core", commonMessageCatalog.messages);
import type { createProfileStore } from "@lotus-yunzai/account";
import type { CommandContext } from "./commands.ts";
import type { ProtocolBusinessDelivery } from "./protocol-business-tasks.ts";
import { isScopedBusinessIdentity } from "./scoped-business-identity.ts";

export const commonCheckinRegistrationHint = $t("lib.common-checkin-subscription.registration-hint");
export const commonCheckinSubscriptionUnavailable = $t("lib.common-checkin-subscription.unavailable");
type SubscriptionContext = Pick<CommandContext, "profileOwner" | "isDelegated"> & {
  readonly protocolDelivery?: ProtocolBusinessDelivery;
};

/** Numeric adapters retain the host scheduler; opaque adapters need a durable target first. */
export async function ensureCommonCheckinSubscription(context: SubscriptionContext): Promise<boolean> {
  if (context.profileOwner === undefined) return true;
  const scope = context.profileOwner, delivery = context.protocolDelivery;
  if (context.isDelegated || !isScopedBusinessIdentity(scope) || !scope.current() || !delivery?.available) return false;
  try {
    const accepted = await delivery.subscribe({ key: "common-checkin", scope: "principal", type: "qqbot-common-checkin", intervalMs: 60_000, payload: { version: 1 } });
    return accepted && scope.current();
  } catch { return false; }
}

/** Never remove a shared scheduler subscription while another profile remains enabled. */
export async function reconcileCommonCheckinSubscription(context: SubscriptionContext,
  profiles: Pick<ReturnType<typeof createProfileStore>, "listCheckinProfiles">): Promise<void> {
  const scope = context.profileOwner;
  if (!scope || !isScopedBusinessIdentity(scope) || !scope.current() || context.isDelegated) return;
  const targets = await profiles.listCheckinProfiles(new Set([scope.owner]));
  await scope.verify();
  if (!targets.some(target => target.enabled)) await context.protocolDelivery?.unsubscribe("common-checkin", "principal");
}
