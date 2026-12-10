import { nextProcessIcqqMessageId } from "./icqq-native-message-ids.ts";
import type { LocalOneBotActionResult } from "./onebot.ts";
type Row = Readonly<Record<string, unknown>>;
export interface IcqqNativeRequestClient {
  readonly uin: number;
  getSystemMsg?(): Promise<unknown[]>;
  setFriendAddRequest?(flag: string, approve: boolean, remark?: string, block?: boolean): Promise<boolean>;
  setGroupAddRequest?(flag: string, approve: boolean, reason?: string, block?: boolean): Promise<boolean>;
}
interface Entry {
  readonly local: number; readonly rawFlag: string; readonly kind: "friend" | "group"; readonly subtype: "add" | "invite";
  readonly user: number; readonly group?: number; readonly nickname?: string; readonly groupName?: string; readonly comment?: string;
  readonly expires: number; readonly time: number; emitted: boolean; settled: boolean; conflicted: boolean;
}
const row = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const text = (v: unknown, size: number) => typeof v === "string" && v.length <= size && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v) ? v : undefined;
const fail = (): LocalOneBotActionResult => ({ status: "failed", retcode: 1404 });
const uncertain = (): LocalOneBotActionResult => ({ status: "unknown", retcode: 1500 });
async function wait<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => { const abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)); if (signal.aborted) abort(); });
}
/** Never narrow an SDK 64-bit request sequence: retain its complete opaque flag behind a local receipt. */
export function createIcqqNativeRequests(account: number, native: IcqqNativeRequestClient, online: () => boolean,
  allocate: () => number = () => nextProcessIcqqMessageId(account), options: { readonly clock?: () => number } = {}) {
  const now = options.clock ?? (() => performance.now());
  const byRaw = new Map<string, Entry>(), byLocal = new Map<string, Entry>();
  const active = (signal?: AbortSignal) => !signal?.aborted && native.uin === account && online();
  function remember(value: unknown): Entry | undefined {
    if (!active() || !row(value) || (value.self_id !== undefined && value.self_id !== account) || value.post_type !== "request" || !id(value.user_id)) return;
    const kind = value.request_type, subtype = value.sub_type;
    const rawFlag = text(value.flag, 1024);
    if ((kind !== "group" && kind !== "friend") || !rawFlag || !rawFlag.trim() || /[\r\n]/u.test(rawFlag) ||
        (kind === "group" && (!id(value.group_id) || subtype !== "add" && subtype !== "invite")) || kind === "friend" && subtype !== "add") return;
    const key = JSON.stringify([kind, rawFlag]);
    const previous = byRaw.get(key);
    if (previous) {
      if (previous.user !== value.user_id || previous.group !== (kind === "group" ? value.group_id : undefined) || previous.subtype !== subtype) previous.conflicted = true;
      return previous.conflicted || previous.expires <= now() ? undefined : previous;
    }
    const local = allocate(); if (!id(local) || local > 2_147_483_647 || byLocal.has(String(local))) throw new Error("icqq-request-id");
    const entry: Entry = { local, rawFlag, kind, subtype: subtype as "add" | "invite", user: value.user_id,
      group: kind === "group" ? value.group_id as number : undefined, nickname: text(value.nickname, 256), groupName: text(value.group_name, 256),
      comment: text(value.comment, 2048), time: typeof value.time === "number" && Number.isSafeInteger(value.time) && value.time > 0 ? value.time : Math.floor(Date.now() / 1000),
      expires: now() + 30 * 60_000, emitted: false, settled: false, conflicted: false };
    byRaw.set(key, entry); byLocal.set(String(local), entry);
    if (byRaw.size > 1000) { const [oldKey, old] = byRaw.entries().next().value!; byRaw.delete(oldKey); byLocal.delete(String(old.local)); }
    return entry;
  }
  function observe(value: unknown): Row | undefined {
    const entry = remember(value); if (!entry || entry.emitted || entry.settled) return;
    entry.emitted = true;
    return { self_id: account, post_type: "request", request_type: entry.kind, sub_type: entry.subtype, user_id: entry.user,
      ...(entry.group && { group_id: entry.group }), flag: String(entry.local), time: entry.time,
      ...(entry.nickname !== undefined && { nickname: entry.nickname }), comment: entry.comment ?? "" };
  }
  async function execute(action: string, params: Row, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> {
    if (!["get_group_system_msg", "get_group_ignore_add_request", "set_friend_add_request", "set_group_add_request"].includes(action)) return;
    if (!active(signal)) return fail();
    if (action === "get_group_ignore_add_request") return fail(); // SDK merges legacy normal/risk screens without preserving classification.
    if (action === "get_group_system_msg") {
      if (!native.getSystemMsg || params.count !== undefined && (!id(params.count) || params.count > 1000)) return fail();
      try {
        const rows = await wait(native.getSystemMsg(), AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (!active(signal) || !Array.isArray(rows) || rows.length > 10_000) return uncertain();
        const joins: Row[] = [], invitations: Row[] = [], friends: Row[] = [];
        for (const value of rows.slice(0, Number(params.count ?? 100))) {
          const entry = remember(value); if (!entry || entry.conflicted || entry.settled) continue;
          const item = { request_id: entry.local, flag: String(entry.local), invitor_uin: entry.user, invitor_nick: entry.nickname,
            ...(entry.group && { group_id: entry.group, group_name: entry.groupName }), message: entry.comment ?? "", checked: false,
            risk_classification: "unknown" };
          if (entry.kind === "friend") friends.push(item); else if (entry.subtype === "invite") invitations.push(item); else joins.push(item);
        }
        return { status: "ok", data: { join_requests: joins, invited_requests: invitations, friend_requests: friends,
          complete: false, risk_classification: "unknown", unavailable_request_ids: [...byLocal.values()].filter(entry => entry.settled || entry.conflicted || entry.expires <= now()).map(entry => entry.local) } };
      } catch { return uncertain(); }
    }
    const entry = typeof params.flag === "string" ? byLocal.get(params.flag) : undefined;
    const kind = action === "set_friend_add_request" ? "friend" : "group";
    const detail = kind === "friend" ? params.remark ?? "" : params.reason ?? "";
    const method = kind === "friend" ? native.setFriendAddRequest : native.setGroupAddRequest;
    if (!entry || entry.kind !== kind || entry.conflicted || entry.settled || entry.expires <= now() ||
        typeof params.approve !== "boolean" || text(detail, 512) === undefined || typeof method !== "function" ||
        kind === "group" && params.sub_type !== entry.subtype || (params.group_id !== undefined && params.group_id !== entry.group) ||
        (params.user_id !== undefined && params.user_id !== entry.user)) return fail();
    entry.settled = true;
    try {
      const result = await wait(method.call(native, entry.rawFlag, params.approve, detail as string, false),
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (!active(signal) || typeof result !== "boolean") return uncertain();
      return result ? { status: "ok", data: null } : { status: "failed", retcode: 1500 };
    } catch { return uncertain(); }
  }
  return { observe, execute };
}
