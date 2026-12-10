import { decodeChatFileBytes } from "../chat-files.ts";
import { isVerifiedRaster } from "../file-to-url.ts";
export type IcqqWebRoute = "qzoneList" | "qzoneListFallback" | "qzonePublish" | "qzoneDelete" | "qzoneUpload" | "noticeUpload" | "noticePublish";
const routes: Readonly<Record<IcqqWebRoute, string>> = {
  qzoneList: "https://h5.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_msglist_v6",
  qzoneListFallback: "https://user.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msglist_v6",
  qzonePublish: "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6",
  qzoneDelete: "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_delete_v6",
  qzoneUpload: "https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image",
  noticeUpload: "https://web.qun.qq.com/cgi-bin/announce/upload_img",
  noticePublish: "https://web.qun.qq.com/cgi-bin/announce/add_qun_notice",
};
export interface IcqqWebClient {
  readonly uin: number; readonly sessionGeneration?: unknown;
  readonly cookies?: Readonly<Record<string, string>>;
  readonly webTickets?: {
    getPSkey?(domain: string): Promise<unknown>;
    getGroupWebSession?(requireSkey?: boolean): Promise<{ readonly headers: { readonly Cookie: string }; readonly params: { readonly bkn: number } }>;
  };
}
export interface IcqqWebOptions { readonly request?: typeof fetch }
export interface IcqqWebAuth { readonly cookie: string; readonly skey: string; readonly pskey: string; readonly gtk: number; readonly legacyGtk: number }
export class IcqqWebError extends Error { constructor(readonly kind: "rejected" | "unknown") { super("icqq-web-" + kind); } }
export const webRow = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const webText = (v: unknown, max: number): v is string => typeof v === "string" && v.isWellFormed() && Buffer.byteLength(v) <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v);
export function icqqWebHash(key: string) { let hash = 5381; for (const char of key) hash = (hash * 33 + char.charCodeAt(0)) | 0; return hash & 0x7fffffff; }
function cookieFields(cookie: unknown, account: number) {
  if (typeof cookie !== "string" || cookie.length > 16_384 || /[\r\n\0]/u.test(cookie)) throw new IcqqWebError("rejected");
  const fields = new Map<string, string>();
  for (const part of cookie.split(";")) { const at = part.indexOf("="); if (at < 1) continue; const name = part.slice(0, at).trim(), value = part.slice(at + 1).trim();
    if (fields.has(name)) throw new IcqqWebError("rejected"); fields.set(name, value); }
  const owner = fields.get("uin");
  if (!owner || !/^o\d+$/u.test(owner) || Number(owner.slice(1)) !== account || (fields.has("p_uin") && Number(fields.get("p_uin")!.replace(/^o/u, "")) !== account)) throw new IcqqWebError("rejected");
  for (const name of ["skey", "p_skey"]) { const value = fields.get(name); if (value && (!/^[^\s;,]+$/u.test(value) || value.length > 4096)) throw new IcqqWebError("rejected"); }
  return fields;
}
/** Parse only JSON and its known data wrappers; never execute JavaScript supplied by a web service. */
export function parseIcqqWebResponse(raw: string): Record<string, unknown> {
  let content = raw.trim();
  const html = /frameElement\.callback\s*\(([\s\S]*)\)\s*;?\s*<\/script>/iu.exec(content);
  if (html) content = html[1]!;
  else { const callback = /^(?:_preloadCallback|_Callback|callback)\s*\(([\s\S]*)\)\s*;?$/u.exec(content); if (callback) content = callback[1]!; }
  // Legacy CGI emits bare name:"..." inside otherwise JSON data. Quote that observed key outside string literals only.
  let repaired = "", quoted = false, escaped = false, previous = "";
  for (let index = 0; index < content.length; index++) { const char = content[index]!;
    if (quoted) { repaired += char; if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') { quoted = true; repaired += char; previous = char; continue; }
    if ((previous === "{" || previous === ",") && content.startsWith("name", index) && /^name\s*:\s*"/u.test(content.slice(index))) { repaired += '"name"'; index += 3; previous = '"'; continue; }
    repaired += char; if (!/\s/u.test(char)) previous = char;
  }
  try { const result: unknown = JSON.parse(repaired); if (webRow(result)) return result; } catch {}
  throw new IcqqWebError("unknown");
}
export function requireWebSuccess(value: Record<string, unknown>) {
  let present = false;
  for (const key of ["ec", "code", "subcode", "retcode", "ret"]) if (Object.hasOwn(value, key)) {
    const code = value[key]; if (typeof code !== "number" || !Number.isSafeInteger(code)) throw new IcqqWebError("unknown");
    if (code !== 0) throw new IcqqWebError("rejected"); present = true;
  }
  if (!present) throw new IcqqWebError("unknown");
}
export async function inlineWebImage(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("base64://")) return;
  const bytes = decodeChatFileBytes(value); if (!bytes || bytes.length > 6 * 1024 * 1024 || !await isVerifiedRaster(bytes, 16_000_000, 4096)) return;
  const metadata = await new Bun.Image(bytes).metadata();
  return { bytes, width: metadata.width, height: metadata.height, mime: "image/" + metadata.format };
}
async function bounded<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => { const abort = () => reject(new IcqqWebError("unknown")); signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)); if (signal.aborted) abort(); });
}
export function createIcqqWebSession(account: number, native: IcqqWebClient, online: () => boolean, options: IcqqWebOptions = {}) {
  const request = options.request ?? fetch;
  const generation = native.sessionGeneration;
  const active = (signal: AbortSignal) => !signal.aborted && native.uin === account && native.sessionGeneration === generation && online();
  const verify = (signal: AbortSignal) => { if (!active(signal)) throw new IcqqWebError("rejected"); };
  async function auth(domain: "qzone.qq.com" | "qun.qq.com", signal: AbortSignal): Promise<IcqqWebAuth> {
    verify(signal);
    let cookie: string;
    if (domain === "qun.qq.com") {
      if (!native.webTickets?.getGroupWebSession) throw new IcqqWebError("rejected");
      const session = await bounded(native.webTickets.getGroupWebSession(true), AbortSignal.any([signal, AbortSignal.timeout(20_000)])); verify(signal); cookie = session.headers.Cookie;
    } else {
      if (!native.cookies || !native.webTickets?.getPSkey) throw new IcqqWebError("rejected");
      await bounded(native.webTickets.getPSkey("qzone.qq.com"), AbortSignal.any([signal, AbortSignal.timeout(20_000)])); verify(signal); cookie = native.cookies[domain]!;
      if (!cookieFields(cookie, account).get("skey") && native.webTickets.getGroupWebSession) { await bounded(native.webTickets.getGroupWebSession(true), AbortSignal.any([signal, AbortSignal.timeout(20_000)])); verify(signal); cookie = native.cookies[domain]!; }
    }
    const fields = cookieFields(cookie, account), skey = fields.get("skey") ?? "", pskey = fields.get("p_skey") ?? "";
    if (!skey && !pskey) throw new IcqqWebError("rejected");
    return { cookie, skey, pskey, gtk: icqqWebHash(pskey || skey), legacyGtk: icqqWebHash(skey || pskey) };
  }
  async function call(route: IcqqWebRoute, auth: IcqqWebAuth, signal: AbortSignal,
    params: URLSearchParams = new URLSearchParams(), body?: URLSearchParams | FormData | Uint8Array,
    contentType?: string): Promise<Record<string, unknown>> {
    verify(signal);
    const url = new URL(routes[route]); for (const [name, value] of params) url.searchParams.append(name, value);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    let response: Response;
    try {
      response = await bounded(request(url, { method: body === undefined ? "GET" : "POST", redirect: "error", credentials: "omit", signal: deadline,
        headers: { Cookie: auth.cookie, Accept: "application/json", Referer: route.startsWith("notice") ? "https://web.qun.qq.com/mannounce/index.html" : route === "qzoneList" ? "https://h5.qzone.qq.com/pc-qzone/index.html" : `https://user.qzone.qq.com/${account}/main`,
          ...(route === "qzoneList" && { Origin: "https://h5.qzone.qq.com" }),
          ...(body instanceof URLSearchParams ? { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" } : contentType ? { "Content-Type": contentType } : {}) }, body: body instanceof URLSearchParams ? body.toString() : body instanceof Uint8Array ? new Uint8Array(body) : body }), deadline);
    } catch { throw new IcqqWebError("unknown"); }
    if (!active(signal) || response.redirected || !response.body || !response.ok || Number(response.headers.get("content-length")) > 3 * 1024 * 1024) {
      await response.body?.cancel().catch(() => {}); throw new IcqqWebError(response.status >= 400 && response.status < 500 && response.status !== 408 ? "rejected" : "unknown");
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { deadline.throwIfAborted(); const part = await bounded(reader.read(), deadline); if (part.done) break; size += part.value.length;
      if (size > 3 * 1024 * 1024) throw new IcqqWebError("unknown"); chunks.push(part.value); }
      verify(signal); return parseIcqqWebResponse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
    } catch { throw new IcqqWebError("unknown"); } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  return { active, verify, auth, call };
}
