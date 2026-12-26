import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { createIcqqLoginController, IcqqChallengeView } from "./icqq-login-control.ts";

type Controller = Pick<ReturnType<typeof createIcqqLoginController>, "inspect" | "act" | "image">;
interface Grant {
  readonly id: string; readonly instance: string; readonly attemptId: string; readonly ticketHash: string;
  readonly origin: string; readonly secure: boolean; expires: number; generation?: string;
  redeemed: boolean; sessionHash?: string; csrf?: string; failed: number; window: number; count: number;
}
const mount = "/icqq-login";
const instancePattern = /^[a-z][a-z0-9-]{0,47}$/u;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const equal = (left: string, right: string) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const token = () => randomBytes(32).toString("base64url");
const commonHeaders = { "Cache-Control": "no-store, no-transform", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow, noarchive" };
const mainCsp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const captchaCsp = "default-src 'none'; script-src 'self' https://ssl.captcha.qq.com https://captcha.gtimg.com https://t.captcha.qq.com; style-src 'self' 'unsafe-inline'; img-src data: https://*.qq.com https://*.qpic.cn https://*.qcloud.com https://*.gtimg.com; connect-src https://*.qq.com https://*.qcloud.com https://captcha.gtimg.com; frame-src https://*.qq.com https://*.qcloud.com https://captcha.gtimg.com; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const headers = (captcha = false) => ({ ...commonHeaders, "Content-Security-Policy": captcha ? captchaCsp : mainCsp });
const json = (value: unknown, status = 200, extra?: Record<string, string>) => Response.json(value, { status, headers: { ...headers(), ...extra } });
async function body(request: Request) {
  if (!/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "") || !request.body || Number(request.headers.get("content-length")) > 8192) throw new Error("body");
  const reader = request.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  const abort = () => { void reader.cancel().catch(() => {}); }; timeout.addEventListener("abort", abort, { once: true });
  try {
    for (;;) { timeout.throwIfAborted(); const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 8192) throw new Error("body"); chunks.push(part.value); }
    timeout.throwIfAborted(); const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body");
    return value as Record<string, unknown>;
  } finally { timeout.removeEventListener("abort", abort); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export function icqqLoginPublicBase(value: unknown): URL | undefined {
  const url = value instanceof URL ? new URL(value.href) : typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.username || url.password || url.search || url.hash || url.pathname !== "/" || !["https:", "http:"].includes(url.protocol) ||
      url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
  return url;
}
/** SDK-issued QQ verification URLs only. This service never proxies a caller-supplied destination. */
export function icqqVerificationUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 8192 || /[\\\s\u0000-\u001f]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || !["ssl.captcha.qq.com", "accounts.qq.com", "accounts.qq.com.cn", "aq.qq.com", "ti.qq.com", "ssl.ptlogin2.qq.com"].includes(url.hostname)) return;
  return url;
}
export function createIcqqLoginWeb(controller: Controller, options: { readonly signal: AbortSignal; readonly publicBase: () => URL | undefined;
  readonly assetDirectory?: URL; readonly clock?: () => number; readonly lifetimeMs?: number }) {
  const now = options.clock ?? Date.now, duration = options.lifetimeMs ?? 300_000;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 300_000) throw new Error("icqq-login-web-lifetime");
  const grants = new Map<string, Grant>(); let closed = false;
  const active = () => !closed && !options.signal.aborted;
  const current = async (grant: Grant) => {
    const state = await controller.inspect(grant.instance, grant.attemptId);
    // Only a new SDK challenge can renew an already-redeemed session. Polls never extend it.
    if (grant.redeemed && state?.state === "challenge" && state.generation !== grant.generation &&
        typeof state.expiresAt === "number" && Number.isSafeInteger(state.expiresAt) &&
        state.expiresAt > now() && state.expiresAt <= now() + 1_800_000) {
      grant.generation = state.generation;
      grant.expires = state.expiresAt;
    }
    return state;
  };
  const cleanup = async () => {
    for (const [id, grant] of grants) {
      if (grant.redeemed) await current(grant);
      if (grants.get(id) === grant && grant.expires <= now()) grants.delete(id);
    }
  };
  const timer = setInterval(() => { void cleanup().catch(() => {}); }, 30_000); timer.unref();
  const close = () => { closed = true; clearInterval(timer); grants.clear(); options.signal.removeEventListener("abort", close); };
  options.signal.addEventListener("abort", close, { once: true });
  const cookieName = (grant: Grant) => `LotusIcqq_${grant.id}`;
  const cookie = (grant: Grant, value: string, maxAge: number) => `${cookieName(grant)}=${value}; Path=${mount}/${grant.id}/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${grant.secure ? "; Secure" : ""}`;
  const revoke = (grant: Grant, value: unknown, status = 200) => { grants.delete(grant.id); return json(value, status, { "Set-Cookie": cookie(grant, "", 0) }); };
  const origin = (request: Request, grant: Grant) => request.headers.get("origin") === grant.origin && request.headers.get("sec-fetch-site") !== "cross-site";
  const liveGrant = (grant: Grant, request: Request) => active() && !request.signal.aborted && grants.get(grant.id) === grant && grant.expires > now();
  const view = (state: IcqqChallengeView, grant: Grant) => {
    const verifiedUrl = icqqVerificationUrl(state.url);
    return { ...state, url: verifiedUrl?.href, csrf: grant.csrf, expiresAt: grant.expires };
  };
  return { mount, close,
    async issue(request: Request, authorized: () => boolean): Promise<Response | undefined> {
      const url = new URL(request.url), match = /^\/panel\/api\/adapters\/icqq\/login\/([a-z][a-z0-9-]{0,47})\/web-link$/u.exec(url.pathname);
      if (!match) return;
      if (!active() || !authorized() || request.signal.aborted) return json({ error: "unauthorized" }, 401);
      if (url.search) return json({ error: "body" }, 400);
      if (request.method !== "POST") return json({ error: "method" }, 405);
      let data: Record<string, unknown>; try { data = await body(request); } catch { return json({ error: "body" }, 400); }
      if (Object.keys(data).some(key => key !== "publicUrl")) return json({ error: "body" }, 400);
      const configured = options.publicBase();
      const base = icqqLoginPublicBase(configured ?? data.publicUrl);
      if (!base || data.publicUrl !== undefined && (!icqqLoginPublicBase(data.publicUrl) || configured && String(base) !== String(icqqLoginPublicBase(data.publicUrl)))) return json({ error: "public-url" }, 400);
      const state = await controller.inspect(match[1]!);
      if (!active() || !authorized() || request.signal.aborted) return json({ error: "unauthorized" }, 401);
      if (!state || state.state !== "challenge") return json({ error: "no-challenge" }, 404);
      await cleanup();
      for (const [id, grant] of grants) if (grant.instance === match[1]) grants.delete(id);
      if (grants.size >= 128) return json({ error: "busy" }, 429);
      const id = randomBytes(16).toString("hex"), ticket = token();
      const grant: Grant = { id, instance: match[1]!, attemptId: state.attemptId, origin: base.origin, secure: base.protocol === "https:",
        ticketHash: hash(ticket), expires: now() + duration, generation: state.generation, redeemed: false, failed: 0, window: 0, count: 0 };
      grants.set(id, grant); const link = new URL(`${mount}/${id}/`, base); link.hash = `ticket=${ticket}`;
      return json({ url: link.href, expiresAt: grant.expires });
    },
    async handle(request: Request): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (url.pathname !== mount && !url.pathname.startsWith(mount + "/")) return;
      if (url.search || !active() || request.signal.aborted) return json({ error: "expired" }, 410);
      const files: Record<string, [string, string, boolean?]> = { [`${mount}/app.js`]: ["app.js", "text/javascript"], [`${mount}/login.css`]: ["login.css", "text/css"],
        [`${mount}/slider-result.js`]: ["slider-result.js", "text/javascript"],
        [`${mount}/captcha-parameters.js`]: ["captcha-parameters.js", "text/javascript", true],
        [`${mount}/captcha/`]: ["captcha.html", "text/html", true], [`${mount}/captcha.js`]: ["captcha.js", "text/javascript", true] };
      const match = new RegExp(`^${mount}/([a-f0-9]{32})/(redeem|state|image|verification-qr|action)?$`, "u").exec(url.pathname);
      if (request.method === "GET" && (files[url.pathname] || match && !match[2])) {
        const [name, type, captcha] = files[url.pathname] ?? ["index.html", "text/html"];
        const asset = Bun.file(new URL(name, options.assetDirectory ?? new URL("../../web/icqq-login/", import.meta.url)));
        return await asset.exists() ? new Response(asset, { headers: { ...headers(captcha), ...(captcha ? { "X-Frame-Options": "SAMEORIGIN" } : {}), "Content-Type": `${type}; charset=utf-8` } }) : json({ error: "unavailable" }, 503);
      }
      if (!match || !match[2]) return json({ error: "not-found" }, 404);
      await cleanup(); const grant = grants.get(match[1]!);
      if (!grant || !instancePattern.test(grant.instance)) return json({ error: "expired" }, 410);
      const window = Math.floor(now() / 1000); if (grant.window !== window) { grant.window = window; grant.count = 0; }
      if (++grant.count > 10) return json({ error: "rate-limit" }, 429);
      if (match[2] === "redeem") {
        if (request.method !== "POST") return json({ error: "method" }, 405);
        if (!origin(request, grant)) return json({ error: "origin" }, 403);
        let data: Record<string, unknown>; try { data = await body(request); } catch { return json({ error: "body" }, 400); }
        if (Object.keys(data).some(key => key !== "ticket") || typeof data.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(data.ticket)) return json({ error: "ticket" }, 400);
        if (grant.redeemed || grant.failed >= 8 || !equal(hash(data.ticket), grant.ticketHash)) { grant.failed++; return json({ error: "expired" }, grant.failed >= 8 ? 429 : 410); }
        grant.redeemed = true; grant.generation = undefined;
        const state = await current(grant);
        if (!liveGrant(grant, request) || !state || state.state !== "challenge" && state.state !== "transitioning") return revoke(grant, { error: "expired" }, 410);
        const session = token(); grant.sessionHash = hash(session); grant.csrf = token();
        return json(view(state, grant), 200, { "Set-Cookie": cookie(grant, session, Math.max(1, Math.floor((grant.expires - now()) / 1000))) });
      }
      const supplied = (request.headers.get("cookie") ?? "").split(/;\s*/u).find(value => value.startsWith(cookieName(grant) + "="))?.slice(cookieName(grant).length + 1);
      if (!supplied || !/^[A-Za-z0-9_-]{43}$/u.test(supplied) || !grant.sessionHash || !equal(hash(supplied), grant.sessionHash) || (request.headers.get("sec-fetch-site") === "cross-site" || request.headers.has("origin") && request.headers.get("origin") !== grant.origin)) return json({ error: "unauthorized" }, 401);
      const state = await current(grant);
      if (!liveGrant(grant, request) || !state) return revoke(grant, { error: "expired" }, 410);
      if (["complete", "cancelled", "failed"].includes(state.state)) return revoke(grant, { state: state.state });
      if (match[2] === "state" && request.method === "GET") return json(view(state, grant), 200,
        { "Set-Cookie": cookie(grant, supplied, Math.max(1, Math.floor((grant.expires - now()) / 1000))) });
      if (match[2] === "verification-qr" && request.method === "GET") {
        const target = icqqVerificationUrl(state.url);
        if (!target || !["device", "auth"].includes(state.kind ?? "")) return json({ error: "not-found" }, 404);
        const { toString } = await import("qrcode");
        let svg: string;
        try { svg = await toString(target.href, { type: "svg", margin: 2, errorCorrectionLevel: "L" }); }
        catch { return json({ error: "unavailable" }, 422); }
        if (!liveGrant(grant, request)) return revoke(grant, { error: "expired" }, 410);
        return new Response(svg, { headers: { ...headers(), "Content-Type": "image/svg+xml" } });
      }
      if (match[2] === "image" && request.method === "GET") {
        const result = await controller.image(grant.instance, grant.attemptId);
        if (!liveGrant(grant, request)) { void result.body?.cancel(); return revoke(grant, { error: "expired" }, 410); }
        return new Response(result.body, { status: result.status, headers: { ...headers(), "Content-Type": "image/png" } });
      }
      if (match[2] !== "action" || request.method !== "POST") return json({ error: "method" }, 405);
      if (!origin(request, grant) || !grant.csrf || request.headers.get("X-Lotus-CSRF") !== grant.csrf) return json({ error: "origin" }, 403);
      let data: Record<string, unknown>; try { data = await body(request); } catch { return json({ error: "body" }, 400); }
      if (typeof data.generation !== "string" || Object.keys(data).some(key => !["generation", "action", "ticket", "randstr", "sid", "code"].includes(key))) return json({ error: "body" }, 400);
      const { generation, ...action } = data;
      if (!liveGrant(grant, request)) return revoke(grant, { error: "expired" }, 410);
      const result = await controller.act(grant.instance, grant.attemptId, generation, action);
      const next = await current(grant);
      if (!liveGrant(grant, request) || !next) return revoke(grant, { error: "expired" }, 410);
      if (["complete", "cancelled", "failed"].includes(next.state)) return revoke(grant, { state: next.state, accepted: result.ok }, result.ok ? 200 : result.status);
      return json({ ...view(next, grant), accepted: result.ok, ...(result.ok ? {} : { error: result.status === 409 ? "stale-or-used" : "action-failed" }) }, result.status);
    },
  };
}
