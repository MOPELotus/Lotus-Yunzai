import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { constants, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isChatFileName, type ChatFileResult } from "./chat-files.ts";

export type MediaKind = "image" | "video" | "record" | "file";
export interface MediaDelivery {
  readonly path: string;
  readonly name: string;
  readonly type: MediaKind;
}

export const sendSessionMedia = Symbol("sendSessionMedia");
export type SendSessionMedia = (url: string, name: string, type: MediaKind) => Promise<ChatFileResult>;

export interface PreparedMediaScope {
  readonly account: number;
  readonly kind: "group" | "private";
  readonly peer: number;
  readonly signal: AbortSignal;
}
export interface PreparedMediaRequest {
  readonly account: number;
  readonly kind: "group" | "private";
  readonly peer: number;
  readonly uri: string;
  readonly name: string;
  readonly type?: MediaKind;
}
export interface PreparedMediaFile {
  readonly path: string;
  readonly size: number;
  release(): Promise<void>;
}
function validScope(scope: PreparedMediaScope) {
  return Number.isSafeInteger(scope.account) && scope.account > 0 && Number.isSafeInteger(scope.peer) && scope.peer > 0 &&
    (scope.kind === "group" || scope.kind === "private") && scope.signal instanceof AbortSignal && !scope.signal.aborted;
}
function sameFingerprint(expected: BigIntStats, actual: BigIntStats) {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino && actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
}

const route = /^\/Media\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
const spoolName = /^\.media-delivery-([1-9]\d{0,8})-[A-Za-z0-9]{6}$/u;
const duration = 180_000;
export const maxPreparedMediaBytes = 1024 ** 3;
const maxSize = maxPreparedMediaBytes;
const mediaTaskPlatforms = ["bilibili", "douyin", "music", "miyoushe", "acfun", "pipixia", "kuaishou", "public-share"] as const;
const contentTypes: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".mkv": "video/x-matroska", ".flv": "video/x-flv", ".mov": "video/quicktime", ".m4v": "video/mp4",
  ".wav": "audio/wav",
};
const privateHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

interface Entry {
  readonly path: string;
  readonly headers: Headers;
  readonly size: number;
  readonly expiry: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly url: string;
  readonly type: MediaKind;
  readonly name: string;
  readonly fingerprint: BigIntStats;
  readonly digest?: string;
  readonly scope?: PreparedMediaScope;
  readonly seals: Set<string>;
  readonly abort?: () => void;
}

export function createMediaDelivery(dataDirectory: string, baseUrl: () => URL | undefined, ttl = duration) {
  const entries = new Map<string, Entry>();
  let directory: Promise<string> | undefined;
  let occupied = 0;
  let count = 0;
  let closed = false;

  async function prepareDirectory() {
    await mkdir(dataDirectory, { recursive: true });
    const siblings = await readdir(dataDirectory, { withFileTypes: true });
    for (const sibling of siblings) {
      const owner = Number(spoolName.exec(sibling.name)?.[1]);
      if (!sibling.isDirectory() || !owner) continue;
      try { process.kill(owner, 0); continue; } catch (error) {
        if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }
      const previous = join(dataDirectory, sibling.name);
      const stat = await lstat(previous).catch(() => undefined);
      if (stat?.isDirectory() && Date.now() - stat.mtimeMs > duration) {
        const stale = await readdir(previous, { withFileTypes: true }).catch(() => undefined);
        if (stale?.every(file => file.isFile() && route.test(`/Media/${file.name}`))) {
          await rm(previous, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }
    return mkdtemp(join(dataDirectory, `.media-delivery-${process.pid}-`));
  }

  async function sourceFile(path: string) {
    if (!isAbsolute(path) || basename(path).startsWith(".")) return;
    const task = dirname(path);
    const parent = dirname(task);
    if (!/^task-[A-Za-z0-9]+$/u.test(basename(task)) ||
        !mediaTaskPlatforms.some(platform => resolve(parent) === join(dataDirectory, platform, "tasks"))) return;
    const [parentPath, taskPath, file] = await Promise.all([realpath(parent), realpath(task), realpath(path)]);
    if (relative(parentPath, taskPath) !== basename(task) || file !== `${taskPath}${sep}${basename(path)}`) return;
    const marker = join(taskPath, ".lotus-media-task.json");
    const [stat, markerStat] = await Promise.all([lstat(file), lstat(marker)]);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxSize || !markerStat.isFile() || markerStat.size > 4096) return;
    const owner = JSON.parse(await readFile(marker, "utf8"));
    if (owner?.version === 1 && owner.pid === process.pid) return { file, stat };
  }

  async function expire(token: string) {
    const entry = entries.get(token);
    if (!entry) return;
    entries.delete(token);
    clearTimeout(entry.timer);
    if (entry.abort) entry.scope?.signal.removeEventListener("abort", entry.abort);
    count--;
    occupied -= entry.size;
    await Promise.all([entry.path, ...entry.seals].map(path => rm(path, { force: true }).catch(() => undefined)));
  }

  async function deliver({ path, type, name }: MediaDelivery, send: SendSessionMedia, scope?: PreparedMediaScope): Promise<ChatFileResult> {
    const base = baseUrl();
    if (closed || !base || (scope !== undefined && !validScope(scope)) || !isChatFileName(name) || typeof path !== "string" ||
        (type !== "image" && type !== "video" && type !== "record" && type !== "file")) return "rejected";
    const source = await sourceFile(path).catch(() => undefined);
    if (!source || closed || occupied + source.stat.size > maxSize || count >= 32) return "rejected";
    const mime = type === "file" ? "application/octet-stream" : contentTypes[extname(path).toLowerCase()];
    if (!mime || (type !== "file" && !mime.startsWith(`${type === "record" ? "audio" : type}/`))) return "rejected";
    occupied += source.stat.size;
    count++;
    const token = crypto.randomUUID();
    let target: string | undefined;
    try {
      directory ??= prepareDirectory().catch((error) => { directory = undefined; throw error; });
      target = join(await directory, token);
      if (closed) throw new Error($t("lib.media-delivery.text_e2d6559245"));
      await link(source.file, target);
      const linked = await lstat(target);
      if (closed || !linked.isFile() || linked.ino !== source.stat.ino || linked.dev !== source.stat.dev || linked.size !== source.stat.size) {
        throw new Error($t("lib.media-delivery.text_1579d5bb83"));
      }
      const registered = scope && Object.freeze({ account: scope.account, kind: scope.kind, peer: scope.peer, signal: scope.signal });
      const abort = registered && (() => { void expire(token); });
      const fingerprint = await lstat(target, { bigint: true });
      let digest: string | undefined;
      if (registered) {
        const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          if (!sameFingerprint(fingerprint, await file.stat({ bigint: true }))) throw new Error("media-source-changed");
          const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, linked.size));
          let offset = 0;
          while (offset < linked.size) {
            if (closed || registered.signal.aborted) throw new Error("media-source-cancelled");
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, linked.size - offset), offset);
            if (!bytesRead) throw new Error("media-source-short-read");
            hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
          }
          if (!sameFingerprint(fingerprint, await file.stat({ bigint: true }))) throw new Error("media-source-changed");
          digest = hash.digest("hex");
        } finally { await file.close(); }
      }
      entries.set(token, {
        path: target, size: linked.size, expiry: performance.now() + ttl,
        url: new URL(`Media/${token}`, base).href, name, type, fingerprint, digest, scope: registered, seals: new Set(), abort,
        timer: setTimeout(() => void expire(token), ttl).unref(),
        headers: new Headers({ ...privateHeaders, "Content-Type": mime, "Content-Length": String(linked.size) }),
      });
      if (abort) registered!.signal.addEventListener("abort", abort, { once: true });
      if (registered?.signal.aborted) { await expire(token); return "rejected"; }
    } catch {
      if (target) await rm(target, { force: true }).catch(() => undefined);
      occupied -= source.stat.size;
      count--;
      return "rejected";
    }
    try {
      const result = await send(new URL(`Media/${token}`, base).href, name, type);
      if (result === "rejected") await expire(token);
      return result;
    } catch {
      return "unknown";
    }
  }

  /** Resolve only this service's active recipient-bound file, never an arbitrary URL or local path. */
  async function resolvePreparedFile(request: PreparedMediaRequest, signal: AbortSignal): Promise<PreparedMediaFile | undefined> {
    const pair = [...entries.entries()].find(([, candidate]) => candidate.url === request.uri);
    if (!pair) return;
    const [token, entry] = pair;
    const active = () => !closed && !signal.aborted && entries.get(token) === entry && entry.expiry > performance.now() &&
      entry.type === (request.type ?? "file") && entry.name === request.name && entry.scope?.account === request.account &&
      entry.scope.kind === request.kind && entry.scope.peer === request.peer && !entry.scope.signal.aborted;
    if (!active() || !entry.digest) return;
    let sealed: string | undefined;
    let source: Awaited<ReturnType<typeof open>> | undefined;
    let output: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const spool = dirname(entry.path);
      const spoolStat = await lstat(spool);
      if (!spoolStat.isDirectory() || spoolStat.isSymbolicLink() || (spoolStat.mode & 0o077) || await realpath(spool) !== spool) return;
      source = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const before = await source.stat({ bigint: true });
      const size = Number(before.size);
      if (!active() || !sameFingerprint(entry.fingerprint, before) || !size || size > maxSize) return;
      sealed = join(dirname(entry.path), crypto.randomUUID());
      output = await open(sealed, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, size));
      const hash = createHash("sha256");
      let copied = 0;
      while (copied < size) {
        if (!active()) return;
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - copied), copied);
        if (!bytesRead) return;
        hash.update(buffer.subarray(0, bytesRead));
        let written = 0;
        while (written < bytesRead) {
          const result = await output.write(buffer, written, bytesRead - written, copied + written);
          if (!result.bytesWritten) return;
          written += result.bytesWritten;
        }
        copied += bytesRead;
      }
      if (!active() || !sameFingerprint(before, await source.stat({ bigint: true })) || hash.digest("hex") !== entry.digest) return;
      await output.chmod(0o400); await output.sync();
      const complete = await output.stat();
      if (!active() || !complete.isFile() || complete.size !== entry.size) return;
      await output.close(); output = undefined;
      if (!active()) return;
      const leasePath = sealed; sealed = undefined;
      entry.seals.add(leasePath);
      let released = false;
      return { path: leasePath, size: entry.size, async release() {
        if (released) return; released = true; entry.seals.delete(leasePath);
        await rm(leasePath, { force: true }).catch(() => undefined);
      } };
    } catch { return; }
    finally {
      await Promise.allSettled([source?.close(), output?.close()]);
      if (sealed) await rm(sealed, { force: true }).catch(() => undefined);
    }
  }

  function handle(request: Request): Response | undefined {
    const { pathname, search } = new URL(request.url);
    if (pathname !== "/Media" && !pathname.startsWith("/Media/")) return;
    const token = !search ? route.exec(pathname)?.[1] : undefined;
    const entry = token && !closed ? entries.get(token) : undefined;
    if (!entry || entry.expiry <= performance.now()) return new Response(null, { status: 404, headers: privateHeaders });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { ...privateHeaders, Allow: "GET, HEAD" } });
    }
    return new Response(request.method === "HEAD" ? null : Bun.file(entry.path), { headers: entry.headers });
  }

  return {
    deliver,
    resolvePreparedFile,
    handle,
    async close() {
      closed = true;
      await Promise.all([...entries.keys()].map(expire));
      const path = await directory?.catch(() => undefined);
      if (path) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
