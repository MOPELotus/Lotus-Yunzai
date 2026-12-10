import type { ProtocolGateway, ProtocolIncomingMessage, ProtocolPeer, ProtocolReceipt, ProtocolReplyPart, ProtocolScope,
  ReverseProtocolGateway, ProtocolProactiveTarget, ProtocolBatchReceipt, ProtocolRoute, ProtocolMemberListResult, ProtocolScopeOperation, ProtocolScopeOperationResult, ProtocolActorProfile } from "./optional-protocol.ts";
import type { ProtocolTargetReadOperation, ProtocolModerationReadOptions, ProtocolModerationPolicy, ProtocolModerationPolicyOptions, ProtocolModerationGrant, ProtocolModerationActionOptions, ProtocolGuildDiscoveryResult, ProtocolSend, ProtocolGuildMuteGrant, ProtocolGuildMuteOptions } from "./optional-protocol.ts";
import { protocolConversationKey } from "./optional-protocol.ts";

export interface OptionalProtocolRegistration {
  readonly adapter: string;
  readonly instance: string;
  readonly gateway: ProtocolGateway;
}

interface ProtocolRuntimeOptions {
  readonly signal: AbortSignal;
  readonly dispatch: (message: ProtocolIncomingMessage, signal: AbortSignal,
    send: ProtocolSend) => Promise<readonly ProtocolReplyPart[] | undefined>;
  readonly onReceipt?: (scope: ProtocolScope, receipt: ProtocolReceipt) => void;
  readonly onStopped?: (registration: Pick<OptionalProtocolRegistration, "adapter" | "instance">, reason: "ended" | "failed") => void;
}

const identifier = /^[a-z][a-z0-9-]{0,47}$/u;
const conversationKinds = new Set(["private", "group", "channel", "temporary"]);
const mediaKinds = new Set(["image", "audio", "video", "file"]);
const rememberLimit = 2_048;

function providerId(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function mediaReference(value: unknown): boolean {
  if (providerId(value)) return true;
  if (typeof value !== "string" || value.length > 8192 || value.trim() !== value || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  const url = URL.parse(value);
  return !!url && url.protocol === "https:" && !url.username && !url.password;
}

function optionalProviderId(value: string | undefined) {
  return value === undefined || providerId(value);
}

function validMessage(message: ProtocolIncomingMessage, registration: OptionalProtocolRegistration) {
  if (!message || !message.scope || !message.conversation) return false;
  const { scope, conversation, parts, actor, messageId, replyTo } = message;
  return scope.adapter === registration.adapter && scope.instance === registration.instance && providerId(scope.account) &&
    optionalProviderId(scope.platform) && providerId(conversation.id) && conversationKinds.has(conversation.kind) &&
    optionalProviderId(conversation.parentId) && optionalProviderId(conversation.transportKind) &&
    providerId(actor) && providerId(messageId) && optionalProviderId(replyTo) &&
    Array.isArray(parts) && parts.length <= 128 && parts.every(part => {
      if (!part || typeof part !== "object") return false;
      if (part.type === "text") return typeof part.text === "string" && part.text.length <= 65_536;
      return part.type === "mention" ? providerId(part.id) : mediaKinds.has(part.type) && mediaReference(part.id) && optionalProviderId(part.name);
    });
}

function actorProfile(value: unknown): ProtocolActorProfile | undefined {
  if (!value || typeof value !== "object") return;
  const source = value as Record<string,unknown>;
  const url = typeof source.avatar === "string" && source.avatar.length <= 2048 ? URL.parse(source.avatar) : null;
  const avatar = url && url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash ? url.href : undefined;
  const username = typeof source.username === "string" && source.username.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(source.username) ? source.username : undefined;
  const bot = typeof source.bot === "boolean" ? source.bot : undefined;
  return avatar || username || bot !== undefined ? {avatar,username,bot} : undefined;
}

function reverseGateway(gateway: ProtocolGateway): gateway is ReverseProtocolGateway {
  return "accept" in gateway && typeof gateway.accept === "function";
}

/** Bind explicitly selected optional gateways without mapping their identities into the QQ runtime. */
export function startOptionalProtocols(registrations: readonly OptionalProtocolRegistration[], options: ProtocolRuntimeOptions) {
  const { signal, dispatch, onReceipt, onStopped } = options;
  const lookup = new Map<string, OptionalProtocolRegistration>();
  const live = new Set<OptionalProtocolRegistration>();
  const sessions = new Map<OptionalProtocolRegistration, AbortSignal>();
  const emitReceipt = (scope: ProtocolScope, receipt: ProtocolReceipt, active: AbortSignal) => {
    if (!active.aborted) { try { onReceipt?.(scope, receipt); } catch {} }
  };
  async function proactive(target: ProtocolProactiveTarget, parts: readonly ProtocolReplyPart[], callerSignal?: AbortSignal): Promise<ProtocolReceipt> {
    if (!target?.scope || !target.conversation || typeof target.token !== "string" || !target.token.length || target.token.length > 8192) return {status:"rejected"};
    const registration = lookup.get(uniqueKey(target.scope.adapter, target.scope.instance));
    const sessionSignal = registration && sessions.get(registration);
    const active = sessionSignal && (callerSignal ? AbortSignal.any([sessionSignal, callerSignal]) : sessionSignal);
    if (!registration || !active || active.aborted || !live.has(registration)) return {status:"rejected"};
    if (!registration.gateway.sendProactive) return {status:"unsupported"};
    const receipt = await registration.gateway.sendProactive(target, parts, active).catch(() => ({status:"unknown"} as const));
    emitReceipt(target.scope, receipt, active);
    return receipt;
  }
  async function recallModeratedMessage(policy: ProtocolModerationPolicy, route: ProtocolRoute, options: {readonly authority:string}, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!policy?.scope || !policy.conversation || !route?.scope || !route.conversation || !route.replyTo || protocolConversationKey(policy) !== protocolConversationKey(route)) return rejected();
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.recallModeratedMessage) return {status:"unsupported"};
    // The SDK accepts only a currently observed incoming message, never an arbitrary recall ID.
    return registration.gateway.recallModeratedMessage(policy, route, options, active).catch(() => ({status:"unknown"} as const));
  }
  async function readTargetScope(target: ProtocolProactiveTarget, operation: ProtocolTargetReadOperation, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!target?.scope || !target.conversation) return rejected();
    const registration = lookup.get(uniqueKey(target.scope.adapter, target.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.readTargetScope) return {status:"unsupported"};
    const result = await registration.gateway.readTargetScope(target, operation, active).catch(() => ({status:"unknown"} as const));
    return active.aborted ? rejected() : result;
  }
  async function listMembersFromTarget(target: ProtocolProactiveTarget, callerSignal?: AbortSignal): Promise<ProtocolMemberListResult> {
    const empty = (status: "rejected" | "unknown" | "unsupported"): ProtocolMemberListResult => ({status, members:[], pages:0});
    if (!target?.scope || !target.conversation) return empty("rejected");
    const registration = lookup.get(uniqueKey(target.scope.adapter, target.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return empty("rejected");
    if (!registration.gateway.listMembersFromTarget) return empty("unsupported");
    const result = await registration.gateway.listMembersFromTarget(target, active).catch(() => empty("unknown"));
    if (active.aborted || (result.scope || result.conversation) && (!result.scope || !result.conversation || protocolConversationKey({scope:result.scope,conversation:result.conversation}) !== protocolConversationKey(target))) return empty("rejected");
    return result;
  }
  async function readModerationPolicy(policy: ProtocolModerationPolicy, options: ProtocolModerationReadOptions, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!policy?.scope || !policy.conversation) return rejected();
    const registration = lookup.get(uniqueKey(policy.scope.adapter, policy.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.readModerationPolicy) return {status:"unsupported"};
    const result = await registration.gateway.readModerationPolicy(policy, options, active).catch(() => ({status:"unknown"} as const));
    return active.aborted ? rejected() : result;
  }
  async function issueModerationPolicy(route: ProtocolRoute, options: ProtocolModerationPolicyOptions, callerSignal?: AbortSignal): Promise<ProtocolModerationPolicy | undefined> {
    if (!route?.scope || !route.conversation || !route.replyTo) return;
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration) || !registration.gateway.issueModerationPolicy) return;
    const policy = await registration.gateway.issueModerationPolicy(route, options, active).catch(() => undefined);
    if (!active.aborted && policy && protocolConversationKey(policy) === protocolConversationKey(route)) return policy;
  }
  async function deriveModerationGrant(policy: ProtocolModerationPolicy, options: ProtocolModerationActionOptions, callerSignal?: AbortSignal): Promise<ProtocolModerationGrant | undefined> {
    if (!policy?.scope || !policy.conversation) return;
    const registration = lookup.get(uniqueKey(policy.scope.adapter, policy.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration) || !registration.gateway.deriveModerationGrant) return;
    const grant = await registration.gateway.deriveModerationGrant(policy, options, active).catch(() => undefined);
    if (!active.aborted && grant && protocolConversationKey(grant.policy) === protocolConversationKey(policy) && grant.policy.issuer === policy.issuer) return grant;
  }
  async function executeModerationGrant(grant: ProtocolModerationGrant, options: ProtocolModerationActionOptions, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!grant?.policy?.scope || !grant.policy.conversation) return rejected();
    const registration = lookup.get(uniqueKey(grant.policy.scope.adapter, grant.policy.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.executeModerationGrant) return {status:"unsupported"};
    return registration.gateway.executeModerationGrant(grant, options, active).catch(() => ({status:"unknown"} as const));
  }
  async function issueGuildMuteGrant(route: ProtocolRoute, options: ProtocolGuildMuteOptions, callerSignal?: AbortSignal): Promise<ProtocolGuildMuteGrant | undefined> {
    if (!route?.scope || !route.conversation || !route.replyTo) return;
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration) || !registration.gateway.issueGuildMuteGrant) return;
    const grant = await registration.gateway.issueGuildMuteGrant(route, options, active).catch(() => undefined);
    if (!active.aborted && grant && protocolConversationKey(grant) === protocolConversationKey(route)) return grant;
  }
  async function executeGuildMuteGrant(grant: ProtocolGuildMuteGrant, options: ProtocolGuildMuteOptions, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!grant?.scope || !grant.conversation) return rejected();
    const registration = lookup.get(uniqueKey(grant.scope.adapter, grant.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.executeGuildMuteGrant) return {status:"unsupported"};
    return registration.gateway.executeGuildMuteGrant(grant, options, active).catch(() => ({status:"unknown"} as const));
  }
  async function readMemberFromTarget(target: ProtocolProactiveTarget, memberId: string, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!target?.scope || !target.conversation || !providerId(memberId)) return rejected();
    const registration = lookup.get(uniqueKey(target.scope.adapter, target.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.readMemberFromTarget) return {status:"unsupported"};
    const result = await registration.gateway.readMemberFromTarget(target, memberId, active).catch(() => ({status:"unknown"} as const));
    return active.aborted ? rejected() : result;
  }
  async function scopeOperation(route: ProtocolRoute, operation: ProtocolScopeOperation, callerSignal?: AbortSignal): Promise<ProtocolScopeOperationResult> {
    const rejected = (): ProtocolScopeOperationResult => ({status:"rejected",failure:{stage:"authorization",reason:"scope"}});
    if (!route?.scope || !route.conversation) return rejected();
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return rejected();
    if (!registration.gateway.scopeOperation) return {status:"unsupported"};
    // Never retry: even a thrown request can have performed a moderation write.
    return registration.gateway.scopeOperation(route, operation, active).catch(() => ({status:"unknown"} as const));
  }
  async function listJoinedGuilds(route: ProtocolRoute, callerSignal?: AbortSignal): Promise<ProtocolGuildDiscoveryResult> {
    const empty = (status: "rejected" | "unknown" | "unsupported"): ProtocolGuildDiscoveryResult => ({status, guilds:[], pages:0});
    if (!route?.scope || !route.conversation || !route.replyTo) return empty("rejected");
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return empty("rejected");
    if (!registration.gateway.listJoinedGuilds) return empty("unsupported");
    const result = await registration.gateway.listJoinedGuilds(route, active).catch(() => empty("unknown"));
    return active.aborted ? empty("rejected") : result;
  }
  async function listMembers(route: ProtocolRoute, callerSignal?: AbortSignal): Promise<ProtocolMemberListResult> {
    const empty = (status: "rejected" | "unknown" | "unsupported"): ProtocolMemberListResult => ({status, members:[], pages:0});
    if (!route?.scope || !route.conversation) return empty("rejected");
    const registration = lookup.get(uniqueKey(route.scope.adapter, route.scope.instance));
    const lifecycle = registration && sessions.get(registration);
    const active = lifecycle && (callerSignal ? AbortSignal.any([lifecycle, callerSignal]) : lifecycle);
    if (!registration || !active || active.aborted || !live.has(registration)) return empty("rejected");
    if (!registration.gateway.listMembers) return empty("unsupported");
    const result = await registration.gateway.listMembers(route, active).catch(() => empty("unknown"));
    if (active.aborted) return empty("rejected");
    if ((result.scope || result.conversation) && (!result.scope || !result.conversation ||
      protocolConversationKey({scope:result.scope,conversation:result.conversation}) !== protocolConversationKey(route))) return empty("rejected");
    return result;
  }
  const uniqueKey = (adapter: string, instance: string) => `${adapter}/${instance}`;
  for (const registration of registrations) {
    const { adapter, instance } = registration;
    const key = uniqueKey(adapter, instance);
    if (!identifier.test(adapter) || !identifier.test(instance) || lookup.has(key)) {
      throw new Error("optional-protocol:invalid-registration");
    }
    lookup.set(key, registration);
  }

  function run(registration: OptionalProtocolRegistration) {
    const { adapter, instance, gateway } = registration;
    const recent = new Set<string>();
    const profiles = new Map<string,{at:number;profile:ProtocolActorProfile}>();
    const rememberProfile = (origin:ProtocolIncomingMessage) => {
      const profile = actorProfile(origin.actorProfile);
      if (!profile) return;
      const key = JSON.stringify([protocolConversationKey(origin),origin.actor]);
      profiles.delete(key); profiles.set(key,{at:Date.now(),profile});
      if(profiles.size > rememberLimit) profiles.delete(profiles.keys().next().value!);
    };
    const session = new AbortController();
    const active = AbortSignal.any([signal, session.signal]);
    const report = (reason: "ended" | "failed") => {
      if (!signal.aborted) { try { onStopped?.({ adapter, instance }, reason); } catch {} }
    };
    live.add(registration);
    sessions.set(registration, active);
    return (async () => {
      try {
        if (active.aborted) return;
        await gateway.start(async (message) => {
          if (active.aborted || !validMessage(message, registration)) return;
          message = {...message, actorProfile:actorProfile(message.actorProfile)};
          const { scope, conversation, messageId } = message;
          rememberProfile(message);
          const key = JSON.stringify([protocolConversationKey(message), messageId]);
          if (recent.has(key)) return;
          recent.add(key);
          if (recent.size > rememberLimit) recent.delete(recent.values().next().value!);
          const send: ProtocolSend = async (parts: readonly ProtocolReplyPart[]): Promise<ProtocolReceipt> => {
            if (active.aborted || !live.has(registration)) return { status: "rejected" };
            const receipt = await gateway.send({ scope, conversation, replyTo: messageId }, parts, active)
              .catch(() => ({ status: "unknown" } as const));
            emitReceipt(scope, receipt, active);
            return receipt;
          };
          const allowedActors = new Set([message.actor,...message.parts.filter(part=>part.type === "mention").map(part=>part.id)]);
          if (gateway.openGuildDirect) send.openGuildDirect = async (memberId, callerSignal) => {
            const readSignal = callerSignal ? AbortSignal.any([active, callerSignal]) : active;
            if (readSignal.aborted || !live.has(registration) || !allowedActors.has(memberId)) return;
            return gateway.openGuildDirect!({scope,conversation,replyTo:messageId},memberId,readSignal).catch(() => undefined);
          };
          send.readMessage = async callerSignal => {
            const readSignal = callerSignal ? AbortSignal.any([active,callerSignal]) : active;
            if(readSignal.aborted || !live.has(registration)) return {status:"rejected"};
            if(!message.replyTo || !gateway.readMessage) return {status:"unsupported"};
            const result = await gateway.readMessage({scope,conversation,replyTo:messageId},message.replyTo,readSignal).catch(()=>({status:"unknown" as const}));
            if(readSignal.aborted || !live.has(registration)) return {status:"rejected"};
            if(result.status !== "ok") return result;
            if(!validMessage(result.message,registration) || result.message.messageId !== message.replyTo ||
              protocolConversationKey(result.message) !== protocolConversationKey(message)) return {status:"rejected"};
            rememberProfile(result.message); allowedActors.add(result.message.actor);
            return {status:"ok",message:{...result.message,actorProfile:actorProfile(result.message.actorProfile)}};
          };
          send.readActorProfile = async (actorId=message.actor,callerSignal) => {
            const readSignal = callerSignal ? AbortSignal.any([active,callerSignal]) : active;
            if(readSignal.aborted || !live.has(registration) || !allowedActors.has(actorId)) return;
            const cacheKey=JSON.stringify([protocolConversationKey(message),actorId]);
            const cached=profiles.get(cacheKey);
            const remembered=cached && Date.now()-cached.at <= 3_600_000 ? {...cached.profile} : undefined;
            if(remembered?.avatar) return remembered;
            if(!remembered) profiles.delete(cacheKey);
            let profile:ProtocolActorProfile|undefined;
            if((conversation.transportKind === "guild" || conversation.transportKind === "dm") && gateway.scopeOperation) {
              const result=await gateway.scopeOperation({scope,conversation,replyTo:messageId},{type:"guild.member",memberId:actorId},readSignal).catch(()=>({status:"unknown" as const}));
              if(readSignal.aborted || !live.has(registration)) return;
              if(result.status === "ok" && "data" in result) {
                const data=result.data as {user?:{id?:unknown;avatar?:unknown;username?:unknown;bot?:unknown}};
                if(data?.user?.id === actorId) profile=actorProfile(data.user);
              }
            } else if(conversation.transportKind === "c2c" && gateway.readActorProfile) {
              // user_openid is an observed C2C identity, never inferred from a group member_openid or guild user ID.
              const result=await gateway.readActorProfile({scope,conversation,replyTo:messageId},actorId,readSignal).catch(()=>({status:"unknown" as const}));
              if(readSignal.aborted || !live.has(registration)) return;
              if(result.status === "ok") profile=actorProfile(result.actorProfile);
            }
            if(profile) { profiles.set(cacheKey,{at:Date.now(),profile}); if(profiles.size>rememberLimit) profiles.delete(profiles.keys().next().value!); }
            return profile ?? remembered;
          };
          if (gateway.recallModeratedMessage) send.recallModeratedMessage = (policy, options) => recallModeratedMessage(policy, {scope, conversation, replyTo:messageId}, options, active);
          if (gateway.readTargetScope) send.readTargetScope = async (target, operation) => {
            if (!target?.scope || !target.conversation || protocolConversationKey(target) !== protocolConversationKey(message)) return {status:"rejected"};
            return readTargetScope(target, operation, active);
          };
          if (gateway.listMembersFromTarget) send.listMembersFromTarget = async target => {
            if (!target?.scope || !target.conversation || protocolConversationKey(target) !== protocolConversationKey(message)) return {status:"rejected",members:[],pages:0};
            return listMembersFromTarget(target, active);
          };
          if (gateway.readModerationPolicy) send.readModerationPolicy = async (policy, options) => {
            if (!policy?.scope || !policy.conversation || protocolConversationKey(policy) !== protocolConversationKey(message)) return {status:"rejected"};
            return readModerationPolicy(policy, options, active);
          };
          if (gateway.issueModerationPolicy) send.issueModerationPolicy = async options => {
            const policy = await issueModerationPolicy({scope, conversation, replyTo:messageId}, options, active);
            if (policy?.issuer === message.actor) return policy;
          };
          if (gateway.deriveModerationGrant) send.deriveModerationGrant = async (policy, options) => {
            if (!policy?.scope || !policy.conversation || protocolConversationKey(policy) !== protocolConversationKey(message)) return;
            return deriveModerationGrant(policy, options, active);
          };
          if (gateway.executeModerationGrant) send.executeModerationGrant = async (grant, options) => {
            if (!grant?.policy?.scope || !grant.policy.conversation || protocolConversationKey(grant.policy) !== protocolConversationKey(message)) return {status:"rejected"};
            return executeModerationGrant(grant, options, active);
          };
          if (gateway.issueGuildMuteGrant) send.issueGuildMuteGrant = async options => {
            const grant = await issueGuildMuteGrant({scope, conversation, replyTo:messageId}, options, active);
            if (grant?.actor === message.actor) return grant;
          };
          if (gateway.executeGuildMuteGrant) send.executeGuildMuteGrant = async (grant, options) => {
            if (!grant?.scope || !grant.conversation || grant.actor !== message.actor || protocolConversationKey(grant) !== protocolConversationKey(message)) return {status:"rejected"};
            return executeGuildMuteGrant(grant, options, active);
          };
          if (gateway.readMemberFromTarget) send.readMemberFromTarget = async (target, memberId) => {
            if (!target?.scope || !target.conversation || protocolConversationKey(target) !== protocolConversationKey(message)) return {status:"rejected"};
            return readMemberFromTarget(target, memberId, active);
          };
          if (gateway.scopeOperation) send.scopeOperation = operation => scopeOperation({scope, conversation, replyTo:messageId}, operation, active);
          if (gateway.listJoinedGuilds) send.listJoinedGuilds = () => listJoinedGuilds({scope, conversation, replyTo:messageId}, active);
          if (gateway.listMembers) send.listMembers = () => listMembers({scope, conversation, replyTo:messageId}, active);
          if (gateway.sendMany) send.many = async (messages): Promise<ProtocolBatchReceipt> => {
            if (active.aborted || !live.has(registration)) return {status:"rejected", receipts:[], completed:0, remaining:messages.length};
            // A thrown batch may have posted an unknown prefix: do not claim any item is safe to replay.
            const result = await gateway.sendMany!({scope, conversation, replyTo:messageId}, messages, active)
              .catch(() => ({status:"unknown" as const, receipts:[], completed:0, remaining:0}));
            for (const receipt of result.receipts) emitReceipt(scope, receipt, active);
            return result;
          };
          if (gateway.createProactiveTarget && gateway.sendProactive) {
            send.createProactiveTarget = () => {
              if (active.aborted || !live.has(registration)) return;
              try {
                const target = gateway.createProactiveTarget!({scope, conversation, replyTo:messageId});
                if (target && protocolConversationKey(target) === protocolConversationKey(message)) return target;
              } catch {}
            };
            send.proactive = send.sendProactive = async (target, parts) => {
              if (active.aborted || !live.has(registration) || !target?.scope || !target.conversation ||
                protocolConversationKey(target) !== protocolConversationKey(message)) return {status:"rejected"};
              return proactive(target, parts, active);
            };
          }
          if (gateway.recall) send.recall = async messageId => {
            if (active.aborted || !live.has(registration)) return "rejected";
            return gateway.recall!({ scope, conversation, replyTo: message.messageId }, messageId, active).catch(() => "unknown");
          };
          const parts = await dispatch(message, active, send).catch(() => undefined);
          if (!parts?.length || active.aborted) return;
          await send(parts);
        }, active);
        report("ended");
      } catch {
        report("failed");
      } finally {
        live.delete(registration);
        sessions.delete(registration);
        session.abort();
      }
    })();
  }

  const done = Promise.all([...lookup.values()].map(run));
  return {
    done,
    proactive,
    sendProactive: proactive,
    listMembers,
    listJoinedGuilds,
    scopeOperation,
    readMemberFromTarget,
    issueGuildMuteGrant,
    issueModerationPolicy,
    readTargetScope,
    recallModeratedMessage,
    listMembersFromTarget,
    readModerationPolicy,
    deriveModerationGrant,
    executeModerationGrant,
    executeGuildMuteGrant,
    async handleWebhook(request: Request) {
      const match = /^\/adapters\/(qqbot)\/([a-z][a-z0-9-]{0,47})\/webhook$/u.exec(new URL(request.url).pathname);
      if (!match) return;
      const registration = lookup.get(uniqueKey(match[1]!, match[2]!));
      if (signal.aborted || !registration || !live.has(registration) || !registration.gateway.handleWebhook) return new Response(null, { status: 404 });
      return registration.gateway.handleWebhook(request);
    },
    /** The caller must authenticate this route before supplying the WebSocket peer. */
    accept(adapter: string, instance: string, peer: ProtocolPeer) {
      const registration = lookup.get(uniqueKey(adapter, instance));
      if (!signal.aborted && registration && live.has(registration) && reverseGateway(registration.gateway)) {
        return registration.gateway.accept(peer);
      }
    },
  };
}
