/** Trusted in-process compatibility only; this is not an HTTP action dispatcher. */
export type OneBotLegacyPickAction = "send_poke" | "set_msg_emoji_like" | "fetch_emoji_like";
export interface OneBotLegacyPickRequest {
  readonly action: OneBotLegacyPickAction;
  readonly params: Readonly<Record<string, unknown>>;
}
export interface OneBotLegacyPickReceipt extends Readonly<Record<string, unknown>> {
  readonly status: "ok";
  readonly retcode: 0;
  readonly data?: unknown;
}
type Identifier = number | string;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function identifier(value: Identifier, message = false): number {
  const number = typeof value === "string" && /^-?\d{1,16}$/u.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || !message && number < 1) throw new TypeError("onebot-pick-invalid-id");
  return number;
}
function emoji(value: Identifier): string {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new TypeError("onebot-pick-invalid-emoji");
  const id = String(value);
  if (!/^\d{1,20}$/u.test(id)) throw new TypeError("onebot-pick-invalid-emoji");
  return id;
}
function options(value: unknown): Readonly<Record<string, string | number | boolean | null>> {
  if (value === undefined) return {};
  if (!record(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError("onebot-pick-invalid-options");
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
  if (entries.length > 16) throw new TypeError("onebot-pick-options-limit");
  const result: Record<string, string | number | boolean | null> = Object.create(null);
  for (const [key, property] of entries) {
    if (!property.enumerable) continue;
    if (!["message_id", "emoji_id", "__proto__", "constructor", "prototype"].includes(key) &&
        /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u.test(key) && "value" in property) {
      const item: unknown = property.value;
      if (item === null || typeof item === "boolean" || typeof item === "string" && item.length <= 4096 ||
          typeof item === "number" && Number.isSafeInteger(item)) {
        if (["count", "limit", "page_size"].includes(key) && (typeof item !== "number" || item < 1 || item > 100)) throw new TypeError("onebot-pick-page-limit");
        result[key] = item;
        continue;
      }
    }
    throw new TypeError("onebot-pick-invalid-options");
  }
  return result;
}
function reactionUsers(value: unknown) {
  if (!record(value) || typeof value.isLastPage !== "boolean" || !Array.isArray(value.emojiLikesList) || value.emojiLikesList.length > 1000)
    throw new TypeError("onebot-pick-invalid-reaction-users");
  const users = value.emojiLikesList.map((item: unknown) => {
    if (!record(item) || !(typeof item.tinyId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(item.tinyId) ||
        typeof item.tinyId === "number" && Number.isSafeInteger(item.tinyId) && item.tinyId > 0) ||
        typeof item.nickName !== "string" || item.nickName.length > 256 || typeof item.headUrl !== "string" || item.headUrl.length > 4096)
      throw new TypeError("onebot-pick-invalid-reaction-user");
    return { ...item, id: item.tinyId, nickname: item.nickName, head_url: item.headUrl };
  });
  return { ...value, is_end: value.isLastPage, users };
}

/** Message arguments here are gateway message_id values, never ICQQ native seq values. */
export function createOneBotLegacyPick(input: {
  readonly botId: number;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
  readonly nickname?: () => string | undefined;
  readonly request: (request: OneBotLegacyPickRequest, signal: AbortSignal) => Promise<OneBotLegacyPickReceipt>;
}) {
  identifier(input.botId);
  const guard = () => {
    if (input.signal.aborted || !input.current()) throw new DOMException("onebot-legacy-scope-revoked", "AbortError");
  };
  async function request(action: OneBotLegacyPickAction, params: Readonly<Record<string, unknown>>) {
    guard();
    const receipt = await input.request({ action, params }, input.signal);
    guard();
    if (!record(receipt) || receipt.status !== "ok" || receipt.retcode !== 0) throw new Error("onebot-legacy-action-not-confirmed");
    return receipt;
  }
  function pickMember(groupId: Identifier, userId: Identifier) {
    guard();
    const group = identifier(groupId), user = identifier(userId);
    return Object.freeze({ get group_id() { guard(); return group; }, get user_id() { guard(); return user; },
      poke: () => request("send_poke", { group_id: group, user_id: user }),
    });
  }
  function pickFriend(userId: Identifier) {
    guard();
    const user = identifier(userId);
    return Object.freeze({ get user_id() { guard(); return user; },
      poke: () => request("send_poke", { user_id: user }),
    });
  }
  function pickGroup(groupId: Identifier) {
    guard();
    const group = identifier(groupId);
    return Object.freeze({ get group_id() { guard(); return group; },
      pickMember: (userId: Identifier) => pickMember(group, userId),
      pokeMember: (userId: Identifier) => request("send_poke", { group_id: group, user_id: identifier(userId) }),
      setReaction: (messageId: Identifier, emojiId: Identifier) => request("set_msg_emoji_like", {
        message_id: identifier(messageId, true), emoji_id: emoji(emojiId), set: true,
      }),
      delReaction: (messageId: Identifier, emojiId: Identifier) => request("set_msg_emoji_like", {
        message_id: identifier(messageId, true), emoji_id: emoji(emojiId), set: false,
      }),
      async getReactionUsers(messageId: Identifier, emojiId: Identifier, query?: unknown) {
        const extra = options(query);
        const receipt = await request("fetch_emoji_like", { ...extra, message_id: identifier(messageId, true), emoji_id: emoji(emojiId) });
        return reactionUsers(receipt.data);
      },
    });
  }
  return Object.freeze({
    get uin() { guard(); return input.botId; },
    get self_id() { guard(); return input.botId; },
    get nickname() { guard(); return input.nickname?.(); },
    pickFriend, pickMember, pickGroup,
  });
}
