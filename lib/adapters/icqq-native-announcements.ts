import type { LocalOneBotActionResult } from "./onebot.ts";
type Row = Readonly<Record<string, unknown>>;
export interface IcqqNativeAnnouncementClient { readonly uin: number; pickGroup(group: number, strict?: boolean): unknown }
const row = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value :
  typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.isWellFormed() &&
  Buffer.byteLength(value) <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const fail = (): LocalOneBotActionResult => ({ status: "failed", retcode: 1404 });
const unknown = (): LocalOneBotActionResult => ({ status: "unknown", retcode: 1500 });
async function wait<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => { const abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)); if (signal.aborted) abort(); });
}
/** Fixed SDK 1.13.8 single-channel announcement actions; never invoke its retrying add() compatibility wrapper. */
export function createIcqqNativeAnnouncements(account: number, native: IcqqNativeAnnouncementClient, online: () => boolean) {
  return async (action: string, params: Row, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> => {
    if (!["_get_group_notice", "_send_group_notice", "_del_group_notice"].includes(action)) return;
    const active = () => !signal.aborted && native.uin === account && online();
    const group = id(params.group_id); if (!active() || !group) return fail();

    try {
      const target = native.pickGroup(group, true), announcement = row(target) && row(target.announcement) ? target.announcement : undefined;
      if (!announcement || !active()) return fail();
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      if (action === "_get_group_notice") {
        if (typeof announcement.list !== "function") return fail();
        const rows = await wait(announcement.list.call(announcement), timeout);
        if (!active() || !Array.isArray(rows) || rows.length > 1000) return unknown();
        const ids = new Set<string>(), notices: Row[] = [];
        for (const entry of rows) {
          if (!row(entry)) return unknown();
          if (entry.send_to_new_member === true || entry.is_join_instruction === true) continue;
          const message = row(entry.msg) ? entry.msg : row(entry.message) ? entry.message : undefined;
          if (!text(entry.fid, 512) || !entry.fid.trim() || /[\r\n]/u.test(entry.fid) || ids.has(entry.fid) || !message || !text(message.text, 65_536)) return unknown();
          ids.add(entry.fid); notices.push({ group_id: group, notice_id: entry.fid, message: { text: message.text } });
        }
        return { status: "ok", data: notices };
      }
      let method: ((...args: unknown[]) => Promise<unknown>) | undefined, argument: string;
      if (action === "_send_group_notice") {
        if (!text(params.content, 16_384) || !params.content.trim() || params.image !== undefined ||
            (params.pinned !== undefined && params.pinned !== 0) || (params.type !== undefined && params.type !== 1) ||
            (params.is_show_edit_card !== undefined && params.is_show_edit_card !== 1) ||
            (params.tip_window_type !== undefined && params.tip_window_type !== 1) ||
            (params.confirm_required !== undefined && params.confirm_required !== 1)) return fail();
        // TypeScript-private in the fixed dependency, but an ordinary callable method in 1.13.8 JS.
        // Its public add() catches even network timeouts and rewrites through a second channel.
        if (typeof announcement.addNt !== "function") return fail();
        method = announcement.addNt as typeof method; argument = params.content;
      } else {
        if (!text(params.notice_id, 512) || !params.notice_id.trim() || /[\r\n]/u.test(params.notice_id) || typeof announcement.delete !== "function") return fail();
        method = announcement.delete as typeof method; argument = params.notice_id;
      }
      if (!method || !active()) return fail();
      const result = await wait(method.call(announcement, argument), timeout);
      if (!active() || typeof result !== "boolean") return unknown();
      return result ? { status: "ok", data: null } : { status: "failed", retcode: 1500 };
    } catch { return unknown(); }
  };
}
