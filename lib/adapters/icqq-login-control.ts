import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, lstat, realpath, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IcqqLoginActions, IcqqLoginChallenge } from "../../adapters/icqq/src/sdk.ts";

const instancePattern = /^[a-z][a-z0-9-]{0,47}$/u;
interface Pending {
  readonly generation: string;
  readonly token: string;
  readonly directory: string;
  readonly challenge: IcqqLoginChallenge;
  readonly actions: IcqqLoginActions;
  readonly signal: AbortSignal;
  readonly used: Set<string>;
  ready: Promise<void>;
  busy: boolean;
  abort: () => void;
}
async function privateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path || (info.mode & 0o077)) throw new Error("icqq-login-private-path");
}
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.body || Number(request.headers.get("content-length")) > 8192) throw new Error("body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.byteLength; if (size > 8192) throw new Error("body");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body");
  return value as Record<string, unknown>;
}
const response = (status: number, value?: unknown) => value === undefined
  ? new Response(null, { status, headers: { "Cache-Control": "no-store" } })
  : Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

/** Login material stays local; callers must provide the host's existing operator authorization. */
export function createIcqqLoginController(root: URL | string) {
  const base = resolve(typeof root === "string" ? root : fileURLToPath(root));
  const pending = new Map<string, Pending>();
  const cleanups = new Set<Promise<unknown>>();
  let closed = false;
  function remove(item: Pending) {
    item.signal.removeEventListener("abort", item.abort);
    const cleanup = item.ready.catch(() => {}).then(() => rm(item.directory, { force: true, recursive: true }));
    cleanups.add(cleanup); void cleanup.catch(() => {}).finally(() => cleanups.delete(cleanup));
  }
  function onChallenge(instance: string) {
    if (!instancePattern.test(instance)) throw new Error("icqq-login-instance");
    return async (challenge: IcqqLoginChallenge, actions: IcqqLoginActions, signal: AbortSignal) => {
      if (closed || signal.aborted) return;
      if (!["qrcode", "slider", "device", "auth"].includes(challenge.kind) || (challenge.image?.byteLength ?? 0) > 2 * 1024 * 1024) throw new Error("icqq-login-challenge");
      const previous = pending.get(instance); if (previous) remove(previous);
      const generation = randomUUID();
      const directory = join(base, "data", "icqq", "login", generation);
      const item: Pending = { generation, directory, token: randomBytes(32).toString("hex"), challenge: { ...challenge, image: challenge.image?.slice() },
        actions, signal, used: new Set(), busy: false, ready: Promise.resolve(), abort() {
          if (pending.get(instance) === item) pending.delete(instance);
          remove(item);
        } };
      pending.set(instance, item);
      signal.addEventListener("abort", item.abort, { once: true });
      item.ready = (async () => {
        // Existing data roots can contain other private state; only newly-created login folders require 0700.
        let path = base;
        for (const component of ["data", "icqq"]) {
          path = join(path, component); await mkdir(path, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
          const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error("icqq-login-private-path");
        }
        await privateDirectory(join(path, "login")); await privateDirectory(directory);
        if (item.challenge.image) await writeFile(join(directory, "qr.png"), item.challenge.image, { mode: 0o600, flag: "wx" });
        await writeFile(join(directory, "challenge.json"), JSON.stringify({ instance, generation, token: item.token, kind: challenge.kind,
          url: challenge.url, phone: challenge.phone, hasImage: !!challenge.image }), { mode: 0o600, flag: "wx" });
      })();
      try { await item.ready; if (signal.aborted || closed) item.abort(); }
      catch (error) { item.abort(); throw error; }
    };
  }
  async function handle(request: Request, stillAuthorized: () => boolean): Promise<Response | undefined> {
    const match = /^\/panel\/api\/adapters\/icqq\/login\/([a-z][a-z0-9-]{0,47})(\/image)?$/u.exec(new URL(request.url).pathname);
    if (!match) return;
    const authorized = () => !closed && !request.signal.aborted && stillAuthorized();
    if (!authorized()) return response(401);
    if (!["GET", "POST"].includes(request.method)) return response(405);
    const item = pending.get(match[1]!);
    if (!item || item.signal.aborted) return response(404);
    await item.ready.catch(() => {});
    const active = () => authorized() && !item.signal.aborted && pending.get(match[1]!) === item;
    if (!active()) return response(409);
    if (request.method === "GET") {
      if (match[2]) return item.challenge.image ? new Response(Buffer.from(item.challenge.image), { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } }) : response(404);
      return response(200, { generation: item.generation, token: item.token, kind: item.challenge.kind,
        url: item.challenge.url, phone: item.challenge.phone, hasImage: !!item.challenge.image });
    }
    if (match[2]) return response(405);
    let data: Record<string, unknown>;
    try { data = await body(request); } catch { return response(400); }
    if (!active()) return response(409);
    const token = typeof data.token === "string" ? Buffer.from(data.token) : Buffer.alloc(0);
    if (data.generation !== item.generation || token.length !== 64 || !timingSafeEqual(token, Buffer.from(item.token))) return response(409);
    if (Object.keys(data).some(key => !["generation", "token", "action", "ticket", "randstr", "sid", "code"].includes(key))) return response(400);
    const { action, ticket, randstr, sid, code } = data;
    const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\r\n\0]/u.test(value);
    let run: (() => Promise<void>) | undefined;
    if (action === "submitSlider" && item.challenge.kind === "slider" && text(ticket) &&
      (randstr === undefined || text(randstr)) && (sid === undefined || text(sid))) run = () => item.actions.submitSlider(ticket, randstr as string | undefined, sid as string | undefined);
    if (action === "sendSmsCode" && item.challenge.kind === "device") run = () => item.actions.sendSmsCode();
    if (action === "submitSmsCode" && item.challenge.kind === "device" && typeof code === "string" && /^\d{4,8}$/u.test(code)) run = () => item.actions.submitSmsCode(code);
    if (action === "confirmQrCode" && item.challenge.kind === "qrcode") run = () => item.actions.confirmQrCode();
    if (!run) return response(400);
    if (item.busy || item.used.has(String(action))) return response(409);
    item.busy = true; item.used.add(String(action));
    // Successful login may retire this challenge synchronously. The already-authorized action still succeeded.
    try { await run(); return active() || (!closed && !request.signal.aborted && item.signal.reason === "icqq-login-complete")
      ? response(200, { accepted: true }) : response(409); }
    catch { return response(502); }
    finally { item.busy = false; }
  }
  return { onChallenge, handle, authorizeLocal(request: Request) {
    const match = /^\/panel\/api\/adapters\/icqq\/login\/([a-z][a-z0-9-]{0,47})(?:\/image)?$/u.exec(new URL(request.url).pathname);
    const item = match && pending.get(match[1]!);
    const supplied = request.headers.get("X-Lotus-Icqq-Login-Token");
    if (closed || !item || item.signal.aborted || !supplied || supplied.length !== 64) return false;
    const candidate = Buffer.from(supplied);
    return candidate.length === 64 && timingSafeEqual(candidate, Buffer.from(item.token));
  }, async close() {
    closed = true;
    for (const item of pending.values()) remove(item);
    pending.clear(); await Promise.allSettled([...cleanups]);
  } };
}
