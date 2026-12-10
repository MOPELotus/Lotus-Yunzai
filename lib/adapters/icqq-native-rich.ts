import type { MessageReply } from "../messages.ts";
import type { ProtocolButton } from "./optional-protocol.ts";
import { encodeOneBotReply } from "./onebot-message.ts";
export interface IcqqNativeButton {
  readonly id?: string;
  readonly render_data: { readonly label: string; readonly visited_label: string; readonly style: 0 | 1 };
  readonly action: { readonly type: 0 | 1 | 2; readonly data: string; readonly permission: { readonly type: 0 | 1 | 2; readonly specify_user_ids?: readonly string[] };
    readonly reply?: boolean; readonly enter?: boolean; readonly unsupport_tips: string };
}
/** Explicit native message inputs. Official Bot template IDs require its own adapter and cannot be guessed here. */
export type IcqqNativeRichPart =
  | { readonly type: "button"; readonly content: { readonly appid: number; readonly rows: readonly { readonly buttons: readonly IcqqNativeButton[] }[] } }
  | { readonly type: "keyboard"; readonly appId: number; readonly rows: readonly { readonly buttons: readonly ProtocolButton[] }[] }
  | { readonly type: "markdown"; readonly content: string; readonly config?: { readonly unknown?: number; readonly time: number; readonly token: string } }
  | { readonly type: "dice" | "rps"; readonly id?: number }
  | { readonly type: "sface" | "poke"; readonly id: number; readonly text?: string }
  | { readonly type: "bface"; readonly file: string; readonly text: string }
  | { readonly type: "mirai"; readonly data: string }
  | { readonly type: "json"; readonly data: string | Readonly<Record<string, unknown>> }
  | { readonly type: "xml"; readonly data: string; readonly id?: number }
  | { readonly type: "location"; readonly address: string; readonly lat: number; readonly lng: number; readonly name?: string; readonly id?: string }
  | { readonly type: "share"; readonly url: string; readonly title: string; readonly summary?: string; readonly content?: string; readonly image?: string }
  | { readonly type: "flash"; readonly file: Uint8Array };
export type IcqqRichResult = { readonly status: "accepted"; readonly messageId?: number } | { readonly status: "rejected" | "unknown" | "unsupported" };
export type IcqqRichRecipient = { readonly group_id: number } | { readonly user_id: number; readonly temp_group_id?: number; readonly temp_source_message_id?: number };
export interface IcqqRichSendOptions { readonly quoteId?: number; readonly requireReceipt?: boolean }
export type IcqqLocalRichSender = (target: IcqqRichRecipient, reply: MessageReply, options: IcqqRichSendOptions, signal: AbortSignal) => Promise<IcqqRichResult>;
export const nativeRichTypes = new Set(["markdown", "keyboard", "button", "dice", "rps", "sface", "poke", "bface", "mirai", "json", "xml", "location", "share", "flash"]);
export function hasIcqqNativeRich(reply: MessageReply): boolean { return (Array.isArray(reply) ? reply : [reply]).some(part => !!part && typeof part === "object" && nativeRichTypes.has(part.type)); }
const row = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number, empty = false): v is string => typeof v === "string" && v.isWellFormed() && (empty || !!v.trim()) &&
  Buffer.byteLength(v) <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v);
const numeric = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
function publicUrl(value: unknown): value is string {
  if (!text(value, 4096)) return false; const url = URL.parse(value);
  return !!url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port &&
    !["localhost", "localhost.localdomain"].includes(url.hostname.toLowerCase()) && !/^\[|^[\d.]+$/u.test(url.hostname) && url.hostname.includes(".");
}
function plain(value: unknown): unknown {
  let nodes = 0; const seen = new Set<object>();
  function visit(v: unknown, depth: number): unknown {
    if (++nodes > 2048 || depth > 16) throw 0;
    if (v === null || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && Buffer.byteLength(v) <= 262144) return v;
    if (!v || typeof v !== "object" || seen.has(v) || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw 0;
    seen.add(v); const out: unknown[] | Record<string, unknown> = Array.isArray(v) ? [] : Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
      if (!descriptor.enumerable) continue; if (!("value" in descriptor)) throw 0; (out as Record<string, unknown>)[key] = visit(descriptor.value, depth + 1);
    }
    seen.delete(v); return out;
  }
  try { const result = visit(value, 0); return JSON.stringify(result).length <= 262144 ? result : undefined; } catch { return; }
}
function button(input: unknown): Record<string, unknown> | undefined {
  if (!row(input) || !row(input.render_data) || !row(input.action) || !row(input.action.permission)) return;
  const render = input.render_data, action = input.action, permission = input.action.permission as Record<string, unknown>;
  if (input.id !== undefined && !text(input.id, 128) || !text(render.label, 128) || !text(render.visited_label, 128, true) || !numeric(render.style, 0, 1) ||
      !numeric(action.type, 0, 2) || !text(action.data, 2048) || !text(action.unsupport_tips, 256, true) || !numeric(permission.type, 0, 2) ||
      action.enter !== undefined && typeof action.enter !== "boolean" || action.reply !== undefined && typeof action.reply !== "boolean") return;
  if (action.type === 0 && !publicUrl(action.data)) return;
  let ids: string[] | undefined;
  if (permission.type === 0) {
    if (!Array.isArray(permission.specify_user_ids) || !permission.specify_user_ids.length || permission.specify_user_ids.length > 25 ||
        !permission.specify_user_ids.every(id => typeof id === "string" && /^[1-9]\d{0,15}$/u.test(id) && Number.isSafeInteger(Number(id)))) return;
    ids = [...permission.specify_user_ids]; if (new Set(ids).size !== ids.length) return;
  } else if (permission.specify_user_ids !== undefined) return;
  return { ...(input.id !== undefined && { id: input.id }), render_data: { label: render.label, visited_label: render.visited_label, style: render.style },
    action: { type: action.type, data: action.data, unsupport_tips: action.unsupport_tips, permission: { type: permission.type, ...(ids && { specify_user_ids: ids }) },
      ...(action.enter !== undefined && { enter: action.enter }), ...(action.reply !== undefined && { reply: action.reply }) } };
}
/** White-list one part and convert it to SDK data without importing the restricted package into the host. */
export function decodeIcqqNativeRichPart(input: unknown): Record<string, unknown> | undefined {
  if (!row(input) || typeof input.type !== "string") return;
  const { type } = input;
  if (type === "markdown") {
    if (!text(input.content, 16384)) return;
    let config: Record<string, unknown> | undefined;
    if (input.config !== undefined) { const c = input.config;
      if (!row(c) || !numeric(c.time, 0) || !text(c.token, 4096, true) || !/^[\da-f]*$/iu.test(c.token) || c.token.length % 2 || c.unknown !== undefined && !numeric(c.unknown, 0, 255)) return;
      config = { time: c.time, token: c.token, ...(c.unknown !== undefined && { unknown: c.unknown }) };
    }
    return { type, content: input.content, ...(config && { config }) };
  }
  if (type === "keyboard") {
    if (!numeric(input.appId, 1, 0xffffffff) || !Array.isArray(input.rows)) return;
    const rows = input.rows.map(value => row(value) && Array.isArray(value.buttons) ? { buttons: value.buttons.map(value => {
      if (!row(value) || !row(value.action)) return;
      const a = value.action, p = row(a.permission) ? a.permission : { type: "all" };
      return { id: value.id, render_data: { label: value.label, visited_label: value.visitedLabel ?? value.label, style: value.style ?? 0 },
        action: { type: a.type === "url" ? 0 : a.type === "callback" ? 1 : a.type === "command" ? 2 : -1, data: a.data, enter: a.enter, reply: a.reply,
          unsupport_tips: value.label, permission: { type: p.type === "all" ? 2 : p.type === "admin" ? 1 : p.type === "users" ? 0 : -1, ...(p.ids !== undefined && { specify_user_ids: p.ids }) } } };
    }) } : undefined);
    return decodeIcqqNativeRichPart({ type: "button", content: { appid: input.appId, rows } });
  }
  if (type === "button") {
    const content = input.content; if (!row(content) || !numeric(content.appid, 1, 0xffffffff) || !Array.isArray(content.rows) || !content.rows.length || content.rows.length > 5) return;
    const ids = new Set<string>(), rows: unknown[] = [];
    for (const value of content.rows) {
      if (!row(value) || !Array.isArray(value.buttons) || !value.buttons.length || value.buttons.length > 5) return;
      const buttons: unknown[] = [];
      for (const raw of value.buttons) { const b = button(raw); if (!b || typeof b.id === "string" && ids.has(b.id)) return; if (typeof b.id === "string") ids.add(b.id); buttons.push(b); }
      rows.push({ buttons });
    }
    return { type, content: { appid: content.appid, rows } };
  }
  if (type === "dice" || type === "rps") return input.id === undefined || numeric(input.id, 1, type === "dice" ? 6 : 3) ? { type, ...(input.id !== undefined && { id: input.id }) } : undefined;
  if (type === "sface" || type === "poke") return numeric(input.id, 0, type === "poke" ? 6 : 999999) && (input.text === undefined || text(input.text, 256, true)) ? { type, id: input.id, ...(input.text !== undefined && { text: input.text }) } : undefined;
  if (type === "bface") return typeof input.file === "string" && /^[\da-f]{64}\d{1,10}$/iu.test(input.file) && text(input.text, 256) ? { type, file: input.file, text: input.text } : undefined;
  if (type === "mirai") return text(input.data, 16384, true) ? { type, data: input.data } : undefined;
  if (type === "json") { let value = input.data; try { if (typeof value === "string") { if (value.length > 262144) return; value = JSON.parse(value); } } catch { return; }
    const data = plain(value); return row(data) ? { type, data } : undefined; }
  if (type === "xml") return text(input.data, 262144) && (input.id === undefined || numeric(input.id, 0, 255)) ? { type, data: input.data, ...(input.id !== undefined && { id: input.id }) } : undefined;
  if (type === "location") {
    if (!text(input.address, 1024) || typeof input.lat !== "number" || !Number.isFinite(input.lat) || input.lat < -90 || input.lat > 90 ||
        typeof input.lng !== "number" || !Number.isFinite(input.lng) || input.lng < -180 || input.lng > 180 ||
        input.name !== undefined && !text(input.name, 256, true) || input.id !== undefined && !text(input.id, 128, true)) return;
    // SDK's location helper rejects zero coordinates; the map card contract itself accepts them.
    return { type: "json", data: { app: "com.tencent.map", ver: "1.0.3.5", view: "LocationShare", from: 1,
      config: { forward: true, type: "card", autosize: true }, prompt: "[应用]地图", desc: "地图", meta: { "Location.Search": { from: "plusPanel", id: input.id ?? "",
        lat: input.lat, lng: input.lng, address: input.address, name: input.name ?? input.address } } } };
  }
  if (type === "share") {
    if (!publicUrl(input.url) || !text(input.title, 256)) return;
    const out: Record<string, unknown> = { type, url: input.url, title: input.title };
    for (const key of ["summary", "content"]) { if (input[key] !== undefined) { if (!text(input[key], 2048, true)) return; out[key] = input[key]; } }
    if (input.image !== undefined) { if (!publicUrl(input.image)) return; out.image = input.image; } return out;
  }
  if (type === "flash") return input.file instanceof Uint8Array && input.file.length > 0 && input.file.length <= 16 * 1024 * 1024 ? { type, file: Buffer.from(input.file) } : undefined;
}
export function encodeIcqqNativeRichReply(reply: MessageReply): readonly { readonly type: string; readonly data: Record<string, unknown> }[] | undefined {
  const parts = Array.isArray(reply) ? reply : [reply]; if (!parts.length || parts.length > 128) return;
  const out: { type: string; data: Record<string, unknown> }[] = [];
  for (const part of parts) {
    if (typeof part === "object" && part && nativeRichTypes.has(part.type)) {
      const value = decodeIcqqNativeRichPart(part); if (!value) return;
      if (["share", "location", "json", "xml", "poke", "flash"].includes(part.type) && parts.length !== 1) return;
      out.push({ type: "icqq_native_rich", data: { payload: value } });
    } else {
      const value = encodeOneBotReply(part); if (value === undefined) return;
      if (typeof value === "string") out.push({ type: "text", data: { text: value } }); else out.push(...value);
    }
  }
  return out;
}

export function encodeIcqqNativeForward(nodes: readonly MessageReply[], selfId: number, senderName = "Lotus-Yunzai") {
  if (!nodes.length || nodes.length > 100 || !numeric(selfId, 1) || !text(senderName, 256)) return;
  const messages = [];
  for (const node of nodes) {
    const content = encodeIcqqNativeRichReply(node); if (!content || content.some(part => part.type === "icqq_native_rich" && row(part.data.payload) && part.data.payload.type === "share")) return;
    messages.push({ type: "node", data: { uin: String(selfId), name: senderName, content } });
  }
  return messages;
}
