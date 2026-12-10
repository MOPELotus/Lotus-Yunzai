import { createIcqqGroupFiles, type IcqqGroupFileSystem } from "./icqq-group-files.ts";
import { isAbsolute } from "node:path";
import { maxPreparedMediaBytes, type PreparedMediaFile, type PreparedMediaRequest, type MediaKind } from "../media-delivery.ts";
import { randomUUID } from "node:crypto";
import { decodeChatFileBytes, isChatFileName, maxChatFileBytes } from "../chat-files.ts";
import type { LocalOneBotActionResult } from "./onebot.ts";

type Row = Readonly<Record<string, unknown>>;
export interface IcqqFriendFiles {
  sendFile?(bytes: Buffer | string, name?: string): Promise<unknown>;
  getFileUrl?(fid: string): Promise<string>;
}
export interface IcqqGroupFiles {
  readonly fs?: IcqqGroupFileSystem;
  sendFile?(bytes: Buffer | string, folder?: string, name?: string): Promise<unknown>;
  getFileUrl?(fid: string): Promise<string>;
}
export interface IcqqFileClient {
  readonly uin: number;
  pickFriend(peer: number, strict?: boolean): IcqqFriendFiles;
  pickGroup(peer: number, strict?: boolean): IcqqGroupFiles;
}
export interface IcqqFileTransferOptions {
  readonly request?: typeof fetch;
  readonly clock?: () => number;
  /** Trusted host capability; resolves only recipient-bound active media entries to a sealed file lease. */
  readonly resolvePreparedFile?: (request: PreparedMediaRequest, signal: AbortSignal) => Promise<PreparedMediaFile | undefined>;
}
interface ObservedFile {
  readonly kind: "private" | "group";
  readonly peer: number;
  readonly fid: string;
  readonly name: string;
  readonly size?: number;
  readonly expires: number;
}
const row = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const numeric = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const fileId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);
const unsupported = (): LocalOneBotActionResult => ({ status: "failed", retcode: 1404 });
const uncertain = (): LocalOneBotActionResult => ({ status: "unknown", retcode: 1500 });

/** The provider supplies this URL after an authenticated file lookup; never accept a chat-supplied URL. */
export function icqqFileDownloadUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 8192 || /[\\\s\u0000-\u001f]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port || url.hash) return;
  if (![".qq.com", ".qq.com.cn"].some(suffix => url.hostname.endsWith(suffix))) return;
  return url;
}
async function untilAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void pending.catch(() => {}); throw signal.reason; }
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Per-connection opaque handles prevent a file ID from selecting another peer or another account. */
export function createIcqqFileTransfer(account: number, native: IcqqFileClient, isOnline: () => boolean,
  options: IcqqFileTransferOptions = {}) {
  const observed = new Map<string, ObservedFile>();
  const references = new Map<string, string>();
  const reference = (kind: ObservedFile["kind"], peer: number, fid: string) => JSON.stringify([kind, peer, fid]);
  function forget(handle: string) {
    const entry = observed.get(handle);
    if (entry) {
      const key = reference(entry.kind, entry.peer, entry.fid);
      if (references.get(key) === handle) references.delete(key);
      observed.delete(handle);
    }
  }
  const now = options.clock ?? Date.now;
  const request = options.request ?? fetch;
  const active = (signal: AbortSignal) => !signal.aborted && native.uin === account && isOnline();
  function observe(kind: ObservedFile["kind"], peer: number, fid: unknown, name: unknown, size?: unknown): string | undefined {
    if (!numeric(peer) || !fileId(fid) || !isChatFileName(name) || (size !== undefined &&
      (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0))) return;
    const key = reference(kind, peer, fid);
    const existing = references.get(key);
    const entry = existing === undefined ? undefined : observed.get(existing);
    if (existing && entry && entry.expires <= now()) forget(existing);
    else if (existing && entry) {
      if (entry.name !== name || entry.size !== undefined && size !== undefined && entry.size !== size) return;
      observed.delete(existing);
      observed.set(existing, entry.size === undefined && size !== undefined ? { ...entry, size: size as number } : entry);
      return existing;
    }
    const handle = "icqqfile_" + randomUUID().replaceAll("-", "");
    observed.set(handle, { kind, peer, fid, name, size: size as number | undefined, expires: now() + 60 * 60_000 });
    references.set(key, handle);
    if (observed.size > 12000) forget(observed.keys().next().value!);
    return handle;
  }
  const groupFiles = createIcqqGroupFiles(account, native, isOnline, (group, fid, name, size) => observe("group", group, fid, name, size), now);
  async function info(entry: ObservedFile, signal: AbortSignal) {
    if (!active(signal)) return;
    const target = entry.kind === "group" ? native.pickGroup(entry.peer, true) : native.pickFriend(entry.peer, true);
    if (typeof target.getFileUrl !== "function") return;
    const source = await untilAbort(Promise.resolve().then(() => target.getFileUrl!(entry.fid)), signal);
    if (!active(signal)) return;
    return icqqFileDownloadUrl(source);
  }
  async function bytes(url: URL, size: number | undefined, signal: AbortSignal): Promise<Uint8Array | undefined> {
    if (size !== undefined && (size < 1 || size > maxChatFileBytes)) return;
    const response = await request(url, { redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", signal });
    if (!response.ok || response.redirected || !response.body || Number(response.headers.get("content-length")) > maxChatFileBytes) {
      await response.body?.cancel().catch(() => {}); return;
    }
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const part = await untilAbort(reader.read(), signal); if (part.done) break;
        length += part.value.byteLength;
        if (length > (size ?? maxChatFileBytes)) return;
        chunks.push(part.value);
      }
      if (!length || (size !== undefined && length !== size)) return;
      return Buffer.concat(chunks, length);
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async function resolvePrepared(kind: "group" | "private", peer: number, uri: unknown, name: unknown, type: MediaKind,
    signal: AbortSignal): Promise<PreparedMediaFile | undefined> {
    if (!active(signal) || !numeric(peer) || typeof uri !== "string" || !isChatFileName(name) || !options.resolvePreparedFile) return;
    let lease: PreparedMediaFile | undefined;
    try {
      lease = await options.resolvePreparedFile({ account, kind, peer, uri, name, type }, signal);
      if (lease && active(signal) && isAbsolute(lease.path) && Number.isSafeInteger(lease.size) && lease.size > 0 &&
          lease.size <= maxPreparedMediaBytes && typeof lease.release === "function") return lease;
    } catch { /* Capability lookup is preflight and never sends a message. */ }
    await lease?.release().catch(() => {});
  }
  async function execute(action: string, params: Row, signal: AbortSignal): Promise<LocalOneBotActionResult | undefined> {
    if (["get_group_root_files", "get_group_files_by_folder", "delete_group_file"].includes(action)) return groupFiles(action, params, signal);
    if (!["upload_private_file", "upload_group_file", "get_file", "get_private_file_url", "get_group_file_url"].includes(action)) return;
    if (!active(signal)) return unsupported();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(action.startsWith("upload_") ? 120_000 : 30_000)]);
    if (action.startsWith("upload_")) {
      const group = action === "upload_group_file";
      const peer = group ? params.group_id : params.user_id;
      if (!numeric(peer) || !isChatFileName(params.name) || (params.folder !== undefined && params.folder !== "/")) return unsupported();
      let prepared: PreparedMediaFile | undefined;
      let submitted = false;
      try {
        const data = typeof params.file === "string" && params.file.startsWith("base64://") ? decodeChatFileBytes(params.file) : undefined;
        if (!data && typeof params.file === "string" && options.resolvePreparedFile) {
          prepared = await resolvePrepared(group ? "group" : "private", peer, params.file, params.name, "file", deadline);
        }
        if (!data && (!prepared || !isAbsolute(prepared.path) || !Number.isSafeInteger(prepared.size) ||
            prepared.size < 1 || prepared.size > maxPreparedMediaBytes || typeof prepared.release !== "function")) return unsupported();
        if (!active(deadline)) return unsupported();
        const target = group ? native.pickGroup(peer, true) : native.pickFriend(peer, true);
        if (typeof target.sendFile !== "function") return unsupported();
        // Only explicit prepared capability output may become an SDK filesystem path.
        const input = data ? Buffer.from(data) : prepared!.path;
        submitted = true;
        const send = group
          ? (target as IcqqGroupFiles).sendFile!(input, "/", params.name)
          : (target as IcqqFriendFiles).sendFile!(input, params.name);
        const result = await untilAbort(Promise.resolve(send), deadline);
        const fid = group ? row(result) ? result.fid : undefined : result;
        if (!fileId(fid) || !active(deadline)) return uncertain();
        const handle = observe(group ? "group" : "private", peer, fid, params.name, data?.byteLength ?? prepared!.size);
        return handle ? { status: "ok", data: { file_id: handle } } : uncertain();
      } catch { return submitted ? uncertain() : unsupported(); }
      finally { await prepared?.release().catch(() => {}); }
    }
    const handle = action === "get_file" ? params.file : params.file_id;
    const entry = typeof handle === "string" ? observed.get(handle) : undefined;
    if (entry && entry.expires <= now()) forget(String(handle));
    if (!entry || entry.expires <= now() || action === "get_group_file_url" &&
        (entry.kind !== "group" || params.group_id !== entry.peer) || action === "get_private_file_url" &&
        (entry.kind !== "private" || (params.user_id !== undefined && params.user_id !== entry.peer))) return unsupported();
    try {
      const url = await info(entry, deadline);
      if (!url) return unsupported();
      if (action !== "get_file") return active(deadline) ? { status: "ok", data: { url: url.href } } : uncertain();
      const data = await bytes(url, entry.size, deadline);
      return data && active(deadline) ? { status: "ok", data: { file_name: entry.name, base64: Buffer.from(data).toString("base64") } } : uncertain();
    } catch { return uncertain(); }
  }
  return { observe, execute, prepared: resolvePrepared };
}
