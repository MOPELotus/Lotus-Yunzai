import { decodeChatFileBytes } from "../chat-files.ts";
import type { LocalOneBotActionResult } from "./onebot.ts";

type Row = Readonly<Record<string, unknown>>;
export interface IcqqNativeActionClient {
  readonly uin: number;
  getStrangerInfo?(user: number): Promise<unknown>;
  getGroupMemberList?(group: number, noCache?: boolean): Promise<Map<number, unknown>>;
  getChatHistory?(providerMessageId: string, count?: number): Promise<unknown[]>;
  setGroupName?(group: number, name: string): Promise<boolean>;
  setGroupLeave?(group: number): Promise<boolean>;
  setGroupSpecialTitle?(group: number, user: number, title: string, duration?: number): Promise<boolean>;
  deleteFriend?(user: number, block?: boolean): Promise<boolean>;
  sendLike?(user: number, count?: number): Promise<boolean>;
  setNickname?(name: string): Promise<boolean>;
  setGender?(gender: 0 | 1 | 2): Promise<boolean>;
  setSignature?(signature: string): Promise<boolean>;
  setOnlineStatus?(status: number, extStatus?: number, batteryStatus?: number): Promise<boolean>;
  setAvatar?(bytes: Buffer): Promise<void>;
  setGroupPortrait?(group: number, bytes: Buffer): Promise<void>;
  pickGroup?(group: number, strict?: boolean): unknown;
}
export interface IcqqObservedEssenceMessage { readonly group: number; readonly seq: number; readonly rand: number }
export interface IcqqNativeActionOptions {
  readonly resolvePrivateHistoryMessage?: (localMessageId: number, peer: number) => string | undefined;
  readonly normalizeHistoryMessage?: (raw: unknown) => Readonly<Record<string, unknown>> | undefined;
  readonly resolveEssenceMessage?: (localMessageId: number) => IcqqObservedEssenceMessage | undefined;
}
const row = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const numeric = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const groupId = (v: unknown): number | undefined => numeric(v) ? v : typeof v === "string" && /^[1-9]\d{0,15}$/u.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : undefined;
const bounded = (v: unknown, max: number, empty = false): v is string => typeof v === "string" && v.isWellFormed() &&
  (empty || !!v.trim()) && Buffer.byteLength(v) <= max && !/[\u0000-\u001f\u007f]/u.test(v);
const rejected = (): LocalOneBotActionResult => ({ status: "failed", retcode: 1404 });
const unknown = (): LocalOneBotActionResult => ({ status: "unknown", retcode: 1500 });
function avatar(value: unknown): Buffer | undefined {
  // The SDK accepts arbitrary paths/URLs, but this trusted bridge only accepts host inline image bytes.
  if (typeof value !== "string" || !value.startsWith("base64://")) return;
  const data = decodeChatFileBytes(value);
  if (!data || data.length > 10 * 1024 * 1024) return;
  const bytes = Buffer.from(data);
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return bytes;
}
async function wait<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
/** SDK 1.13.8 actions. The caller remains responsible for normal host authorization. */
export function createIcqqNativeActions(account: number, native: IcqqNativeActionClient, online: () => boolean,
  options: IcqqNativeActionOptions = {}) {
  const actions = new Set(["set_group_name", "set_group_leave", "set_group_special_title", "delete_friend", "send_like", "set_qq_profile",
    "set_self_longnick", "set_online_status", "set_qq_avatar", "set_group_portrait", "set_essence_msg", "delete_essence_msg", "_del_group_notice", "get_stranger_info", "get_group_shut_list", "get_friend_msg_history"]);
  return async (action: string, params: Row, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> => {
    if (!actions.has(action)) return;
    const active = () => !signal.aborted && native.uin === account && online();
    if (!active()) return rejected();
    if (action === "get_friend_msg_history") {
      const peer = groupId(params.user_id);
      if (!peer || !numeric(params.message_seq) || !native.getChatHistory || !options.resolvePrivateHistoryMessage || !options.normalizeHistoryMessage ||
          typeof params.count !== "number" || !Number.isSafeInteger(params.count) || params.count < 1 || params.count > 20) return rejected();
      const source = options.resolvePrivateHistoryMessage(params.message_seq, peer);
      if (!source) return rejected();
      try {
        const rows = await wait(native.getChatHistory(source, params.count), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (!active() || !Array.isArray(rows) || rows.length > 20) return unknown();
        const messages: Row[] = [];
        for (const value of rows) {
          if (!row(value) || value.message_type !== "private" || typeof value.message_id !== "string" || !value.message_id ||
              !((value.from_id === account && value.to_id === peer) || (value.from_id === peer && value.to_id === account))) return unknown();
          const normalized = options.normalizeHistoryMessage(value);
          if (!normalized || normalized.message_type !== "private" || normalized.self_id !== account) return unknown();
          messages.push(normalized);
        }
        return { status: "ok", data: { messages } };
      } catch { return unknown(); }
    }
    if (action === "get_group_shut_list") {
      const group = groupId(params.group_id);
      if (!group || !native.getGroupMemberList) return rejected();
      try {
        // SDK getMuteMemberList formats timestamps to local minute precision. Fresh member records retain exact seconds.
        const members = await wait(native.getGroupMemberList(group, true), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (!active() || !(members instanceof Map) || members.size > 10_000) return unknown();
        const output: Row[] = [];
        for (const [user, value] of members) {
          if (!numeric(user) || !row(value) || value.user_id !== user || (value.group_id !== undefined && value.group_id !== group) ||
              typeof value.shutup_time !== "number" || !Number.isSafeInteger(value.shutup_time) || value.shutup_time < 0) return unknown();
          if (value.shutup_time <= Date.now() / 1000) continue;
          output.push({ group_id: group, uin: user, shutUpTime: value.shutup_time,
            ...(value.role === "owner" || value.role === "admin" || value.role === "member" ? { role: { owner: 4, admin: 3, member: 2 }[value.role] } : {}),
            ...(bounded(value.card, 512, true) && { cardName: value.card }), ...(bounded(value.nickname, 512, true) && { nick: value.nickname }) });
        }
        return { status: "ok", data: output };
      } catch { return unknown(); }
    }
    if (action === "get_stranger_info") {
      const user = groupId(params.user_id);
      if (!user || !native.getStrangerInfo) return rejected();
      try {
        const value = await wait(native.getStrangerInfo(user), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (!active() || !row(value) || value.user_id !== user || !bounded(value.nickname, 512, true)) return unknown();
        return { status: "ok", data: { user_id: user, nickname: value.nickname,
          ...(["male", "female", "unknown"].includes(value.sex as string) && { sex: value.sex }),
          ...(typeof value.age === "number" && Number.isSafeInteger(value.age) && value.age >= 0 && value.age <= 150 && { age: value.age }),
          ...(bounded(value.area, 512, true) && { area: value.area }) } };
      } catch { return unknown(); }
    }
    let perform: (() => Promise<unknown>) | undefined;
    let voidResult = false;
    let accountResult = false;
    const group = groupId(params.group_id);
    switch (action) {
      case "set_group_name":
        if (group && bounded(params.group_name, 256) && native.setGroupName) perform = () => native.setGroupName!(group, params.group_name as string);
        break;
      case "set_group_leave":
        if (group && params.is_dismiss !== true && (params.is_dismiss === undefined || params.is_dismiss === false) && native.setGroupLeave)
          perform = () => native.setGroupLeave!(group);
        break;
      case "set_group_special_title":
        if (group && numeric(params.user_id) && bounded(params.special_title, 256, true) && native.setGroupSpecialTitle &&
            (params.duration === undefined || params.duration === -1 || typeof params.duration === "number" && Number.isSafeInteger(params.duration) && params.duration >= 0))
          perform = () => native.setGroupSpecialTitle!(group, params.user_id as number, params.special_title as string, params.duration as number | undefined ?? -1);
        break;
      case "delete_friend":
        if (numeric(params.user_id) && native.deleteFriend) { accountResult = true;
          // SDK defaults block=true; deleting a friend must not silently add a blacklist entry.
          perform = () => native.deleteFriend!(params.user_id as number, false); }
        break;
      case "send_like":
        if (numeric(params.user_id) && typeof params.times === "number" && Number.isSafeInteger(params.times) && params.times >= 1 && params.times <= 20 && native.sendLike)
          perform = () => native.sendLike!(params.user_id as number, params.times as number);
        break;
      case "set_qq_profile": {
        accountResult = true;
        if (Object.keys(params).some(key => key !== "nickname" && key !== "sex")) break;
        if (params.sex === undefined && bounded(params.nickname, 128) && native.setNickname) perform = () => native.setNickname!(params.nickname as string);
        else if (bounded(params.nickname, 128) && ["0", "1", "2", 0, 1, 2].includes(params.sex as string | number) && native.setGender)
          // The host carries its existing nickname only for NapCat compatibility. Do not write it again.
          perform = () => native.setGender!(Number(params.sex) as 0 | 1 | 2);
        break;
      }
      case "set_self_longnick":
        accountResult = true;
        if (bounded(params.longNick, 1024, true) && native.setSignature) perform = () => native.setSignature!(params.longNick as string);
        break;
      case "set_online_status":
        if ([10, 11, 30, 31, 40, 41, 50, 60, 70].includes(params.status as number) && (params.ext_status === undefined || params.ext_status === 0) &&
            (params.battery_status === undefined || params.battery_status === 0) && native.setOnlineStatus)
          perform = () => native.setOnlineStatus!(({ 10: 11, 30: 31, 40: 41 } as Record<number, number>)[params.status as number] ?? params.status as number, 0, 0);
        break;
      case "set_qq_avatar": {
        const bytes = avatar(params.file);
        if (bytes && native.setAvatar) { perform = () => native.setAvatar!(bytes); voidResult = true; }
        break;
      }
      case "set_group_portrait": {
        const bytes = avatar(params.file);
        if (group && bytes && native.setGroupPortrait) { perform = () => native.setGroupPortrait!(group, bytes); voidResult = true; accountResult = true; }
        break;
      }
      case "set_essence_msg": case "delete_essence_msg": {
        const message = numeric(params.message_id) ? options.resolveEssenceMessage?.(params.message_id) : undefined;
        if (!message || !numeric(message.group) || !Number.isSafeInteger(message.seq) || message.seq < 0 || !Number.isSafeInteger(message.rand) || message.rand < 0) break;
        const target = native.pickGroup?.(message.group, true);
        const essence = row(target) && row(target.essence) ? target.essence : undefined;
        const method = essence?.[action === "set_essence_msg" ? "add" : "remove"];
        // Avoid deprecated SDK wrappers: they return a success string even when essence.add returned false.
        if (typeof method === "function") perform = () => method.call(essence, message.seq, message.rand);
        break;
      }
      case "_del_group_notice": {
        if (!group || !bounded(params.notice_id, 512)) break;
        const target = native.pickGroup?.(group, true);
        const announcement = row(target) && row(target.announcement) ? target.announcement : undefined;
        const method = announcement?.delete;
        if (typeof method === "function") perform = () => method.call(announcement, params.notice_id);
        break;
      }
    }
    if (!perform || !active()) return rejected();
    let submitted = false;
    try {
      // Exactly one SDK invocation; never retry after cancellation, transport errors or missing confirmations.
      const result = await wait(Promise.resolve().then(() => { if (!active()) throw new Error("icqq-action-cancelled-before-submit"); submitted = true; return perform!(); }), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (!active()) return unknown();
      if (voidResult ? result !== undefined : typeof result !== "boolean") return unknown();
      if (!voidResult && result === false) return { status: "failed", retcode: 1500 };
      return { status: "ok", data: accountResult ? { result: 0 } : null };
    } catch { return submitted ? unknown() : rejected(); }
  };
}
