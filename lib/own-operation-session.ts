import { isScopedBusinessIdentity, type ScopedBusinessIdentity } from "./scoped-business-identity.ts";
/** A current, original sender session for operations on that sender's own account. */
export interface OwnOperationContext {
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly message_type?: string;
  readonly sub_type?: string;
  readonly user_id?: number;
  readonly self_id?: number;
  readonly group_id?: number;
  readonly message_id?: string | number;
  readonly adapter?: string;
  readonly sender?: { readonly user_id?: number | string };
  readonly isDelegated?: boolean;
  readonly privateCredentialSignal?: AbortSignal;
  readonly groupActivitySignal?: AbortSignal;
}
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export function ownOperationSession(context: OwnOperationContext) {
  const { user_id: user, self_id: bot, group_id: group, sender } = context;
  if (context.isDelegated || !positive(user) || !positive(bot) || user === bot ||
      (sender?.user_id !== undefined && String(sender.user_id) !== String(user))) return;
  const inGroup = context.message_type === "group";
  if (inGroup ? !positive(group) || context.sub_type === "anonymous" || context.message_id === undefined
    : context.message_type !== "private" || group !== undefined || (context.sub_type !== undefined && context.sub_type !== "friend")) return;
  const signal = inGroup ? context.groupActivitySignal : context.privateCredentialSignal;
  if (!signal || signal.aborted) return;
  return { user, bot, signal, group: inGroup ? group : undefined,
    scope: `${context.adapter ?? "onebot"}:${bot}:${inGroup ? `group:${group}:` : ""}${user}` };
}


/** Account operations may use an authenticated opaque principal without gaining QQ transport powers. */
export function ownBusinessOperationSession(context: OwnOperationContext) {
  if (context.profileOwner !== undefined) {
    const identity = context.profileOwner;
    if (context.isDelegated || !isScopedBusinessIdentity(identity) || !identity.current() ||
        (context.message_type !== "private" && context.message_type !== "group")) return;
    return { kind: "qqbot" as const, owner: identity.owner, user: identity.owner, signal: identity.signal,
      scope: `${identity.realmKey}:${identity.conversationKey}:${identity.owner}`,
      current: identity.current, verify: identity.verify };
  }
  const session = ownOperationSession(context);
  if (!session) return;
  const current = () => !session.signal.aborted;
  return { kind: "qq" as const, owner: String(session.user), user: String(session.user), signal: session.signal,
    scope: session.scope, current, verify: async () => { session.signal.throwIfAborted(); } };
}
