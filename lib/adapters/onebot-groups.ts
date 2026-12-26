import { createTranslator as createTextTranslator } from "../../packages/i18n/index.ts";
import messageCatalog from "../../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import type { MessageReply } from "../messages.ts";
import type { BotNotifications } from "../checkin-notify.ts";
import type { CheckinAudienceContactAccount } from "../checkin-audience-contacts.ts";
import type { ChatFile, ChatFileResult } from "../chat-files.ts";
import { NoticeNotSentError, type NoticeGroupAccount } from "./notice-groups.ts";
import { OneBotNotSentError, type OneBotCalls, type Send } from "./onebot-calls.ts";
import type { OwnGroupCardAccount } from "./own-group-card.ts";
import { encodeOneBotForward, encodeOneBotReply } from "./onebot-message.ts";
import { runTimedWholeMute, type TimedGroupMuteBinding, type TimedGroupMuteResult } from "./group-moderation.ts";
import { createOneBotLegacyPick } from "./onebot-legacy-pick.ts";

export interface GroupTarget {
  readonly id: number;
  readonly name?: string;
}

export interface GroupTransport {
  onlineBots(): readonly number[];
  listGroups(botId: number): Promise<readonly GroupTarget[]>;
  sendGroup(botId: number, groupId: number, content: MessageReply): Promise<number>;
  deleteMessage(botId: number, messageId: number): Promise<void>;
}

interface Connection {
  readonly calls: OneBotCalls;
  readonly send: Send;
  readonly retireMemberDisplay?: () => void;
  readonly ownGroupCardAccount?: OwnGroupCardAccount;
}

interface ConnectedAccount {
  readonly connection: Connection;
  readonly startedAt: number;
  readonly compatibilityLifetime: AbortController;
  legacyPick?: ReturnType<typeof createOneBotLegacyPick>;
  nickname?: string;
  nicknameRequested?: boolean;
}

export class OneBotGroups implements GroupTransport {
  readonly #connected = new Map<number, ConnectedAccount>();
  readonly #audienceExpected = new Set<number>();
  readonly #now: () => number;
  #profilesRequested = false;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  connect(botId: number, connection: Connection): () => void {
    this.#audienceExpected.add(botId);
    const account: ConnectedAccount = { connection, startedAt: this.#now(), compatibilityLifetime: new AbortController() };
    const previous = this.#connected.get(botId);
    this.#connected.set(botId, account);
    previous?.compatibilityLifetime.abort();
    previous?.connection.retireMemberDisplay?.();
    if (this.#profilesRequested) this.#requestNickname(botId, account);
    return () => {
      account.compatibilityLifetime.abort();
      if (this.#connected.get(botId) === account) this.#connected.delete(botId);
    };
  }

  /** A trusted plugin captures one live session; a reconnect never retargets old objects. */
  legacyPickAccount(botId: number) {
    const account = this.#connected.get(botId);
    if (!account || account.compatibilityLifetime.signal.aborted || account.connection.ownGroupCardAccount?.signal.aborted) return;
    return account.legacyPick ??= createOneBotLegacyPick({ botId,
      signal: account.connection.ownGroupCardAccount
        ? AbortSignal.any([account.compatibilityLifetime.signal, account.connection.ownGroupCardAccount.signal]) : account.compatibilityLifetime.signal,
      current: () => this.#connected.get(botId) === account,
      nickname: () => account.nickname ?? account.connection.ownGroupCardAccount?.nickname,
      request: (request, signal) => account.connection.calls.requestLegacyPick(account.connection.send, request, signal),
    });
  }

  transport(): GroupTransport {
    return Object.freeze({
      onlineBots: () => this.onlineBots(),
      listGroups: (botId: number) => this.listGroups(botId),
      sendGroup: (botId: number, groupId: number, content: MessageReply) => this.sendGroup(botId, groupId, content),
      deleteMessage: (botId: number, messageId: number) => this.deleteMessage(botId, messageId),
    });
  }

  onlineBots(): readonly number[] {
    return [...this.#connected.keys()].sort((left, right) => left - right);
  }

  onlineBindings(): { id: number; startedAt: number }[] {
    return Array.from(this.#connected, ([id, { startedAt }]) => ({ id, startedAt }));
  }

  onlineProfiles(): { id: number; startedAt: number; nickname?: string }[] {
    this.#profilesRequested = true;
    return Array.from(this.#connected, ([id, account]) => {
      this.#requestNickname(id, account);
      return { id, startedAt: account.startedAt, nickname: account.nickname ?? account.connection.ownGroupCardAccount?.nickname };
    });
  }

  #requestNickname(id: number, account: ConnectedAccount): void {
    const { calls, send, ownGroupCardAccount: owner } = account.connection;
    if (account.nicknameRequested || !owner || owner.signal.aborted || owner.nickname) return;
    account.nicknameRequested = true;
    void calls.loginNickname(send, id, owner.signal).then(nickname => {
      if (this.#connected.get(id) === account && !owner.signal.aborted) account.nickname = nickname;
    }, () => {});
  }

  ownGroupCardAccounts(): readonly OwnGroupCardAccount[] {
    return [...this.#connected.values()].flatMap(({ connection }) => {
      const account = connection.ownGroupCardAccount;
      return account && !account.signal.aborted ? [account] : [];
    });
  }

  async timedWholeMute(binding: TimedGroupMuteBinding, signal: AbortSignal, isMaster: () => boolean): Promise<TimedGroupMuteResult> {
    const { botId, groupId } = binding;
    const account = this.#connected.get(botId);
    if (!account || binding.adapter !== "onebot") return "unavailable";
    const { calls, send } = account.connection;
    return runTimedWholeMute(binding, {
      active: () => !signal.aborted && this.#connected.get(botId) === account,
      role: id => calls.getGroupRole(send, groupId, id, true, signal),
      isMaster,
      write: enabled => calls.setGroupWholeMute(send, groupId, enabled, signal),
    });
  }

  statusProfile(id: number) {
    const account = this.#connected.get(id);
    if (!account) return;
    const { calls, send, ownGroupCardAccount: owner } = account.connection;
    return {
      connection: owner?.signal,
      async profile(signal: AbortSignal) {
        const [nickname, info] = await Promise.all([
          calls.loginNickname(send, id, signal).catch(() => undefined),
          calls.statusVersion(send, signal).catch(() => undefined),
        ]);
        return { nickname: nickname ?? account.nickname ?? owner?.nickname, info };
      },
    };
  }

  onlineAccounts(): readonly { readonly id: number; readonly seconds: number }[] {
    const now = this.#now();
    return this.onlineBindings().sort((left, right) => left.id - right.id).map(({ id, startedAt }) => ({
      id, seconds: Math.max(0, Math.floor((now - startedAt) / 1_000)),
    }));
  }

  checkinNotifications(): readonly BotNotifications[] {
    return this.onlineBots().flatMap(botId => {
      const account = this.#connected.get(botId);
      if (!account) return [];
      const { calls, send } = account.connection;
      const active = () => this.#connected.get(botId) === account;
      const deliver = async (target: { user_id: number } | { group_id: number }, reply: MessageReply) => {
        const message = encodeOneBotReply(reply);
        if (!active() || message === undefined) return "rejected" as const;
        return calls.sendConfirmed(send, target, message);
      };
      const sendForward: NonNullable<BotNotifications["sendForward"]> = async ({ groupId, userId }, nodes) => {
        const messages = encodeOneBotForward(nodes, botId);
        const targetId = groupId ?? userId;
        if (!active() || !messages || !Number.isSafeInteger(targetId) || targetId < 1) return "rejected";
        return calls.sendForwardConfirmed(send, groupId === undefined ? { user_id: targetId } : { group_id: targetId }, messages);
      };
      return [{
        botId,
        isFriend: async (userId: number) => active() && await calls.isFriend(send, userId) && active(),
        async friendship(userId: number) {
          if (!active()) return;
          const result = await calls.friendship(send, userId).catch(() => undefined);
          if (active()) return result;
        },
        isGroupMember: async (groupId: number, userId: number) =>
          active() && await calls.getGroupRole(send, groupId, userId, true) !== undefined && active(),
        sendPrivate: (userId: number, reply: MessageReply) => deliver({ user_id: userId }, reply),
        sendGroup: (groupId: number, reply: MessageReply) => deliver({ group_id: groupId }, reply),
        sendForward,
      }];
    });
  }

  audienceExpectedBots(): readonly number[] { return [...this.#audienceExpected].sort((a, b) => a - b); }

  audienceAccounts(): readonly CheckinAudienceContactAccount[] {
    return [...this.#connected].map(([botId, account]) => {
      const { calls, send, ownGroupCardAccount } = account.connection;
      const current = () => this.#connected.get(botId) === account && ownGroupCardAccount?.signal.aborted !== true;
      return {
        adapter: "onebot", botId, session: account, signal: ownGroupCardAccount?.signal, current,
        async friends(signal) {
          if (!current() || signal.aborted) return;
          const result = await calls.readCurrentFriendIds(send, signal).catch(() => undefined);
          if (current() && !signal.aborted) return result;
        },
        async groups(signal) {
          if (!current() || signal.aborted) return;
          const result = await calls.listGroups(send, signal).catch(() => undefined);
          if (current() && !signal.aborted) return result;
        },
        async members(groupId, signal) {
          if (!current() || signal.aborted) return;
          const result = await calls.listExportedGroupMembers(send, groupId, signal).catch(() => undefined);
          if (current() && !signal.aborted && result?.some(member => member.id === botId)) return new Set(result.map(member => member.id));
        },
      } satisfies CheckinAudienceContactAccount;
    });
  }

  async listGroups(botId: number): Promise<readonly GroupTarget[]> {
    const { calls, send } = this.#connection(botId);
    return calls.listGroups(send);
  }

  captureFileUpload(botId: number) {
    const current = this.#connected.get(botId);
    if (!current) return;
    const { calls, send } = current.connection;
    return (target: { group_id: number } | { user_id: number }, file: ChatFile, signal: AbortSignal): Promise<ChatFileResult> =>
      signal.aborted || this.#connected.get(botId) !== current ? Promise.resolve("rejected") : calls.uploadFile(send, target, file, signal);
  }

  noticeAccounts(): readonly NoticeGroupAccount[] {
    return this.onlineBots().flatMap(botId => {
      const account = this.#connected.get(botId);
      if (!account) return [];
      const { calls, send } = account.connection;
      const check = (signal?: AbortSignal) => {
        if (signal?.aborted || this.#connected.get(botId) !== account) throw new NoticeNotSentError($t("lib.adapters.onebot-groups.text_9acbcc8dc4"));
      };
      return [{ botId, adapter: "onebot", async listGroups(signal) {
        check(signal);
        const targets = await calls.listGroups(send, signal);
        check(signal);
        return targets;
      }, async sendGroup(groupId, content, signal) {
        check(signal);
        const message = encodeOneBotReply(content);
        if (message === undefined || !Number.isSafeInteger(groupId) || groupId < 1) {
          throw new NoticeNotSentError($t("lib.adapters.onebot-groups.text_bd0c0d1cdd"));
        }
        let messageId: number | undefined;
        // A shutdown stops new sends, but the original connection can still confirm a send already on the wire.
        const status = await calls.sendConfirmed(send, { group_id: groupId }, message, undefined, id => { messageId = id; });
        if (status === "rejected") throw new NoticeNotSentError($t("lib.adapters.onebot-groups.text_c3ee1c1dec"));
        if (messageId === undefined) throw new Error($t("lib.adapters.onebot-groups.text_2b9d68f771"));
        return messageId;
      }, async recall(_groupId, messageId, signal) {
        check(signal);
        if (!Number.isSafeInteger(messageId)) throw new NoticeNotSentError($t("lib.adapters.onebot-groups.text_317cb8f97b"));
        const status = await calls.recallMessage(send, messageId);
        if (status === "rejected") throw new NoticeNotSentError($t("lib.adapters.onebot-groups.text_39712068e9"));
        if (status !== "confirmed") throw new Error($t("lib.adapters.onebot-groups.text_7018210e4f"));
      } } satisfies NoticeGroupAccount];
    });
  }

  async sendGroup(botId: number, groupId: number, content: MessageReply): Promise<number> {
    const message = encodeOneBotReply(content);
    if (message === undefined || !Number.isSafeInteger(groupId) || groupId < 1) {
      throw new OneBotNotSentError($t("lib.adapters.onebot-groups.text_b85bb61da8"));
    }
    const { calls, send } = this.#connection(botId);
    return calls.sendGroup(send, groupId, message);
  }

  async sendPrivate(botId: number, userId: number, content: MessageReply): Promise<boolean> {
    const message = encodeOneBotReply(content);
    if (message === undefined || !Number.isSafeInteger(userId) || userId < 1) {
      throw new OneBotNotSentError($t("lib.adapters.onebot-groups.text_3d754ab22f"));
    }
    const { calls, send } = this.#connection(botId);
    return calls.replyWithConfirmation(send, { message_type: "private", user_id: userId, message, auto_escape: true });
  }

  async deleteMessage(botId: number, messageId: number): Promise<void> {
    if (!Number.isSafeInteger(messageId)) throw new OneBotNotSentError($t("lib.adapters.onebot-groups.text_60cd785a4b"));
    const { calls, send } = this.#connection(botId);
    await calls.deleteMessage(send, messageId);
  }

  #connection(botId: number): Connection {
    const account = this.#connected.get(botId);
    if (!account) throw new OneBotNotSentError($t("lib.adapters.onebot-groups.text_690b9e32ac"));
    return account.connection;
  }
}
