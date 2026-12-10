import { qqBotProfilePrincipal } from "./adapters/qqbot-profiles.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "./adapters/optional-protocol.ts";
import { matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "./scoped-business-identity.ts";

export interface ProtocolBusinessContext {
  readonly protocolMessage?: ProtocolIncomingMessage;
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly privateCredentialSignal?: AbortSignal;
  readonly calculationSignal?: AbortSignal;
}
export interface ProtocolBusinessSession {
  /** Opaque actor used only as a business cache key; never a QQ number. */
  readonly actor: string;
  readonly actorKey: string;
  readonly key: string;
  readonly sessionKey: string;
  readonly conversationKey: string;
  readonly messageId: string;
  readonly signal: AbortSignal;
  current(): boolean;
  verify(): Promise<void>;
}
const invalid = () => new DOMException("protocol-business-session-invalid", "AbortError");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 16384 && !/[\p{Cc}\p{Cf}]/u.test(value);
/** For public business only. Profile access still requires a host-issued scoped capability. */
export function protocolBusinessSession(context: ProtocolBusinessContext): ProtocolBusinessSession | undefined {
  const message = context.protocolMessage;
  if (!message || message.scope.adapter !== "qqbot" || !text(message.scope.instance) || !text(message.scope.account) ||
      !text(message.actor) || !text(message.messageId) || !text(message.conversation.id) ||
      !["private", "group", "channel", "temporary"].includes(message.conversation.kind)) return;
  const conversationKey = protocolConversationKey(message);
  const cap = context.profileOwner;
  if (cap !== undefined && (!matchesScopedBusinessIdentity(cap, message))) return;
  let actorKey: string;
  try { actorKey = "qqbot_" + qqBotProfilePrincipal(message); } catch { return; }
  const key = JSON.stringify([conversationKey, message.actor, cap?.authRevision ?? null]);
  const signal = AbortSignal.any([...(cap ? [cap.signal] : []), ...(context.privateCredentialSignal ? [context.privateCredentialSignal] : []),
    ...(context.calculationSignal ? [context.calculationSignal] : [])]);
  const actor = message.actor;
  const current = () => !signal.aborted && message.actor === actor && protocolConversationKey(message) === conversationKey && (!cap || matchesScopedBusinessIdentity(cap, message));
  const verify = async () => { if (!current()) throw invalid(); await cap?.verify(); if (!current()) throw invalid(); };
  return Object.freeze({actor:message.actor,actorKey,key,sessionKey:key,conversationKey,messageId:message.messageId,signal,current,verify});
}
export const resolveProtocolBusinessSession = protocolBusinessSession;
