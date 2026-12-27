import type { ProtocolBusinessTaskHandler } from "./protocol-business-tasks.ts";
import { delegatedPanelOriginal, type DelegatedPanelOriginalContext } from './delegated-panel-original.ts';
import { isUncertainDeliveryNotice } from "./quiet-delivery-notices.ts";
import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { isPanelOwnerCommand } from "./panel-owner-command.ts";
import { forGameCommandSender } from "@lotus-yunzai/account";
import type { LegacyPanelRecoveryOffer } from "./legacy-panel-recovery-flow.ts";
import { sendBatchedImageForward, type BatchedImageForward, type StreamedImageForward } from "@lotus-yunzai/skia/forward-images";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity } from "./scoped-business-identity.ts";
import type { MessageEvent, MessageReply, ReplyOptions, ProtocolDeliveredReceipt } from "./messages.ts";
import type { OwnGroupCardAccount } from "./adapters/own-group-card.ts";
import type { NoticeSettingsContext } from "../plugins/group/notice-settings.ts";
import { ownerContactListSession } from "./owner-contact-list.ts";
import { groupExportSession } from "./group-member-export.ts";
import type { PanelTransferAccess } from "./panel-transfer-command.ts";

export type CommandContext = Readonly<Pick<
  MessageEvent, "profileOwner" | "protocolMessage" | "protocolExecute" | "protocolDelegation" | "protocolOriginals" | "protocolOriginalPurpose" | "protocolDelivery" | "protocolAvatar" | "protocolQuote" | "message_type" | "message_id" | "self_id" | "user_id" | "group_id" | "isMaster" | "member" | "likeSelf" | "mentionLike" | "isFriend" |
    "reviewGroupRequest" | "groupRequestScope" | "canReviewGroupRequests" | "uploadFile" | "deliverMedia" | "sendMusicCard" |
    "attachment" | "canReadAttachments" | "adapter" | "inlineImageByteLimit" | "isNapCat" |
    "listCurrentGroupMembers" | "listCheckinGroupMembers" | "privateCredentialSignal" | "canDelegate" | "delegationSignal" | "isDelegated" |
    "profileLikeImageSignal" | "groupMute" | "groupMuteSelf" | "groupWholeMute" | "groupKick" | "groupKickInactive" | "groupManageBlacklist" | "groupManageWhitelistAutoUnmute" |
    "groupSetSpecialTitle" | "groupSetAdmin" | "setGroupName" | "groupMuteRoster" | "groupActivityRoster" | "groupActivitySignal" | "groupSetQuotedEssence" |
    "groupNotifyAll" | "groupReviewQuotedRequest" | "groupReviewPendingJoin" | "groupReviewAllPendingJoins" | "groupListPendingJoinRequests" | "listPendingGroupInvitations" |
    "listPendingFriendRequests" | "reviewPendingFriendRequest" | "reviewPendingGroupInvitation" | "reviewQuotedGroupInvitation" |
    "reviewAllPendingFriendRequests" | "reviewAllPendingGroupInvitations" |
    "sendOwnerFriendReply" | "sendQuotedOwnerFriendReply" |
    "groupListAnnouncements" | "groupPublishAnnouncement" | "groupDeleteAnnouncement" |
    "groupRuleImageDigest" | "groupVote" | "groupVerification" | "privateGroupMute" | "privateGroupWholeMute" | "privateGroupKick"
> & Partial<Pick<MessageEvent, "message" | "raw_message" | "reply">> & DelegatedPanelOriginalContext & {
  ownGroupCardAccount?: OwnGroupCardAccount;
  atlasMaintenance?: true;
  runtimeDiagnosticsScope?: "milky";
  runtimeStatusScope?: "onebot" | "milky" | "terminal";
  calculationSignal?: AbortSignal;
  authorizeOfficialNoticePush?: () => boolean;
  authorizeCheckinOwner?: () => boolean;
  featureAllowed?: (names: readonly string[]) => boolean;
}>;

export type MessageFallbackContext = CommandContext & Readonly<Pick<MessageEvent,
  "reply_id" | "sender" | "lookupReply" | "lookupMediaReply" | "reply" | "forward" |
  "sub_type" | "verifyOwnGroupMembership" | typeof ownerContactListSession | typeof groupExportSession>> & {
  readonly isBotMaster: (userId: number) => boolean;
  readonly normalizedMessage: string;
  readonly canManagePackages?: true;
  readonly configureNoticeSettings?: NoticeSettingsContext["configureNoticeSettings"];
  readonly groupOriginalSignal?: AbortSignal;
  readonly characterGallerySignal?: AbortSignal;
  readonly panelTransfer?: PanelTransferAccess;
  readonly offerLegacyPanelRecovery?: LegacyPanelRecoveryOffer;
  readonly readCharacterGalleryImages?: () => Promise<readonly (Uint8Array | undefined)[] | "too-many">;
};

export interface CommandForward {
  readonly type: "forward";
  readonly nodes: readonly MessageReply[];
  readonly batchSize?: number;
  readonly senderName?: string;
  readonly recallSeconds?: number;
  readonly onDelivered?: () => void | Promise<void>;
}

export interface QuotedCommandReply {
  readonly type: "quoted";
  readonly message: MessageReply;
  readonly options?: ReplyOptions;
}

export interface DeliveryCommandReply {
  readonly type: "delivery";
  readonly message: MessageReply;
  readonly onDelivered: NonNullable<ReplyOptions["onDelivered"]>;
}

export interface ProtocolDeliveryCommandReply {
  readonly type: "protocol-delivery";
  readonly message: MessageReply;
  readonly onDelivered: (receipt: ProtocolDeliveredReceipt) => void | Promise<void>;
}

export interface RecallableCommandReply {
  readonly type: "recallable";
  readonly message: MessageReply;
  readonly seconds: number;
}

export type CommandReply = MessageReply | CommandForward | QuotedCommandReply | DeliveryCommandReply | ProtocolDeliveryCommandReply | RecallableCommandReply |
  BatchedImageForward | StreamedImageForward;
export type CommandHandler = (argument: string, context: CommandContext) => CommandReply | Promise<CommandReply>;
export type MessageFallback = (
  message: string,
  context: MessageFallbackContext,
) => CommandReply | undefined | Promise<CommandReply | undefined>;

export async function sendCommandReply(event: Pick<MessageEvent, "reply" | "forward" | "protocolMessage">, reply: CommandReply): Promise<void> {
  if (isUncertainDeliveryNotice(reply)) return;
  if (Array.isArray(reply) && reply.length === 0) return;
  if (typeof reply !== "object" || reply === null || !("type" in reply)) {
    await event.reply(reply);
    return;
  }
  if (reply.type === "protocol-delivery") {
    await event.reply(reply.message, false, { onProtocolDelivered: reply.onDelivered });
    return;
  }
  if (reply.type === "quoted") {
    if (reply.options === undefined) await event.reply(reply.message, true);
    else await event.reply(reply.message, true, reply.options);
    return;
  }
  if (reply.type === "delivery") {
    await event.reply(reply.message, false, { onDelivered: reply.onDelivered });
    return;
  }
  if (reply.type === "recallable") {
    await event.reply(reply.message, false, { recallMsg: reply.seconds, recallOriginal: false });
    return;
  }
  if (reply.type === "forward-image-batches" && event.protocolMessage) {
    const nodes: MessageReply[] = []; let bytes = 0;
    for await (const batch of reply.batches) {
      await reply.beforeSend?.();
      for (const node of batch) {
        bytes += typeof node === "string" ? Buffer.byteLength(node) : node.file.byteLength;
        if (nodes.length >= 100 || bytes > 64 * 1024 * 1024) throw new Error("optional-protocol-forward-limit");
        nodes.push(node);
      }
    }
    if (nodes.length && event.forward) await event.forward(nodes);
    return;
  }
  if (reply.type === "forward-image-batches") {
    const notice = await sendBatchedImageForward(reply, event.forward?.bind(event));
    if (notice) await event.reply(notice);
    return;
  }
  if (reply.type !== "forward") {
    await event.reply(reply);
    return;
  }
  if (!Array.isArray(reply.nodes) || !reply.nodes.length) return;
  const count = event.protocolMessage ? reply.nodes.length : typeof reply.batchSize === "number" && Number.isSafeInteger(reply.batchSize) && reply.batchSize > 0
    ? reply.batchSize
    : reply.nodes.length;
  let confirmed = true;
  const recall = reply.recallSeconds === undefined ? undefined : { recallMsg: reply.recallSeconds, recallOriginal: false };
  for (let start = 0; start < reply.nodes.length; start += count) {
    const nodes = reply.nodes.slice(start, start + count);
    if (event.forward) {
      try {
        if (await (recall ? event.forward(nodes, reply.senderName, recall) : event.forward(nodes, reply.senderName))) continue;
      } catch {
        return;
      }
    }
    confirmed = false;
    for (const node of nodes) {
      if (recall) await event.reply(node, false, recall);
      else await event.reply(node);
    }
  }
  if (confirmed) await reply.onDelivered?.();
}

export interface CommandModule {
  readonly protocolTasks?: Readonly<Record<string, ProtocolBusinessTaskHandler>>;
  readonly name: string;
  readonly commands: Readonly<Record<string, CommandHandler>>;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly fallback?: MessageFallback;
  readonly fallbackFeatures?: (context: MessageFallbackContext) => readonly string[] | Promise<readonly string[]>;
}

interface RegisteredCommand {
  readonly handler: CommandHandler;
  readonly names: readonly string[];
}

const checkinAuthorityModules = new Set([
  "@lotus-yunzai/account", "@lotus-yunzai/checkin-admin", "@lotus-yunzai/checkin-roster",
  "@lotus-yunzai/checkin-plan", "@lotus-yunzai/checkin-schedule-settings",
  "@lotus-yunzai/checkin-audience",
  "checkin-batch-retry",
]);

function commandContext(context: CommandContext, module?: string): CommandContext {
  const { profileOwner, protocolMessage, protocolExecute, protocolDelegation, protocolOriginals, protocolOriginalPurpose, protocolDelivery, protocolAvatar, protocolQuote, message_type, message_id, self_id, user_id, group_id, isMaster, member, likeSelf, mentionLike, groupMute, groupMuteSelf, groupWholeMute, groupKick,
    groupKickInactive, groupManageBlacklist, groupManageWhitelistAutoUnmute, groupSetSpecialTitle, groupSetAdmin, setGroupName, groupMuteRoster,
    groupActivityRoster, groupActivitySignal, groupSetQuotedEssence, groupNotifyAll, groupReviewQuotedRequest, groupReviewPendingJoin, groupReviewAllPendingJoins,
    groupListPendingJoinRequests, listPendingGroupInvitations, reviewPendingGroupInvitation, reviewQuotedGroupInvitation,
    listPendingFriendRequests, reviewPendingFriendRequest, reviewAllPendingFriendRequests, reviewAllPendingGroupInvitations,
    sendOwnerFriendReply, sendQuotedOwnerFriendReply, groupListAnnouncements,
    groupPublishAnnouncement, groupDeleteAnnouncement, groupRuleImageDigest, groupVote, groupVerification, privateGroupMute, privateGroupWholeMute, privateGroupKick,
    profileLikeImageSignal, isFriend, reviewGroupRequest,
    groupRequestScope, canReviewGroupRequests, runtimeDiagnosticsScope, runtimeStatusScope, message, raw_message, uploadFile, deliverMedia, sendMusicCard,
    attachment, canReadAttachments, adapter, inlineImageByteLimit, isNapCat, listCurrentGroupMembers, listCheckinGroupMembers,
    privateCredentialSignal, canDelegate, delegationSignal, isDelegated, ownGroupCardAccount, atlasMaintenance, calculationSignal,
    authorizeOfficialNoticePush, authorizeCheckinOwner,
    reply } = context;
  const checkinOwner = module && checkinAuthorityModules.has(module) ? authorizeCheckinOwner : undefined;
  return {
    profileOwner, protocolMessage, protocolExecute, protocolDelegation, protocolOriginals, protocolOriginalPurpose, protocolDelivery, protocolAvatar: !isDelegated ? protocolAvatar : undefined, protocolQuote: !isDelegated ? protocolQuote : undefined, message_type, message_id, self_id, user_id, group_id, isMaster, likeSelf, isFriend, message, raw_message,
    reviewGroupRequest, groupRequestScope, canReviewGroupRequests, uploadFile, attachment, canReadAttachments, adapter, inlineImageByteLimit, listCheckinGroupMembers,
    ...(!isDelegated && deliverMedia ? { deliverMedia } : {}),
    ...(!isDelegated && sendMusicCard ? { sendMusicCard } : {}),
    ...(!isDelegated && isNapCat ? { isNapCat } : {}),
    ...(message_type === "group" && !isDelegated && listCurrentGroupMembers ? { listCurrentGroupMembers } : {}),
    ...(message_type === "group" && !isDelegated && mentionLike ? { mentionLike } : {}),
    ...(message_type === "group" && !isDelegated && groupMute ? { groupMute } : {}),
    ...(message_type === "group" && !isDelegated && groupMuteSelf ? { groupMuteSelf } : {}),
    ...(message_type === "group" && !isDelegated && groupWholeMute ? { groupWholeMute } : {}),
    ...(message_type === "group" && !isDelegated && groupKick ? { groupKick } : {}),
    ...(message_type === "group" && !isDelegated && groupKickInactive ? { groupKickInactive } : {}),
    ...(message_type === "group" && !isDelegated && groupManageBlacklist ? { groupManageBlacklist } : {}),
    ...(message_type === "group" && !isDelegated && groupManageWhitelistAutoUnmute ? { groupManageWhitelistAutoUnmute } : {}),
    ...(message_type === "group" && !isDelegated && groupSetSpecialTitle ? { groupSetSpecialTitle } : {}),
    ...(message_type === "group" && !isDelegated && groupSetAdmin ? { groupSetAdmin } : {}),
    ...(message_type !== "terminal" && !isDelegated && setGroupName ? { setGroupName } : {}),
    ...(message_type === "group" && !isDelegated && groupMuteRoster ? { groupMuteRoster } : {}),
    ...(message_type === "group" && !isDelegated && groupActivityRoster ? { groupActivityRoster } : {}),
    ...(message_type === "group" && !isDelegated && groupActivitySignal ? { groupActivitySignal } : {}),
    ...(message_type === "group" && !isDelegated && groupSetQuotedEssence ? { groupSetQuotedEssence } : {}),
    ...(message_type === "group" && !isDelegated && groupNotifyAll ? { groupNotifyAll } : {}),
    ...(message_type === "group" && !isDelegated && groupReviewQuotedRequest ? { groupReviewQuotedRequest } : {}),
    ...(message_type === "group" && !isDelegated && groupListPendingJoinRequests ? { groupListPendingJoinRequests } : {}),
    ...(message_type === "private" && !isDelegated && listPendingGroupInvitations ? { listPendingGroupInvitations } : {}),
    ...(message_type === "private" && !isDelegated && reviewPendingGroupInvitation ? { reviewPendingGroupInvitation } : {}),
    ...(message_type === "private" && !isDelegated && reviewAllPendingGroupInvitations ? { reviewAllPendingGroupInvitations } : {}),
    ...(message_type === "private" && !isDelegated && reviewQuotedGroupInvitation ? { reviewQuotedGroupInvitation } : {}),
    ...(message_type === "private" && !isDelegated && listPendingFriendRequests ? { listPendingFriendRequests } : {}),
    ...(message_type === "private" && !isDelegated && reviewPendingFriendRequest ? { reviewPendingFriendRequest } : {}),
    ...(message_type === "private" && !isDelegated && reviewAllPendingFriendRequests ? { reviewAllPendingFriendRequests } : {}),
    ...(message_type === "private" && !isDelegated && sendOwnerFriendReply ? { sendOwnerFriendReply } : {}),
    ...(message_type === "private" && !isDelegated && sendQuotedOwnerFriendReply ? { sendQuotedOwnerFriendReply } : {}),
    ...(message_type === "group" && !isDelegated && groupReviewPendingJoin ? { groupReviewPendingJoin } : {}),
    ...(message_type === "group" && !isDelegated && groupReviewAllPendingJoins ? { groupReviewAllPendingJoins } : {}),
    ...(message_type === "group" && !isDelegated && groupListAnnouncements ? { groupListAnnouncements } : {}),
    ...(message_type === "group" && !isDelegated && groupPublishAnnouncement ? { groupPublishAnnouncement } : {}),
    ...(message_type === "group" && !isDelegated && groupDeleteAnnouncement ? { groupDeleteAnnouncement } : {}),
    ...(message_type === "group" && !isDelegated && groupRuleImageDigest ? { groupRuleImageDigest } : {}),
    ...(message_type === "group" && !isDelegated && groupVote ? { groupVote } : {}),
    ...(message_type === "group" && !isDelegated && groupVerification ? { groupVerification } : {}),
    ...(message_type === "private" && !isDelegated && privateGroupMute ? { privateGroupMute } : {}),
    ...(message_type === "private" && !isDelegated && privateGroupWholeMute ? { privateGroupWholeMute } : {}),
    ...(message_type === "private" && !isDelegated && privateGroupKick ? { privateGroupKick } : {}),
    ...(!isDelegated && profileLikeImageSignal ? { profileLikeImageSignal } : {}),
    ...(ownGroupCardAccount && !isDelegated ? { ownGroupCardAccount } : {}),
    ...(atlasMaintenance === true && !isDelegated ? { atlasMaintenance } : {}),
    ...(module === "@lotus-yunzai/notice" && authorizeOfficialNoticePush && !isDelegated ? { authorizeOfficialNoticePush } : {}),
    ...(checkinOwner ? { authorizeCheckinOwner: checkinOwner } : {}),
    ...(message_type !== "terminal" && !isDelegated &&
      (isMaster || atlasMaintenance === true || (module === "@lotus-yunzai/checkin-plan" && checkinOwner?.())) && reply ? { reply } : {}),
    privateCredentialSignal, canDelegate, delegationSignal, isDelegated, calculationSignal,
    ...(runtimeDiagnosticsScope ? { runtimeDiagnosticsScope } : {}),
    ...(runtimeStatusScope ? { runtimeStatusScope } : {}),
    member: member && { is_admin: member.is_admin, is_owner: member.is_owner },
  };
}

function commandFeatureNames(module: string, command: string): readonly string[] {
  if (module === "@lotus-yunzai/group" &&
      /^#(?:全部赞我|(?:我要|给我)?(?:资料卡)?点赞|[赞超操草抄吵炒](?:我|他|她|它|ta))$/iu.test(command)) {
    return [$t("lib.commands.text_4ce8260126")];
  }
  if (module === "@lotus-yunzai/system" && /^#状态(?:[Pp]ro)?$/u.test(command)) return [$t("lib.commands.text_d8679affb4")];
  if (module === "@lotus-yunzai/system" && command === "#统计") return [$t("lib.commands.text_1cf4898bea")];
  if (module === "@lotus-yunzai/system" && command === "#版本") return [$t("lib.commands.text_5f76b2bf82")];
  if (module === "@lotus-yunzai/group" && command === "#更新群名片") return [$t("lib.commands.text_7473450ca8")];
  return [];
}

function commandActor(context: Pick<MessageEvent, "profileOwner" | "user_id" | "protocolMessage">): number | string | undefined {
  if (context.profileOwner === undefined) return context.user_id;
  if (!isScopedBusinessIdentity(context.profileOwner) || !context.profileOwner.current() || context.protocolMessage && !matchesScopedBusinessIdentity(context.profileOwner, context.protocolMessage)) throw new DOMException("scoped-command-identity-invalid", "AbortError");
  return context.profileOwner.owner;
}

export class CommandRegistry {
  readonly #handlers = new Map<string, RegisteredCommand>();
  readonly #fallbacks = new Map<string, { readonly handler: MessageFallback; readonly names: readonly string[];
    readonly features?: CommandModule["fallbackFeatures"]; readonly trustedLegacyPanelRecovery: boolean }>();
  readonly #modules = new Set<string>();

  register(name: string, handler: CommandHandler): void {
    this.#checkCommand(name);
    this.#handlers.set(name, { handler, names: [name] });
  }

  describe() {
    return { modules: [...this.#modules],
      commands: [...this.#handlers.entries()].map(([command, entry]) => ({ command, features: [...entry.names] })),
      fallbacks: [...this.#fallbacks.entries()].map(([module, entry]) => ({ module, features: [...entry.names], dynamicFeatures: !!entry.features })) };
  }

  hasModule(name: string): boolean {
    return this.#modules.has(name);
  }

  registerModule(module: CommandModule, label = module.name,
    { trustedLegacyPanelRecovery = false }: { readonly trustedLegacyPanelRecovery?: boolean } = {}): () => void {
    const { name, fallback, fallbackFeatures } = module;
    if (this.hasModule(name)) {
      throw new Error($t("lib.commands.text_3dd00da3a0", { "name": name }));
    }
    if (fallback !== undefined && typeof fallback !== "function") {
      throw new Error($t("lib.commands.text_2aaadb1510", { "name": name }));
    }

    const commands = Object.entries(module.commands);
    const local = new Map<string, RegisteredCommand>();
    for (const [command, handler] of commands) {
      this.#checkCommand(command);
      if (typeof handler !== "function") {
        throw new Error($t("lib.commands.text_d791670931", { "name": name, "command": command }));
      }
      local.set(command, { handler, names: [name, label, ...commandFeatureNames(name, command)] });
    }

    for (const [alias, target] of Object.entries(module.aliases ?? {})) {
      if (!/^#?[^\s#]+$/u.test(alias) || this.#handlers.has(alias) || local.has(alias)) {
        throw new Error($t("lib.commands.text_377aaf8388", { "alias": alias }));
      }
      const command = local.get(target);
      if (!command || !Object.hasOwn(module.commands, target)) {
        throw new Error($t("lib.commands.text_ca121755a4", { "alias": alias }));
      }
      local.set(alias, command);
    }

    for (const [name, command] of local) {
      this.#handlers.set(name, command);
    }
    if (fallback) {
      const names = [name, label];
      if (name === "@lotus-yunzai/meme") names.push($t("lib.commands.text_228df78800"));
      if (!fallbackFeatures && ["@lotus-yunzai/genshin", "@lotus-yunzai/starrail", "@lotus-yunzai/zzz"].includes(name)) {
        names.push($t("lib.commands.text_5f636b7036"));
      }
      this.#fallbacks.set(name, { handler: fallback, names, features: fallbackFeatures, trustedLegacyPanelRecovery });
    }
    this.#modules.add(name);

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.#modules.delete(name);
      this.#fallbacks.delete(name);
      for (const command of local.keys()) {
        this.#handlers.delete(command);
      }
    };
  }

  #checkCommand(name: string): void {
    if (!/^#[^\s#]+$/u.test(name)) {
      throw new Error($t("lib.commands.text_bda8500a1f", { "name": name }));
    }

    if (this.#handlers.has(name)) {
      throw new Error($t("lib.commands.text_1d107a8c0f", { "name": name }));
    }
  }

  async dispatch(
    message: string,
    context: CommandContext = { message_type: "terminal", isMaster: false },
    allowed?: (names: readonly string[]) => boolean,
  ): Promise<CommandReply | undefined> {
    const input = message.trim();
    const separator = input.search(/\s/u);
    const name = separator === -1 ? input : input.slice(0, separator);
    let argument = separator === -1 ? "" : input.slice(separator).trimStart();
    let command = this.#handlers.get(name);
    if (!command) {
      const original = /^(#(?:状态|统计))(机器人|用户|群|消息|日期)$/u.exec(name);
      if (original?.[1]) {
        const systemCommand = this.#handlers.get(original[1]);
        if (systemCommand?.names[0] === "@lotus-yunzai/system") {
          command = systemCommand;
          argument = `${original[2]} ${argument}`.trimEnd();
        }
      }
    }
    if (!command || (allowed && !allowed(command.names))) return;

    return forGameCommandSender(commandActor(context), context.isDelegated, () => command.handler(argument, commandContext(context, command.names[0])));
  }

  async dispatchFallback(
    event: MessageEvent,
    allowed: (names: readonly string[]) => boolean,
    isBotMaster: MessageFallbackContext["isBotMaster"],
    normalizedMessage = event.msg,
    capabilities?: Pick<MessageFallbackContext,
      "configureNoticeSettings" | "groupOriginalSignal" | "characterGallerySignal" | "readCharacterGalleryImages" |
      "canManagePackages" | "panelTransfer" | "offerLegacyPanelRecovery" | "authorizeCheckinOwner">,
    onlyModule?: string,
  ): Promise<CommandReply | undefined> {
    const { offerLegacyPanelRecovery, authorizeCheckinOwner, ...sharedCapabilities } = capabilities ?? {};
    const panelCommand = isPanelOwnerCommand(normalizedMessage);
    const panelOwner = this.#fallbacks.get("@lotus-yunzai/panel-owner-session");
    // A control command must not fall through to a game's fuzzy character matcher,
    // including when delegated, denied or unavailable.
    const fallbacks = panelCommand ? (panelOwner ? [panelOwner] : []) : this.#fallbacks.values();
    for (const { handler, names, features, trustedLegacyPanelRecovery } of fallbacks) {
      if (onlyModule !== undefined && names[0] !== onlyModule) continue;
      if (!features && !allowed(names)) continue;
      const context = {
        ...commandContext(event),
        ...(['@lotus-yunzai/genshin', '@lotus-yunzai/starrail', '@lotus-yunzai/zzz'].includes(names[0] ?? '') && event[delegatedPanelOriginal]
          ? { [delegatedPanelOriginal]: event[delegatedPanelOriginal] } : {}),
        ...(authorizeCheckinOwner && ["@lotus-yunzai/checkin-batch-refresh", "@lotus-yunzai/checkin-audience", "checkin-batch-retry"].includes(names[0] ?? "") ? { authorizeCheckinOwner } : {}),
        sender: event.sender, sub_type: event.sub_type, reply_id: event.reply_id, lookupReply: event.lookupReply,
        lookupMediaReply: names[0] === "@lotus-yunzai/genshin" ? event.lookupMediaReply : undefined,
        verifyOwnGroupMembership: names[0] === "@lotus-yunzai/genshin" && !event.isDelegated && !event.attachmentOnly
          ? event.verifyOwnGroupMembership : undefined,
        reply: event.reply, forward: event.forward, isBotMaster, normalizedMessage, ...sharedCapabilities,
        featureAllowed: (features: readonly string[]) => allowed([...names, ...features]),
        ...(trustedLegacyPanelRecovery && offerLegacyPanelRecovery && { offerLegacyPanelRecovery }),
        [ownerContactListSession]: names[0] === "@lotus-yunzai/panel-owner-session" ? event[ownerContactListSession] : undefined,
        [groupExportSession]: names[0] === "@lotus-yunzai/group-member-export" && !event.isDelegated ? event[groupExportSession] : undefined,
      };
      const reply = await forGameCommandSender(commandActor(event), event.isDelegated, async () => {
        if (features && !allowed([...names, ...(await features(context))])) return;
        return handler(event.msg, context);
      });
      if (reply !== undefined) return reply;
    }
  }
}
