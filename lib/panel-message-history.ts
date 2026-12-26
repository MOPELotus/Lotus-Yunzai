import { isSensitiveCheckinAudienceInput } from "./checkin-audience-private.ts";
import { hasHutaoDesktopSecret } from "./hutao-desktop-private.ts";
import { randomUUID } from "node:crypto";
import type { InboundSegment, MessageEvent, MessageReply } from "./messages.ts";
import { decodeChatFileBytes, readQqMessageSegmentMedia } from "./chat-files.ts";
import { readPanelJson } from "./panel.ts";
import { convertPanelMessageAudio } from "./panel-message-audio.ts";
import { decodeIcqqNativeRichPart } from "./adapters/icqq-native-rich.ts";

export const panelMessageHistoryPath = "/panel/api/messages";
export const panelMessageHistoryLimits = Object.freeze({ rows: 500, lifetimeMs: 30 * 60_000, pageSize: 50,
  mediaBytes: 8 * 1024 * 1024, retainedMediaBytes: 32 * 1024 * 1024, segments: 64, mediaPerRow: 8 });
export interface HistoryPart { type: string; text?: string; name?: string; mediaId?: string; details?: string; children?: HistoryPart[] }
export interface HistoryRow { id: string; timestamp: number; account: string; adapter: string; conversation: string;
  kind: "private" | "group" | "channel" | "temporary"; sender: string; senderName?: string; messageId: string;
  parts: HistoryPart[]; repeatable: boolean }
interface Media { type: "image" | "audio" | "video" | "file"; name?: string;
  read(signal: AbortSignal): Promise<Uint8Array | undefined>; cache?: { bytes: Uint8Array; mime: string }; retained: number }
interface Stored { row: HistoryRow; media: Map<string, Media>; reply: MessageEvent["reply"]; payload?: () => Promise<MessageReply | undefined>;
  signal: AbortSignal; repeatBusy?: boolean; lastRepeat: number; requestId?: string; result?: string }
type Endpoint = (request: Request, authorized: () => boolean) => Promise<Response>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown, max = 4096) => typeof value === "string" ? value.slice(0, max) :
  typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
const credential = /(?:ltoken|stoken|cookie_token|login_ticket|authorization|password|access_token|refresh_token|auth[_-]?key|api[_-]?key|(?:^|[;\s])(?:cookie|token)\s*[=:])\s*[=:]?/iu;
function sensitiveHistoryContent(value: unknown, depth = 0, budget = { remaining: 2048 }): boolean {
  if (--budget.remaining < 0 || depth > 16) return true;
  if (value instanceof Uint8Array) return false;
  if (typeof value === "string") {
    const text = value.slice(0, 16_384);
    return credential.test(text) || isSensitiveCheckinAudienceInput(text) || hasHutaoDesktopSecret(text);
  }
  if (Array.isArray(value)) return value.slice(0, 64).some(item => sensitiveHistoryContent(item, depth + 1, budget));
  return object(value) && Object.values(value).slice(0, 32).some(item => sensitiveHistoryContent(item, depth + 1, budget));
}
function details(value: unknown) {
  let budget = 4096;
  function visit(item: unknown, depth: number): unknown {
    if (budget <= 0 || depth > 3) return "…";
    if (typeof item === "string") { const text = item.slice(0, Math.min(1024, budget)); budget -= text.length;
      return credential.test(text) || /^(?:https?:|file:|base64:)/iu.test(text) ? "[redacted]" : text; }
    if (typeof item === "number" || typeof item === "boolean" || item === null) return item;
    if (item instanceof Uint8Array) return `[${item.byteLength} bytes]`;
    if (Array.isArray(item)) return item.slice(0, 16).map(child => visit(child, depth + 1));
    if (!object(item)) return undefined;
    return Object.fromEntries(Object.entries(item).slice(0, 24).filter(([key, child]) =>
      !/(?:token|cookie|pass|secret|auth|url|file|config)/iu.test(key) && typeof child !== "function")
      .map(([key, child]) => [key, visit(child, depth + 1)]));
  }
  return JSON.stringify(visit(value, 0));
}
function mediaMime(type: Media["type"], bytes: Uint8Array) {
  const header = Buffer.from(bytes.subarray(0, 16));
  if (type === "image") {
    if (header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
    if (header[0] === 255 && header[1] === 216 && header[2] === 255) return "image/jpeg";
    if (header.toString("ascii", 0, 6).match(/^GIF8[79]a$/u)) return "image/gif";
    if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return;
  }
  if (type === "video") {
    if (header.toString("ascii", 4, 8) === "ftyp") return "video/mp4";
    if (header.subarray(0, 4).equals(Buffer.from([26,69,223,163]))) return "video/webm";
    return;
  }
  return "application/octet-stream";
}
function mediaResponse(request: Request, bytes: Uint8Array, mime: string, name?: string) {
  const headers = new Headers({ "Content-Type": mime, "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "no-store" });
  if (name) headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name.replace(/[\r\n]/gu, "").slice(0, 200))}`);
  const range = request.headers.get("Range");
  let start = 0, end = bytes.length - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
    if (!match || !match[1] && !match[2]) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${bytes.length}` } });
    if (!match[1]) start = Math.max(0, bytes.length - Number(match[2]));
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= bytes.length) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${bytes.length}` } });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
  }
  headers.set("Content-Length", String(end - start + 1));
  return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes.subarray(start, end + 1)).buffer, { status: range ? 206 : 200, headers });
}
export function createPanelMessageHistory(options: { signal: AbortSignal; active?: () => boolean; now?: () => number }) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Stored>();
  let enabled = false, includePrivate = false, expiresAt = 0, revision = 0, retainedBytes = 0, mediaBusy = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const active = () => !options.signal.aborted && options.active?.() !== false;
  function drop(id: string) { const old = entries.get(id); if (!old) return;
    for (const media of old.media.values()) retainedBytes -= media.retained;
    entries.delete(id); }
  function clear() { entries.clear(); retainedBytes = 0; }
  function prune() {
    if (!active() || enabled && now() >= expiresAt) { enabled = false; expiresAt = 0; clear(); }
    for (const [id, stored] of entries) if (now() - stored.row.timestamp >= panelMessageHistoryLimits.lifetimeMs) drop(id);
  }
  const close = () => { clearTimeout(expiryTimer); enabled = false; expiresAt = 0; clear(); };
  options.signal.addEventListener("abort", close, { once: true });
  function capture(event: MessageEvent) {
    prune();
    if (!enabled || !active() || event.isDelegated || event.message_type === "terminal" || event.attachmentOnly ||
      event.message_type === "private" && !includePrivate || sensitiveHistoryContent(event.raw_message) || sensitiveHistoryContent(event.msg) || sensitiveHistoryContent(event.message)) return;
    const protocol = event.protocolMessage;
    const account = scalar(protocol?.scope.account ?? event.self_id, 200);
    const sender = scalar(protocol?.actor ?? event.user_id, 200);
    const conversationId = scalar(protocol?.conversation.id ?? (event.isGroup ? event.group_id : event.user_id), 200);
    if (!account || !sender || !conversationId || event.boundAccount === false) return;
    const kind = protocol?.conversation.kind ?? (event.message_type === "private" && event.sub_type !== "friend" && event.sub_type !== undefined ? "temporary" : event.message_type);
    const adapter = protocol ? `${protocol.scope.adapter}/${protocol.scope.instance}` : event.adapter ?? "qq";
    const row: HistoryRow = { id: randomUUID(), timestamp: now(), account, adapter,
      conversation: JSON.stringify([adapter, account, kind, protocol?.conversation.parentId ?? null, conversationId]),
      kind, sender, senderName: scalar(protocol?.actorProfile?.username ?? event.sender?.card ?? event.sender?.nickname, 200),
      messageId: scalar(protocol?.messageId ?? event.message_id, 200) ?? "", parts: [], repeatable: false };
    const signal = AbortSignal.any([options.signal, ...(event.privateCredentialSignal ? [event.privateCredentialSignal] : []),
      ...(event.profileOwner ? [event.profileOwner.signal] : [])]);
    const media = new Map<string, Media>();
    const reply = event.reply;
    const attachment = event.canReadAttachments === false ? undefined : event.attachment;
    let remaining = 16_384, segments = 0, canRepeat = true;
    const payload: (() => Promise<MessageReply | undefined>)[] = [];
    function register(type: Media["type"], fields: Record<string, unknown>, name?: string) {
      if (media.size >= panelMessageHistoryLimits.mediaPerRow || event.canReadAttachments === false) return;
      let inline = fields.file instanceof Uint8Array ? fields.file : fields.bytes instanceof Uint8Array ? fields.bytes :
        typeof fields.file === "string" && fields.file.startsWith("base64://") ? decodeChatFileBytes(fields.file) : undefined;
      if (inline && (!inline.byteLength || inline.byteLength > panelMessageHistoryLimits.mediaBytes || retainedBytes + inline.byteLength > panelMessageHistoryLimits.retainedMediaBytes)) return;
      if (inline) inline = new Uint8Array(inline);
      const source = { type, ...(typeof fields.file === "string" && fields.file.length <= 8192 && !inline ? { file: fields.file } : {}),
        ...(typeof fields.url === "string" && fields.url.length <= 8192 ? { url: fields.url } : {}),
        ...(typeof fields.getDownloadUrl === "function" ? { getDownloadUrl: fields.getDownloadUrl } : {}) };
      const reader = inline ? async () => inline : type === "file" && attachment ? (signal: AbortSignal) => attachment.read(signal) :
        source.getDownloadUrl !== undefined || source.url !== undefined || source.file !== undefined ?
          (signal: AbortSignal) => readQqMessageSegmentMedia(source, signal) : undefined;
      if (!reader) return;
      const id = randomUUID(), retained = inline?.byteLength ?? 0;
      retainedBytes += retained;
      media.set(id, { type, name, retained, read: reader });
      return id;
    }
    function parse(parts: unknown, depth = 0): HistoryPart[] {
      if (depth > 4 || remaining <= 0) { canRepeat = false; return []; }
      const list = Array.isArray(parts) ? parts : [parts];
      if (list.length > panelMessageHistoryLimits.segments) canRepeat = false;
      return list.slice(0, panelMessageHistoryLimits.segments).flatMap((part): HistoryPart[] => {
        if (++segments > panelMessageHistoryLimits.segments || remaining <= 0) { canRepeat = false; return []; }
        if (typeof part === "string") part = { type: "text", text: part };
        if (!object(part)) return [];
        const fields = object(part.data) ? part.data : part;
        const type = scalar(part.type, 64) ?? "unknown";
        if (type === "text") {
          if (typeof fields.text === "string" && fields.text.length > remaining) canRepeat = false;
          const text = (scalar(fields.text, remaining) ?? "").slice(0, remaining); remaining -= text.length;
          if (depth === 0) payload.push(async () => text);
          return [{ type, text }];
        }
        const displayType = type === "record" ? "audio" : type === "at" || type === "mention_all" ? "mention" : type;
        const out: HistoryPart = { type: displayType };
        const value = scalar(fields.qq ?? fields.id ?? fields.user_id ?? fields.face_id ?? fields.message_seq, 200);
        if (displayType === "mention" || type === "face" || type === "reply") {
          out.text = type === "mention_all" ? "all" : value;
          if (depth === 0 && value && type !== "reply") payload.push(async () => displayType === "mention" ? { type: "at", qq: value } : { type: "face", id: value });
          else if (type !== "reply") canRepeat = false;
        } else if (["image", "audio", "video", "file"].includes(displayType)) {
          out.name = scalar(fields.name ?? fields.filename ?? fields.file_name, 200) ?? (displayType === "file" ? attachment?.name : undefined);
          out.mediaId = register(displayType as Media["type"], fields, out.name);
          if (depth === 0 && out.mediaId && displayType !== "file") {
            const id = out.mediaId;
            payload.push(async () => { const bytes = await media.get(id)?.read(signal); if (!bytes || bytes.byteLength > panelMessageHistoryLimits.mediaBytes) return;
              if (displayType === "audio") return { type: "record", file: bytes };
              if (displayType === "image") return { type: "image", file: bytes };
              if (displayType === "video") return { type: "video", file: bytes }; });
          } else canRepeat = false;
        } else if (type === "node" || type === "forward") {
          out.type = "node"; const children = fields.messages ?? fields.content ?? fields.message;
          out.children = Array.isArray(children) ? children.slice(0, 16).flatMap(child => parse(object(child) ? child.message ?? child.content ?? child : child, depth + 1)) : [];
          out.details = details(fields); canRepeat = false;
        } else {
          out.text = scalar(fields.content ?? fields.text ?? fields.title ?? fields.address, Math.min(remaining, 4096));
          remaining -= out.text?.length ?? 0;
          out.details = details(fields);
          const richCandidate = { ...part }; delete richCandidate.config;
          const rich = depth === 0 && list.length === 1 && ["markdown", "json", "xml", "location", "share", "dice", "rps", "sface", "bface", "mirai"].includes(type)
            ? decodeIcqqNativeRichPart(richCandidate) : undefined;
          if (rich && JSON.stringify(rich).length <= 16_384) {
            const immutable = JSON.parse(JSON.stringify(rich)) as MessageReply;
            payload.push(async () => immutable);
          } else canRepeat = false;
        }
        return [out];
      });
    }
    row.parts = parse(event.message);
    if (!row.parts.length || sensitiveHistoryContent(row.parts)) { for (const item of media.values()) retainedBytes -= item.retained; return; }
    row.repeatable = canRepeat && payload.length > 0 && !signal.aborted;
    const build = async () => { const parts = await Promise.all(payload.map(part => part()));
      if (parts.some(part => part === undefined)) return;
      return parts.flatMap(part => Array.isArray(part) ? part : [part]) as MessageReply; };
    entries.set(row.id, { row, media, reply, signal, payload: row.repeatable ? build : undefined, lastRepeat: -Infinity });
    while (entries.size > panelMessageHistoryLimits.rows) drop(entries.keys().next().value!);
  }
  const failed = (code: string, status = 400) => Response.json({ code }, { status });
  const endpoint: Endpoint = async (request, authorized) => {
    prune();
    if (!active() || !authorized()) return failed("unauthorized", 401);
    const path = new URL(request.url).pathname, suffix = path.slice(panelMessageHistoryPath.length);
    if (!suffix && request.method === "GET") {
      const query = new URL(request.url).searchParams;
      const page = Math.max(1, Math.min(10000, Number(query.get("page") ?? 1) | 0));
      const search = (query.get("q") ?? "").slice(0, 200).toLocaleLowerCase();
      const kind = query.get("kind"), conversation = query.get("conversation");
      const rows = [...entries.values()].reverse().map(({ row, signal }) => ({ ...row, repeatable: row.repeatable && !signal.aborted }));
      const conversations = [...new Map(rows.map(row => [row.conversation, { key: row.conversation, account: row.account,
        adapter: row.adapter, kind: row.kind, id: JSON.parse(row.conversation)[4] as string }])).values()];
      const filtered = rows.filter(row => (!kind || row.kind === kind) && (!conversation || row.conversation === conversation) &&
        (!search || `${row.sender} ${row.senderName ?? ""} ${JSON.stringify(row.parts)}`.toLocaleLowerCase().includes(search)));
      return Response.json({ enabled, includePrivate, expiresAt, revision, limits: panelMessageHistoryLimits,
        count: filtered.length, page, pages: Math.max(1, Math.ceil(filtered.length / panelMessageHistoryLimits.pageSize)),
        rows: filtered.slice((page - 1) * panelMessageHistoryLimits.pageSize, page * panelMessageHistoryLimits.pageSize), conversations });
    }
    const mediaPath = /^\/media\/([a-f0-9-]{36})\/([a-f0-9-]{36})$/u.exec(suffix);
    if (mediaPath && (request.method === "GET" || request.method === "HEAD")) {
      const stored = entries.get(mediaPath[1]!), item = stored?.media.get(mediaPath[2]!);
      if (!stored || !item || stored.signal.aborted) return failed("changed", 404);
      if (mediaBusy >= 2) return failed("busy", 429);
      const signal = AbortSignal.any([stored.signal, request.signal, AbortSignal.timeout(30_000)]);
      const valid = () => { prune(); return authorized() && active() && !signal.aborted && entries.get(stored.row.id) === stored; };
      mediaBusy++;
      try {
        let cache = item.cache;
        if (!cache) {
          const bytes = await item.read(signal);
          if (!valid()) return failed("unauthorized", 401);
          if (!bytes || !bytes.byteLength || bytes.byteLength > panelMessageHistoryLimits.mediaBytes) return failed("media-unavailable", 422);
          if (item.type === "audio") { const result = await convertPanelMessageAudio(bytes, signal); cache = { bytes: result.bytes, mime: result.mimeType }; }
          else { const mime = mediaMime(item.type, bytes); if (!mime) return failed("media-unavailable", 422); cache = { bytes, mime }; }
          if (!valid()) return failed("unauthorized", 401);
          if (retainedBytes + cache.bytes.byteLength <= panelMessageHistoryLimits.retainedMediaBytes) {
            item.cache = cache; item.retained += cache.bytes.byteLength; retainedBytes += cache.bytes.byteLength;
          }
        }
        if (!valid()) return failed("unauthorized", 401);
        return mediaResponse(request, cache.bytes, cache.mime, item.type === "file" ? item.name : undefined);
      } catch { return failed("media-unavailable", 422); }
      finally { mediaBusy--; }
    }
    if (!["/recording", "/clear", "/repeat"].includes(suffix)) return failed("not-found", 404);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    let body: unknown; try { body = await readPanelJson(request, 2048); } catch { return failed("invalid"); }
    if (!active() || !authorized()) return failed("unauthorized", 401);
    if (!object(body)) return failed("invalid");
    if (suffix === "/recording" || suffix === "/clear") {
      if (body.previous !== revision) return failed("changed", 409);
      if (suffix === "/recording") {
        if (typeof body.enabled !== "boolean" || typeof body.includePrivate !== "boolean") return failed("invalid");
        enabled = body.enabled; includePrivate = body.includePrivate; expiresAt = enabled ? now() + panelMessageHistoryLimits.lifetimeMs : 0;
        clear(); clearTimeout(expiryTimer);
        if (enabled) { expiryTimer = setTimeout(close, panelMessageHistoryLimits.lifetimeMs); expiryTimer.unref?.(); }
      } else clear();
      revision++;
      return Response.json({ ok: true });
    }
    if (body.confirm !== true || typeof body.id !== "string" || typeof body.requestId !== "string" || !/^[a-f0-9-]{36}$/u.test(body.requestId)) return failed("invalid");
    const stored = entries.get(body.id);
    if (!stored?.payload || stored.signal.aborted || now() - stored.row.timestamp >= panelMessageHistoryLimits.lifetimeMs) return failed("changed", 409);
    if (stored.requestId === body.requestId && stored.result) return Response.json({ result: stored.result });
    if (stored.repeatBusy || now() - stored.lastRepeat < 5000) return failed("busy", 429);
    stored.repeatBusy = true;
    try {
      const payload = await stored.payload();
      prune();
      if (!active() || !authorized() || stored.signal.aborted || entries.get(body.id) !== stored) return failed("unauthorized", 401);
      if (!payload) return failed("media-unavailable", 422);
      stored.lastRepeat = now(); stored.requestId = body.requestId; stored.result = "unknown";
      const result = await stored.reply(payload, false, { at: false });
      stored.result = result === true ? "confirmed" : "rejected";
      if (!active() || !authorized()) return failed("unauthorized", 401);
      return Response.json({ result: stored.result });
    } catch { return failed("rejected", 502); }
    finally { stored.repeatBusy = false; }
  };
  return { capture, route: (path: string) => path === panelMessageHistoryPath || path.startsWith(`${panelMessageHistoryPath}/`) ? endpoint : undefined,
    close, get recording() { prune(); return enabled; } };
}
