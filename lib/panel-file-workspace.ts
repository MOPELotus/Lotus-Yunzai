import { constants, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasPublicMode, samePath } from "./private-path.ts";
import { lockFile } from "./file-lock.ts";
import { exists, syncDirectory, writeJournal } from "./filesystem-transaction.ts";

export const fileWorkspaceLimits = Object.freeze({
  fileBytes: 32 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, files: 512,
  chunkBytes: 1024 * 1024, depth: 8, uploads: 8, trash: 128, directories: 256, storageBytes: 256 * 1024 * 1024, retentionMs: 30 * 24 * 60 * 60 * 1000,
});
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const sha = /^[0-9a-f]{64}$/u;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const blocked = /(?:cookie|credential|token|secret|password|passwd|session|authorization|id_rsa|id_ed25519)|^(?:config|accounts?|auth|logs?|node_modules|internal|data|backup)$|\.(?:pem|key|p12|pfx|sqlite3?|db|env|exe|dll|so|dylib|sh|bat|cmd|ps1)$/iu;

export class FileWorkspaceError extends Error {
  constructor(readonly code: "path" | "unsafe" | "limit" | "conflict" | "missing" | "permission" | "invalid" | "integrity") {
    super(`file-workspace-${code}`);
  }
}
export function checkedWorkspacePath(value: unknown, allowRoot = false): string {
  if (typeof value !== "string" || value.length > 1024 || (!value && !allowRoot) || isAbsolute(value) || /[\\\u0000-\u001f\u007f:%]/u.test(value)) throw new FileWorkspaceError("path");
  if (!value && allowRoot) return "";
  const segments = value.split("/");
  if (segments.length > fileWorkspaceLimits.depth || segments.some(part => !part || part.startsWith(".") || part.endsWith(".") || part.trim() !== part || part.length > 120 || part.normalize("NFC") !== part || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) || blocked.test(part))) throw new FileWorkspaceError("path");
  return value;
}
export function workspacePathKey(path: string) { return checkedWorkspacePath(path).normalize("NFC").toUpperCase(); }
export function checkedWorkspaceContent(path: string, bytes: Uint8Array) {
  checkedWorkspacePath(path);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > fileWorkspaceLimits.fileBytes) throw new FileWorkspaceError("limit");
  // This dedicated area is not a credential import channel. Inspect text-shaped payloads without executing them.
  const text = Buffer.from(bytes).toString("utf8");
  if (/-----BEGIN (?:[A-Z0-9 ]* )?PRIVATE KEY-----/u.test(text) ||
      /(?:["'](?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|cookie|authorization|secret)["']\s*:\s*["'][^"'\r\n]{3,}["']|(?:^|\n)\s*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|PASSWORD|PASSWD|COOKIE|AUTHORIZATION|SECRET)\s*=\s*\S{3,}|\b(?:SESSDATA|ltoken_v2|cookie_token_v2|stoken_v2|login_ticket)=\S+|\bBearer\s+[A-Za-z0-9._~+/-]{20,})/imu.test(text)) throw new FileWorkspaceError("unsafe");
}
function identity(info: Stats, directory: boolean, links = 1) {
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || hasPublicMode(info) ||
      (process.getuid && info.uid !== process.getuid()) || (!directory && info.nlink !== links)) throw new FileWorkspaceError("unsafe");
}
async function privateDirectory(directory: string) {
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  identity(await lstat(directory), true);
  if (!samePath(await realpath(directory), resolve(directory))) throw new FileWorkspaceError("unsafe");
  return directory;
}
async function existingPrivateDirectory(directory: string) {
  identity(await lstat(directory), true);
  if (!samePath(await realpath(directory), resolve(directory))) throw new FileWorkspaceError("unsafe");
  return directory;
}
async function boundedRead(file: string, max: number, links = 1): Promise<Buffer> {
  const checked = await lstat(file).catch(error => { if (missing(error)) throw new FileWorkspaceError("missing"); throw error; });
  identity(checked, false, links);
  if (!samePath(await realpath(file), resolve(file))) throw new FileWorkspaceError("unsafe");
  if (checked.size > max) throw new FileWorkspaceError("limit");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat(); identity(before, false, links);
    if (before.dev !== checked.dev || before.ino !== checked.ino || before.size !== checked.size || before.ctimeMs !== checked.ctimeMs) throw new FileWorkspaceError("conflict");
    const bytes = Buffer.alloc(before.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new FileWorkspaceError("conflict");
      offset += bytesRead;
    }
    const after = await handle.stat(), current = await lstat(file);
    identity(current, false, links);
    if (after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.ctimeMs !== before.ctimeMs || after.mtimeMs !== before.mtimeMs ||
        current.dev !== before.dev || current.ino !== before.ino || !samePath(await realpath(file), resolve(file))) throw new FileWorkspaceError("conflict");
    return bytes;
  } finally { await handle.close(); }
}
async function exclusiveWrite(file: string, bytes: Uint8Array) {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}
async function recoverKnownLink(staging: string, destination: string, remove: "staging" | "destination", expected?: { sha256: string; size?: number }) {
  if (!await exists(staging) || !await exists(destination)) return;
  const [source, target] = await Promise.all([lstat(staging), lstat(destination)]);
  if (source.isFile() && target.isFile() && !source.isSymbolicLink() && !target.isSymbolicLink() &&
      source.nlink === 2 && target.nlink === 2 && source.dev === target.dev && source.ino === target.ino &&
      !hasPublicMode(source) && (!process.getuid || source.uid === process.getuid())) {
    if (expected) {
      const content = await boundedRead(staging, expected.size ?? fileWorkspaceLimits.fileBytes, 2);
      if (expected.size !== undefined && content.byteLength !== expected.size || digest(content) !== expected.sha256) throw new FileWorkspaceError("conflict");
    } else if (remove === "destination") throw new FileWorkspaceError("invalid");
    await rm(remove === "staging" ? staging : destination);
  }
}
function requireActive(active: () => boolean) { if (!active()) throw new FileWorkspaceError("permission"); }
type Upload = { id: string; path: string; size: number; sha256: string; received: number; createdAt: number; completed?: boolean };
type RestoreItem = { path: string; sha256: string; beforeSha256?: string };
type TrashRecord = { id: string; kind: "deleted"; path: string; createdAt: number; expiresAt: number } |
  { id: string; kind: "restore"; path: string; createdAt: number; expiresAt: number; state: "applying" | "ready"; entries: RestoreItem[] };
export type WorkspaceEntry = { path: string; name: string; directory: boolean; size: number; modifiedAt: number };

/** A deliberately separate file area; callers never supply a host or production directory. */
export class PanelFileWorkspace {
  readonly directory: string;
  private device?: number;
  constructor(root: URL | string) {
    const installation = typeof root === "string" ? root : fileURLToPath(root);
    this.directory = join(resolve(installation), "internal", "panel-files");
  }
  private async initialize() {
    const parent = dirname(this.directory);
    // internal may contain unrelated operator records. It is never enumerated by this service.
    try { await mkdir(parent, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || !samePath(await realpath(parent), parent)) throw new FileWorkspaceError("unsafe");
    await privateDirectory(this.directory);
    const device = (await lstat(this.directory)).dev;
    if (this.device !== undefined && this.device !== device) throw new FileWorkspaceError("unsafe");
    this.device = device;
    for (const name of ["workspace", "uploads", "trash", "backups"]) {
      await privateDirectory(join(this.directory, name)); this.sameDevice(await lstat(join(this.directory, name)));
    }
  }
  private sameDevice(info: Stats) { if (info.dev !== this.device) throw new FileWorkspaceError("unsafe"); }
  private async recoverMetadata(directory: string) {
    const target = join(directory, "meta.json");
    for (const name of await readdir(directory)) {
      if (!name.startsWith("meta.json.") || !uuid.test(name.slice(10))) continue;
      const temporary = join(directory, name);
      await recoverKnownLink(temporary, target, "staging");
      if (await exists(temporary)) { const info = await lstat(temporary); identity(info, false); this.sameDevice(info); await rm(temporary); }
      await syncDirectory(directory);
    }
  }
  private async recoverRecordDirectories(kind: "uploads" | "trash") {
    const base = join(this.directory, kind);
    for (const id of await readdir(base)) {
      if (!uuid.test(id)) throw new FileWorkspaceError("unsafe");
      const directory = await existingPrivateDirectory(join(base, id)); this.sameDevice(await lstat(directory));
      await this.recoverMetadata(directory);
      if (await exists(join(directory, "meta.json"))) continue;
      const names = await readdir(directory);
      for (const name of names) {
        const allowed = kind === "uploads" ? name === "content" : /^(?:before|after)-\d+$/u.test(name) || /^undo-\d+-[0-9a-f-]+$/u.test(name);
        const info = await lstat(join(directory, name)); identity(info, false); this.sameDevice(info);
        if (!allowed || info.size > fileWorkspaceLimits.fileBytes) throw new FileWorkspaceError("unsafe");
      }
      await rm(directory, { recursive: true }); await syncDirectory(base);
    }
  }
  async storageDirectory(name: "backups") {
    if (name !== "backups") throw new FileWorkspaceError("path");
    await this.initialize();
    return privateDirectory(join(this.directory, name));
  }
  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    await this.initialize();
    const lockPath = join(this.directory, "workspace.sqlite");
    try {
      const handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      await handle.close();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    identity(await lstat(lockPath), false);
    const lock = await lockFile(lockPath, "panel-files", 2_000, "file-workspace-conflict");
    try {
      // SQLite creation obeys the process umask; enforce private mode before any data work.
      const handle = await open(lockPath, constants.O_RDWR | constants.O_NOFOLLOW);
      try { await handle.chmod(0o600); } finally { await handle.close(); }
      await this.recoverRecordDirectories("uploads"); await this.recoverRecordDirectories("trash");
      for (const record of await this.trashRecords()) if (record.kind === "restore" && record.state === "applying") await this.undoRecord(record);
      return await operation();
    } finally { lock.close(); }
  }
  private async location(path: string, createParents = false, allowRoot = false) {
    checkedWorkspacePath(path, allowRoot);
    let current = join(this.directory, "workspace");
    await privateDirectory(current); this.sameDevice(await lstat(current));
    const parts = path ? path.split("/") : [];
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (createParents) await privateDirectory(current);
      else { identity(await lstat(current), true); if (!samePath(await realpath(current), current)) throw new FileWorkspaceError("unsafe"); }
      this.sameDevice(await lstat(current));
    }
    const target = path ? join(current, parts.at(-1)!) : current;
    if (await exists(target)) this.sameDevice(await lstat(target));
    return target;
  }
  private async allEntries(): Promise<WorkspaceEntry[]> {
    const entries: WorkspaceEntry[] = [];
    const scan = async (path: string) => {
      const directory = await this.location(path, false, true);
      identity(await lstat(directory), true);
      if (!samePath(await realpath(directory), directory)) throw new FileWorkspaceError("unsafe");
      for (const name of await readdir(directory)) {
        const child = path ? `${path}/${name}` : name;
        checkedWorkspacePath(child);
        const info = await lstat(join(directory, name));
        identity(info, info.isDirectory()); this.sameDevice(info);
        entries.push({ path: child, name, directory: info.isDirectory(), size: info.size, modifiedAt: info.mtimeMs });
        if (entries.length > fileWorkspaceLimits.files + fileWorkspaceLimits.directories) throw new FileWorkspaceError("limit");
        if (info.isDirectory()) await scan(child);
      }
    };
    await scan("");
    return entries;
  }
  private checkCapacity(entries: WorkspaceEntry[], replacements: { path: string; size: number }[] = [], newDirectories: string[] = []) {
    const all = new Map<string, { path: string; directory: boolean; size: number }>();
    const add = (path: string, directory: boolean, size = 0) => {
      const key = workspacePathKey(path), existing = all.get(key);
      if (existing && (existing.path !== path || existing.directory !== directory)) throw new FileWorkspaceError("conflict");
      all.set(key, { path, directory, size });
    };
    for (const entry of entries) add(entry.path, entry.directory, entry.size);
    const parents = (path: string) => { const parts = path.split("/"); for (let i = 1; i < parts.length; i++) add(parts.slice(0, i).join("/"), true); };
    const selected = new Set<string>();
    for (const entry of replacements) {
      const key = workspacePathKey(entry.path);
      if (selected.has(key)) throw new FileWorkspaceError("invalid"); selected.add(key);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > fileWorkspaceLimits.fileBytes) throw new FileWorkspaceError("limit");
      parents(entry.path); add(entry.path, false, entry.size);
    }
    for (const path of newDirectories) { parents(path); add(path, true); }
    const files = [...all.values()].filter(entry => !entry.directory), directories = all.size - files.length;
    if (files.length > fileWorkspaceLimits.files || directories > fileWorkspaceLimits.directories || all.size > fileWorkspaceLimits.files + fileWorkspaceLimits.directories ||
        files.reduce((sum, entry) => sum + entry.size, 0) > fileWorkspaceLimits.totalBytes) throw new FileWorkspaceError("limit");
  }
  private async storageUsage() {
    let total = (await this.allEntries()).filter(entry => !entry.directory).reduce((sum, entry) => sum + entry.size, 0), count = 0;
    const scan = async (directory: string, depth: number) => {
      if (depth > fileWorkspaceLimits.depth + 3) throw new FileWorkspaceError("unsafe");
      await existingPrivateDirectory(directory); this.sameDevice(await lstat(directory));
      for (const name of await readdir(directory)) {
        if (++count > 200_000) throw new FileWorkspaceError("limit");
        const path = join(directory, name), info = await lstat(path); identity(info, info.isDirectory()); this.sameDevice(info);
        if (info.isDirectory()) await scan(path, depth + 1); else total += info.size;
        if (total > fileWorkspaceLimits.storageBytes) throw new FileWorkspaceError("limit");
      }
    };
    await scan(join(this.directory, "trash"), 0);
    for (const id of await readdir(join(this.directory, "uploads"))) {
      const record = await this.uploadRecord(id);
      if (!record.completed) total += record.size;
      total += (await lstat(join(this.directory, "uploads", id, "meta.json"))).size;
    }
    return total;
  }
  private async checkStorage(extra: number) {
    if (await this.storageUsage() + extra > fileWorkspaceLimits.storageBytes) throw new FileWorkspaceError("limit");
  }
  private async inspectTrashContent(content: string, path: string): Promise<WorkspaceEntry[]> {
    const entries: WorkspaceEntry[] = [];
    const scan = async (physical: string, logical: string) => {
      checkedWorkspacePath(logical);
      const info = await lstat(physical); identity(info, info.isDirectory()); this.sameDevice(info);
      if (!samePath(await realpath(physical), resolve(physical))) throw new FileWorkspaceError("unsafe");
      entries.push({ path: logical, name: logical.split("/").at(-1)!, directory: info.isDirectory(), size: info.size, modifiedAt: info.mtimeMs });
      if (entries.length > fileWorkspaceLimits.files + fileWorkspaceLimits.directories) throw new FileWorkspaceError("limit");
      if (info.isDirectory()) { for (const name of await readdir(physical)) await scan(join(physical, name), logical + "/" + name); }
      else checkedWorkspaceContent(logical, await boundedRead(physical, fileWorkspaceLimits.fileBytes));
    };
    await scan(content, path);
    this.checkCapacity(entries);
    return entries;
  }

  async list(path = "") {
    return this.locked(async () => {
      checkedWorkspacePath(path, true);
      const directory = await this.location(path, false, true); identity(await lstat(directory), true);
      const all = await this.allEntries(); this.checkCapacity(all);
      return { path, entries: all.filter(entry => (entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "") === path)
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)),
      usage: { files: all.filter(entry => !entry.directory).length, bytes: all.filter(entry => !entry.directory).reduce((a, b) => a + b.size, 0) }, limits: fileWorkspaceLimits };
    });
  }
  async mkdir(path: string, active = () => true) {
    return this.locked(async () => {
      const all = await this.allEntries();
      this.checkCapacity(all, [], [path]);
      const location = await this.location(path); requireActive(active);
      try { await mkdir(location, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FileWorkspaceError("conflict"); throw error; }
      await syncDirectory(dirname(location));
    });
  }
  async read(path: string) { return this.locked(async () => { const bytes = await boundedRead(await this.location(path), fileWorkspaceLimits.fileBytes); checkedWorkspaceContent(path, bytes); return bytes; }); }
  async snapshot(paths?: string[]) {
    return this.locked(async () => {
      const all = await this.allEntries(); this.checkCapacity(all);
      const files = paths === undefined ? all.filter(entry => !entry.directory).map(entry => entry.path) : paths;
      if (!Array.isArray(files) || !files.length || files.length > fileWorkspaceLimits.files || new Set(files.map(path => workspacePathKey(path))).size !== files.length) throw new FileWorkspaceError("invalid");
      const result: { path: string; bytes: Uint8Array }[] = [];
      let total = 0;
      for (const path of files) { const bytes = await boundedRead(await this.location(path), fileWorkspaceLimits.fileBytes); checkedWorkspaceContent(path, bytes); total += bytes.length; if (total > fileWorkspaceLimits.totalBytes) throw new FileWorkspaceError("limit"); result.push({ path, bytes }); }
      return result;
    });
  }
  private async uploadRecord(id: string): Promise<Upload> {
    if (!uuid.test(id)) throw new FileWorkspaceError("invalid");
    const directory = await existingPrivateDirectory(join(this.directory, "uploads", id));
    const record: Upload = JSON.parse((await boundedRead(join(directory, "meta.json"), 4096)).toString("utf8"));
    if (record.id !== id || checkedWorkspacePath(record.path) !== record.path || !Number.isSafeInteger(record.size) || record.size < 0 || record.size > fileWorkspaceLimits.fileBytes || !sha.test(record.sha256) || !Number.isSafeInteger(record.received) || record.received < 0 || record.received > record.size || !Number.isSafeInteger(record.createdAt)) throw new FileWorkspaceError("invalid");
    const content = join(directory, "content");
    // Also recover a publication made by an interrupted older link-based writer.
    await recoverKnownLink(content, await this.location(record.path), "destination", { sha256: record.sha256, size: record.size });
    if (!await exists(content)) {
      const destination = await this.location(record.path);
      const committed = await boundedRead(destination, fileWorkspaceLimits.fileBytes);
      if (record.received !== record.size || digest(committed) !== record.sha256) throw new FileWorkspaceError("integrity");
      checkedWorkspaceContent(record.path, committed);
      return { ...record, completed: true };
    }
    const bytes = await boundedRead(content, fileWorkspaceLimits.fileBytes);
    // A completed chunk write may precede the journal during a crash. The journal is the acknowledged boundary.
    if (bytes.length < record.received) throw new FileWorkspaceError("integrity");
    if (bytes.length > record.received) {
      const handle = await open(join(directory, "content"), constants.O_WRONLY | constants.O_NOFOLLOW);
      try { await handle.truncate(record.received); await handle.sync(); } finally { await handle.close(); }
    }
    return record;
  }
  async beginUpload(path: string, size: number, sha256: string, active = () => true) {
    return this.locked(async () => {
      checkedWorkspacePath(path);
      if (!Number.isSafeInteger(size) || size < 0 || size > fileWorkspaceLimits.fileBytes || !sha.test(sha256)) throw new FileWorkspaceError("invalid");
      const location = await this.location(path); if (await exists(location)) throw new FileWorkspaceError("conflict");
      const all = await this.allEntries(); this.checkCapacity(all, [{ path, size }]);
      const directory = join(this.directory, "uploads"), names = await readdir(directory);
      let count = 0;
      for (const id of names) {
        if (!uuid.test(id)) throw new FileWorkspaceError("unsafe");
        const record = await this.uploadRecord(id);
        if (record.path === path && record.size === size && record.sha256 === sha256) return record;
        if (workspacePathKey(record.path) === workspacePathKey(path)) throw new FileWorkspaceError("conflict");
        count++;
      }
      if (count >= fileWorkspaceLimits.uploads) throw new FileWorkspaceError("limit");
      await this.checkStorage(size);
      requireActive(active);
      const id = crypto.randomUUID(), target = await privateDirectory(join(directory, id));
      const record: Upload = { id, path, size, sha256, received: 0, createdAt: Date.now() };
      await exclusiveWrite(join(target, "content"), new Uint8Array()); await writeJournal(join(target, "meta.json"), record, true);
      return record;
    });
  }
  async uploadStatus(id: string) { return this.locked(() => this.uploadRecord(id)); }
  async uploadList() {
    return this.locked(async () => {
      const entries: Upload[] = [];
      for (const id of await readdir(join(this.directory, "uploads"))) {
        const record = await this.uploadRecord(id);
        if (!record.completed) entries.push(record);
      }
      return { entries: entries.sort((a, b) => b.createdAt - a.createdAt) };
    });
  }
  async appendUpload(id: string, offset: number, bytes: Uint8Array, active = () => true) {
    return this.locked(async () => {
      const record = await this.uploadRecord(id);
      if (record.completed) return record;
      if (!Number.isSafeInteger(offset) || offset < 0 || bytes.byteLength === 0 || bytes.byteLength > fileWorkspaceLimits.chunkBytes || offset + bytes.length > record.size) throw new FileWorkspaceError("invalid");
      const file = join(this.directory, "uploads", id, "content");
      if (offset < record.received && offset + bytes.length <= record.received) {
        const existing = await boundedRead(file, fileWorkspaceLimits.fileBytes);
        if (!existing.subarray(offset, offset + bytes.length).equals(Buffer.from(bytes))) throw new FileWorkspaceError("conflict");
        return record;
      }
      if (offset !== record.received) throw new FileWorkspaceError("conflict");
      const handle = await open(file, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        requireActive(active);
        for (let written = 0; written < bytes.length;) { const result = await handle.write(bytes, written, bytes.length - written, offset + written); if (!result.bytesWritten) throw new FileWorkspaceError("integrity"); written += result.bytesWritten; }
        await handle.sync(); requireActive(active);
        record.received += bytes.length;
        await writeJournal(join(this.directory, "uploads", id, "meta.json"), record, false);
      } finally { await handle.close(); }
      return record;
    });
  }
  async finishUpload(id: string, active = () => true) {
    return this.locked(async () => {
      const record = await this.uploadRecord(id);
      if (record.completed) { requireActive(active); await rm(join(this.directory, "uploads", id), { recursive: true }); return { path: record.path, size: record.size }; }
      if (record.received !== record.size) throw new FileWorkspaceError("conflict");
      const source = join(this.directory, "uploads", id, "content"), bytes = await boundedRead(source, fileWorkspaceLimits.fileBytes);
      if (digest(bytes) !== record.sha256) throw new FileWorkspaceError("integrity");
      checkedWorkspaceContent(record.path, bytes);
      const destination = await this.location(record.path); this.checkCapacity(await this.allEntries(), [{ path: record.path, size: bytes.length }]);
      requireActive(active);
      if (await exists(destination)) throw new FileWorkspaceError("conflict");
      await rename(source, destination); await syncDirectory(dirname(destination));
      await rm(join(this.directory, "uploads", id), { recursive: true });
      return { path: record.path, size: bytes.length };
    });
  }
  async cancelUpload(id: string, active = () => true) {
    return this.locked(async () => { await this.uploadRecord(id); requireActive(active); await rm(join(this.directory, "uploads", id), { recursive: true }); });
  }
  private async trashRecords(): Promise<TrashRecord[]> {
    const records: TrashRecord[] = [];
    for (const id of await readdir(join(this.directory, "trash"))) {
      if (!uuid.test(id)) throw new FileWorkspaceError("unsafe");
      const directory = await existingPrivateDirectory(join(this.directory, "trash", id));
      const value: TrashRecord = JSON.parse((await boundedRead(join(directory, "meta.json"), 262144)).toString("utf8"));
      if (value.id !== id || !["deleted", "restore"].includes(value.kind) || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt)) throw new FileWorkspaceError("invalid");
      if (value.kind === "deleted") checkedWorkspacePath(value.path);
      else if (!["ready", "applying"].includes(value.state) || !Array.isArray(value.entries) || value.entries.length > fileWorkspaceLimits.files || value.entries.some(entry => checkedWorkspacePath(entry.path) !== entry.path || !sha.test(entry.sha256) || entry.beforeSha256 !== undefined && !sha.test(entry.beforeSha256))) throw new FileWorkspaceError("invalid");
      records.push(value);
    }
    return records;
  }
  async trashList() { return this.locked(async () => ({ entries: (await this.trashRecords()).map(record => ({ id: record.id, kind: record.kind, path: record.path, createdAt: record.createdAt, expiresAt: record.expiresAt, files: record.kind === "restore" ? record.entries.length : undefined })).sort((a, b) => b.createdAt - a.createdAt), retentionMs: fileWorkspaceLimits.retentionMs })); }
  async trash(path: string, active = () => true) {
    return this.locked(async () => {
      const location = await this.location(path); identity(await lstat(location), (await lstat(location)).isDirectory());
      await this.allEntries();
      if ((await this.trashRecords()).length >= fileWorkspaceLimits.trash) throw new FileWorkspaceError("limit");
      const id = crypto.randomUUID(), directory = await privateDirectory(join(this.directory, "trash", id)), createdAt = Date.now();
      const record: TrashRecord = { id, kind: "deleted", path, createdAt, expiresAt: createdAt + fileWorkspaceLimits.retentionMs };
      try { await writeJournal(join(directory, "meta.json"), record, true); requireActive(active); await rename(location, join(directory, "content")); await syncDirectory(dirname(location)); }
      catch (error) { if (!await exists(join(directory, "content"))) await rm(directory, { recursive: true, force: true }); throw error; }
      return { id };
    });
  }
  async restoreTrash(id: string, active = () => true) {
    return this.locked(async () => {
      const record = (await this.trashRecords()).find(record => record.id === id);
      if (!record || record.kind !== "deleted") throw new FileWorkspaceError("missing");
      const directory = join(this.directory, "trash", id), content = join(directory, "content");
      const restored = await this.inspectTrashContent(content, record.path), current = await this.allEntries();
      this.checkCapacity(current, restored.filter(entry => !entry.directory), restored.filter(entry => entry.directory).map(entry => entry.path));
      requireActive(active);
      const location = await this.location(record.path, true);
      if (await exists(location)) throw new FileWorkspaceError("conflict");
      const moved = async () => { requireActive(active); await rename(content, location); this.checkCapacity(await this.allEntries()); };
      try { await moved(); } catch (error) { if (await exists(location) && !await exists(content)) await rename(location, content); throw error; }
      await rm(directory, { recursive: true }); await syncDirectory(dirname(location));
      return { path: record.path };
    });
  }
  async restore(entries: { path: string; bytes: Uint8Array }[], active = () => true): Promise<{ restored: number; recoveryId?: string }> {
    return this.locked(async () => {
      if (!Array.isArray(entries) || !entries.length || entries.length > fileWorkspaceLimits.files || new Set(entries.map(entry => workspacePathKey(entry.path))).size !== entries.length) throw new FileWorkspaceError("invalid");
      for (const entry of entries) checkedWorkspaceContent(entry.path, entry.bytes);
      requireActive(active);
      const currentEntries = await this.allEntries();
      this.checkCapacity(currentEntries, entries.map(entry => ({ path: entry.path, size: entry.bytes.byteLength })));
      const oldSizes = new Map(currentEntries.filter(entry => !entry.directory).map(entry => [workspacePathKey(entry.path), entry.size]));
      await this.checkStorage(entries.reduce((sum, entry) => sum + entry.bytes.byteLength + (oldSizes.get(workspacePathKey(entry.path)) ?? 0), 0));
      if ((await this.trashRecords()).length >= fileWorkspaceLimits.trash) throw new FileWorkspaceError("limit");
      // No entry may be another entry's parent.
      if (entries.some(entry => entries.some(other => other.path !== entry.path && workspacePathKey(entry.path).startsWith(workspacePathKey(other.path) + "/")))) throw new FileWorkspaceError("path");
      const id = crypto.randomUUID(), directory = await privateDirectory(join(this.directory, "trash", id)), createdAt = Date.now();
      const record: Extract<TrashRecord, { kind: "restore" }> = { id, kind: "restore", path: entries[0]!.path, createdAt, expiresAt: createdAt + fileWorkspaceLimits.retentionMs, state: "applying", entries: [] };
      let journal = false;
      try {
        for (const [index, entry] of entries.entries()) {
          const target = await this.location(entry.path, true);
          let beforeSha256: string | undefined;
          if (await exists(target)) { const before = await boundedRead(target, fileWorkspaceLimits.fileBytes); beforeSha256 = digest(before); await exclusiveWrite(join(directory, `before-${index}`), before); }
          await exclusiveWrite(join(directory, `after-${index}`), entry.bytes);
          record.entries.push({ path: entry.path, sha256: digest(entry.bytes), ...(beforeSha256 ? { beforeSha256 } : {}) });
        }
        await writeJournal(join(directory, "meta.json"), record, true); journal = true;
        for (const [index, entry] of record.entries.entries()) {
          const target = await this.location(entry.path);
          const current = await exists(target) ? digest(await boundedRead(target, fileWorkspaceLimits.fileBytes)) : undefined;
          if (current !== entry.beforeSha256) throw new FileWorkspaceError("conflict");
          requireActive(active);
          await rename(join(directory, `after-${index}`), target);
          await syncDirectory(dirname(target));
        }
        requireActive(active); record.state = "ready"; await writeJournal(join(directory, "meta.json"), record, false);
        return { restored: entries.length, recoveryId: id };
      } catch (error) {
        if (journal) await this.undoRecord(record);
        else await rm(directory, { recursive: true, force: true });
        throw error;
      }
    });
  }
  private async undoRecord(record: Extract<TrashRecord, { kind: "restore" }>, active = () => true) {
    const directory = join(this.directory, "trash", record.id);
    const originals = new Map<number, Buffer>();
    // Validate every destination before changing any; later user edits must survive.
    for (const entry of record.entries) {
      if (record.state === "applying") {
        const index = record.entries.indexOf(entry);
        await recoverKnownLink(join(directory, `after-${index}`), await this.location(entry.path), "staging", { sha256: entry.sha256 });
      }
      const target = await this.location(entry.path);
      const current = await exists(target) ? digest(await boundedRead(target, fileWorkspaceLimits.fileBytes)) : undefined;
      if (record.state === "ready" ? current !== entry.sha256 : current !== entry.sha256 && current !== entry.beforeSha256 && current !== undefined) throw new FileWorkspaceError("conflict");
    }
    for (const [index, entry] of record.entries.entries()) if (entry.beforeSha256) {
      const before = await boundedRead(join(directory, `before-${index}`), fileWorkspaceLimits.fileBytes);
      if (digest(before) !== entry.beforeSha256) throw new FileWorkspaceError("integrity");
      originals.set(index, before);
    }
    requireActive(active);
    const previousState = record.state;
    record.state = "applying";
    await writeJournal(join(directory, "meta.json"), record, false);
    if (!active()) { record.state = previousState; await writeJournal(join(directory, "meta.json"), record, false); throw new FileWorkspaceError("permission"); }
    let started = false, prepared: string | undefined;
    try {
      for (const [index, entry] of record.entries.entries()) {
        const target = await this.location(entry.path);
        if (entry.beforeSha256) {
          // Retain the immutable original until the whole rollback finishes.
          prepared = join(directory, `undo-${index}-${crypto.randomUUID()}`);
          await exclusiveWrite(prepared, originals.get(index)!);
          if (!started) requireActive(active);
          started = true;
          await rename(prepared, target); prepared = undefined;
        } else {
          if (!started) requireActive(active);
          started = true;
          await rm(target, { force: true });
        }
        await syncDirectory(dirname(target));
      }
    } catch (error) {
      if (!started) {
        if (prepared) await rm(prepared, { force: true });
        record.state = previousState; await writeJournal(join(directory, "meta.json"), record, false);
      }
      throw error;
    }
    await rm(directory, { recursive: true });
  }
  async undoRestore(id: string, active = () => true) {
    return this.locked(async () => {
      const record = (await this.trashRecords()).find(record => record.id === id);
      if (!record || record.kind !== "restore") throw new FileWorkspaceError("missing");
      requireActive(active); await this.undoRecord(record, active); return { restored: record.entries.length };
    });
  }
  async purgeExpired(active = () => true, now = Date.now()) {
    return this.locked(async () => {
      let removed = 0;
      for (const record of await this.trashRecords()) if (record.expiresAt <= now && (record.kind === "deleted" || record.state === "ready")) {
        requireActive(active); await rm(join(this.directory, "trash", record.id), { recursive: true }); removed++;
      }
      return { removed };
    });
  }
}
