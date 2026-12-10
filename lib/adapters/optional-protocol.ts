import type { QqBotTargetReadOperation } from "../../adapters/qqbot/protocol.ts";
import type { QqBotModerationPolicy, QqBotModerationPolicyOptions, QqBotModerationGrant, QqBotModerationActionOptions, QqBotModerationReadOptions } from "../../adapters/qqbot/moderation-grants.ts";
import type { QqBotGuildDiscoveryResult } from "../../adapters/qqbot/guild-discovery.ts";
import type { QqBotGuildMuteGrant, QqBotGuildMuteOptions } from "../../adapters/qqbot/guild-mute-grants.ts";
import type { QqBotScopeOperation, QqBotScopeOperationResult } from "../../adapters/qqbot/scope-operations.ts";
export interface ProtocolScope {
  /** The registered adapter and local endpoint label, independent of any remote IDs. */
  readonly adapter: string;
  readonly instance: string;
  readonly platform?: string;
  readonly account: string;
}

export interface ProtocolConversation {
  readonly kind: "private" | "group" | "channel" | "temporary";
  readonly id: string;
  readonly parentId?: string;
  readonly transportKind?: string;
}

export type ProtocolMessagePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "mention"; readonly id: string }
  | { readonly type: "image" | "audio" | "video" | "file"; readonly id: string; readonly name?: string };

export interface ProtocolActorProfile { readonly avatar?: string; readonly username?: string; readonly bot?: boolean }
export type ProtocolReadActorProfileResult = { readonly status:"ok"; readonly actorProfile:ProtocolActorProfile } | { readonly status:"unsupported"|"rejected"|"unknown"; readonly code?:number };
export type ProtocolReadMessageResult = { readonly status:"ok"; readonly message:ProtocolIncomingMessage } | { readonly status:"unsupported"|"rejected"|"unknown" };

export interface ProtocolIncomingMessage {
  readonly actorProfile?: ProtocolActorProfile;
  readonly scope: ProtocolScope;
  readonly conversation: ProtocolConversation;
  readonly actor: string;
  readonly messageId: string;
  readonly parts: readonly ProtocolMessagePart[];
  readonly replyTo?: string;
}

export interface ProtocolButton {
  readonly id: string;
  readonly label: string;
  readonly visitedLabel?: string;
  readonly style?: 0 | 1 | 3 | 4;
  readonly groupId?: string;
  readonly action: {
    readonly type: "url" | "callback" | "command";
    readonly data: string;
    readonly permission?: { readonly type: "all" | "admin" | "users" | "roles"; readonly ids?: readonly string[] };
    readonly anchor?: 1;
    readonly confirmation?: { readonly content: string; readonly confirmText?: string; readonly cancelText?: string };
    readonly enter?: boolean;
    readonly reply?: boolean;
  };
}
export type ProtocolRichReplyPart =
  | {readonly type:"face"; readonly id:string}
  | {readonly type:"ark"|"embed"; readonly data:Readonly<Record<string,unknown>>}
  | {readonly type:"node"; readonly messages:readonly (readonly ProtocolReplyPart[])[]}
  | {readonly type:"raw"; readonly parts:readonly ProtocolReplyPart[]}
  | { readonly type: "link-card"; readonly title: string; readonly description: string; readonly url: string; readonly imageUrl: string }
  | { readonly type: "markdown"; readonly content: string }
  | { readonly type: "markdown"; readonly templateId: string; readonly params: readonly { readonly key: string; readonly values: readonly string[] }[] }
  | { readonly type: "keyboard"; readonly id: string }
  | { readonly type: "keyboard"; readonly rows: readonly { readonly buttons: readonly ProtocolButton[] }[] };
export type ProtocolRecallResult = "confirmed" | "rejected" | "unknown" | "unsupported";
export interface ProtocolBatchReceipt {
  readonly status: "complete" | "partial" | "rejected" | "unknown" | "unsupported";
  readonly receipts: readonly ProtocolReceipt[];
  readonly completed: number;
  readonly remaining: number;
}

export interface ProtocolMember {
  readonly id: string;
  readonly name?: string;
  readonly role?: "member" | "owner" | "admin";
  readonly roles?: readonly string[];
  readonly bot?: boolean;
}
/** Membership domain is provider group/guild; a guild roster is not a channel access list. */
export interface ProtocolMemberListResult {
  readonly status: "complete" | "partial" | "rejected" | "unknown" | "unsupported";
  readonly members: readonly ProtocolMember[];
  readonly pages: number;
  readonly membership?: { readonly kind: "group" | "guild"; readonly id: string };
  readonly scope?: ProtocolScope;
  readonly conversation?: ProtocolConversation;
  readonly cursor?: string;
  readonly failure?: { readonly reason: "permission" | "rate-limit" | "network" | "protocol" | "limit" | "cancelled" | "server"; readonly httpStatus?: number; readonly code?: number };
}
/** Bot guild roster only; it grants no actor permission to access any listed guild. */
export type ProtocolGuildDiscoveryResult = QqBotGuildDiscoveryResult;
export type ProtocolTargetReadOperation = QqBotTargetReadOperation;
export type ProtocolModerationReadOptions = QqBotModerationReadOptions;
export type ProtocolModerationPolicy = QqBotModerationPolicy;
export type ProtocolModerationPolicyOptions = QqBotModerationPolicyOptions;
export type ProtocolModerationGrant = QqBotModerationGrant;
export type ProtocolModerationActionOptions = QqBotModerationActionOptions;
export type ProtocolGuildMuteGrant = QqBotGuildMuteGrant;
export type ProtocolGuildMuteOptions = QqBotGuildMuteOptions;
export type ProtocolScopeOperation = QqBotScopeOperation;
export type ProtocolScopeOperationResult = QqBotScopeOperationResult;
export type ProtocolRoute = Pick<ProtocolIncomingMessage, "scope" | "conversation" | "replyTo">;

/** Opaque signed destination; persist only in private local task storage. */
export interface ProtocolProactiveTarget {
  readonly scope: ProtocolScope;
  readonly conversation: ProtocolConversation;
  readonly token: string;
}

export interface ProtocolSend {
  openGuildDirect?(memberId:string,signal?:AbortSignal):Promise<ProtocolProactiveTarget|undefined>;
  readActorProfile?(actorId?:string,signal?:AbortSignal):Promise<ProtocolActorProfile|undefined>;
  readMessage?(signal?:AbortSignal):Promise<ProtocolReadMessageResult>;
  (parts: readonly ProtocolReplyPart[]): Promise<ProtocolReceipt>;
  recallModeratedMessage?(policy: ProtocolModerationPolicy, options: { readonly authority: string }): Promise<ProtocolScopeOperationResult>;
  readTargetScope?(target: ProtocolProactiveTarget, operation: ProtocolTargetReadOperation): Promise<ProtocolScopeOperationResult>;
  listMembersFromTarget?(target: ProtocolProactiveTarget): Promise<ProtocolMemberListResult>;
  readModerationPolicy?(policy: ProtocolModerationPolicy, options: ProtocolModerationReadOptions): Promise<ProtocolScopeOperationResult>;
  issueModerationPolicy?(options: ProtocolModerationPolicyOptions): Promise<ProtocolModerationPolicy | undefined>;
  deriveModerationGrant?(policy: ProtocolModerationPolicy, options: ProtocolModerationActionOptions): Promise<ProtocolModerationGrant | undefined>;
  executeModerationGrant?(grant: ProtocolModerationGrant, options: ProtocolModerationActionOptions): Promise<ProtocolScopeOperationResult>;
  issueGuildMuteGrant?(options: ProtocolGuildMuteOptions): Promise<ProtocolGuildMuteGrant | undefined>;
  executeGuildMuteGrant?(grant: ProtocolGuildMuteGrant, options: ProtocolGuildMuteOptions): Promise<ProtocolScopeOperationResult>;
  scopeOperation?(operation: ProtocolScopeOperation): Promise<ProtocolScopeOperationResult>;
  readMemberFromTarget?(target: ProtocolProactiveTarget, memberId: string): Promise<ProtocolScopeOperationResult>;
  listJoinedGuilds?(): Promise<ProtocolGuildDiscoveryResult>;
  listMembers?(): Promise<ProtocolMemberListResult>;
  createProactiveTarget?(): ProtocolProactiveTarget | undefined;
  proactive?(target: ProtocolProactiveTarget, parts: readonly ProtocolReplyPart[]): Promise<ProtocolReceipt>;
  sendProactive?(target: ProtocolProactiveTarget, parts: readonly ProtocolReplyPart[]): Promise<ProtocolReceipt>;
  many?(messages: readonly (readonly ProtocolReplyPart[])[]): Promise<ProtocolBatchReceipt>;
  recall?(messageId: string): Promise<ProtocolRecallResult>;
}

export type ProtocolReplyPart =
  | ProtocolRichReplyPart
  | Extract<ProtocolMessagePart, { type: "text" | "mention" }>
  | { readonly type: "image" | "audio" | "video" | "file"; readonly bytes: Uint8Array; readonly name: string };

export type ProtocolReceipt =
  | { readonly status: "accepted"; readonly messageId?: string }
  | { readonly status: "rejected" | "unknown" | "unsupported" };

export interface ProtocolGateway {
  openGuildDirect?(route:ProtocolRoute,memberId:string,signal:AbortSignal):Promise<ProtocolProactiveTarget|undefined>;
  recallModeratedMessage?(policy: ProtocolModerationPolicy, route: ProtocolRoute, options: { readonly authority: string }, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  readTargetScope?(target: ProtocolProactiveTarget, operation: ProtocolTargetReadOperation, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  listMembersFromTarget?(target: ProtocolProactiveTarget, signal: AbortSignal): Promise<ProtocolMemberListResult>;
  readModerationPolicy?(policy: ProtocolModerationPolicy, options: ProtocolModerationReadOptions, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  issueModerationPolicy?(route: ProtocolRoute, options: ProtocolModerationPolicyOptions, signal: AbortSignal): Promise<ProtocolModerationPolicy | undefined>;
  deriveModerationGrant?(policy: ProtocolModerationPolicy, options: ProtocolModerationActionOptions, signal: AbortSignal): Promise<ProtocolModerationGrant | undefined>;
  executeModerationGrant?(grant: ProtocolModerationGrant, options: ProtocolModerationActionOptions, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  listJoinedGuilds?(route: ProtocolRoute, signal: AbortSignal): Promise<ProtocolGuildDiscoveryResult>;
  readActorProfile?(route:ProtocolRoute,actorId:string,signal:AbortSignal):Promise<ProtocolReadActorProfileResult>;
  issueGuildMuteGrant?(route: ProtocolRoute, options: ProtocolGuildMuteOptions, signal: AbortSignal): Promise<ProtocolGuildMuteGrant | undefined>;
  executeGuildMuteGrant?(grant: ProtocolGuildMuteGrant, options: ProtocolGuildMuteOptions, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  readMessage?(route:ProtocolRoute,messageId:string,signal:AbortSignal):Promise<ProtocolReadMessageResult>;
  readMemberFromTarget?(target: ProtocolProactiveTarget, memberId: string, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  scopeOperation?(route: ProtocolRoute, operation: ProtocolScopeOperation, signal: AbortSignal): Promise<ProtocolScopeOperationResult>;
  listMembers?(route: ProtocolRoute, signal: AbortSignal): Promise<ProtocolMemberListResult>;
  createProactiveTarget?(route: Pick<ProtocolIncomingMessage, "scope" | "conversation" | "replyTo">): ProtocolProactiveTarget | undefined;
  sendProactive?(target: ProtocolProactiveTarget, parts: readonly ProtocolReplyPart[], signal: AbortSignal): Promise<ProtocolReceipt>;
  sendMany?(route: Pick<ProtocolIncomingMessage, "scope" | "conversation" | "replyTo">, messages: readonly (readonly ProtocolReplyPart[])[], signal: AbortSignal): Promise<ProtocolBatchReceipt>;
  recall?(route: Pick<ProtocolIncomingMessage, "scope" | "conversation" | "replyTo">, messageId: string, signal: AbortSignal): Promise<ProtocolRecallResult>;
  handleWebhook?(request: Request): Promise<Response>;
  send(message: Pick<ProtocolIncomingMessage, "scope" | "conversation" | "replyTo">,
    parts: readonly ProtocolReplyPart[], signal: AbortSignal): Promise<ProtocolReceipt>;
  start(receive: (message: ProtocolIncomingMessage) => Promise<void>, signal: AbortSignal): Promise<void>;
}

export interface ProtocolPeer {
  send(frame: string): boolean;
  close(): void;
}

export interface ProtocolPeerSession {
  receive(frame: string): Promise<void>;
  close(): void;
}

/** The host authenticates a reverse connection before passing its peer to the adapter. */
export interface ReverseProtocolGateway extends ProtocolGateway {
  accept(peer: ProtocolPeer): ProtocolPeerSession | undefined;
}

/** Preserve the provider's string IDs and separate platform/account identities from QQ IDs. */
export function protocolConversationKey({ scope, conversation }: Pick<ProtocolIncomingMessage, "scope" | "conversation">): string {
  return JSON.stringify([scope.adapter, scope.instance, scope.platform ?? null, scope.account,
    conversation.kind, conversation.transportKind ?? null, conversation.parentId ?? null, conversation.id]);
}
