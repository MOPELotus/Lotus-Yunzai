import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { lockFile } from "./file-lock.ts";
import { syncDirectory, writeJournal } from "./filesystem-transaction.ts";
import { hasPublicMode, samePath } from "./private-path.ts";
import { checkedWorkspaceContent, checkedWorkspacePath, workspacePathKey } from "./panel-file-workspace.ts";

export interface PanelBackupFile { path: string; bytes: Uint8Array }
export interface PanelBackupWorkspaceAccess {
  snapshot(paths?: string[]): Promise<PanelBackupFile[]>;
  restore(entries: PanelBackupFile[], active?: () => boolean): Promise<{ restored: number; recoveryId?: string }>;
}
export interface PanelBackupLimits {
  files: number; fileBytes: number; totalBytes: number; packageBytes: number; packages: number; storedBytes: number;
}
export const panelBackupLimits: Readonly<PanelBackupLimits> = Object.freeze({
  files: 512, fileBytes: 32 * 1024 ** 2, totalBytes: 64 * 1024 ** 2,
  packageBytes: 90 * 1024 ** 2, packages: 16, storedBytes: 256 * 1024 ** 2,
});
export interface PanelBackupSummary { id: string; createdAt: number; fileCount: number; bytes: number; packageBytes: number }
export interface PanelBackupEntry { path: string; size: number; sha256: string }
interface StoredEntry extends PanelBackupEntry { base64: string }
interface Manifest { format: "lotus-panel-workspace"; version: 1; createdAt: number; entries: StoredEntry[] }
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const suffix = ".lotus-backup.json";
const hashPattern = /^[a-f0-9]{64}$/u;


export class PanelBackupError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); this.name = "PanelBackupError"; }
}
function fail(code: string, status = 400): never { throw new PanelBackupError(code, status); }
function live(active?: () => boolean) { if (active && !active()) fail("backup-cancelled", 409); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function validPath(value: unknown): value is string {
  try { return checkedWorkspacePath(value) === value; } catch { return false; }
}
function assertId(value: string) { if (!idPattern.test(value)) fail("backup-invalid-id"); }
function digest(bytes: Uint8Array) { return createHash("sha256").update(bytes).digest("hex"); }
function missing(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function safeInfo(info: Stats, directory: boolean, links = 1) {
  const uid = process.getuid?.();
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) ||
      (uid !== undefined && info.uid !== uid) || hasPublicMode(info) || (!directory && info.nlink !== links)) fail("backup-permission", 403);
}

/** Packages contain only files explicitly placed in the isolated panel workspace. */
export class PanelBackupWorkspace {
  readonly directory: string;
  readonly limits: Readonly<PanelBackupLimits>;
  private readonly workspace: PanelBackupWorkspaceAccess;
  private readonly now: () => number;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(options: { directory: string; workspace: PanelBackupWorkspaceAccess; limits?: Partial<PanelBackupLimits>; now?: () => number }) {
    this.directory = resolve(options.directory);
    this.workspace = options.workspace;
    this.now = options.now ?? Date.now;
    const limits = { ...panelBackupLimits, ...options.limits };
    for (const key of Object.keys(panelBackupLimits) as (keyof PanelBackupLimits)[]) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > panelBackupLimits[key]) fail("backup-limit");
    }
    this.limits = Object.freeze(limits);
  }

  private async verifyDirectory() {
    const info = await lstat(this.directory).catch(error => { if (missing(error)) fail("backup-unavailable", 503); throw error; });
    safeInfo(info, true);
    if (!samePath(await realpath(this.directory), this.directory)) fail("backup-permission", 403);
  }

  private async locked<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.serial.catch(() => undefined).then(async () => {
      await this.verifyDirectory();
      const lockPath = join(this.directory, "backup.lock.sqlite3");
      try {
        const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        await handle.close();
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      safeInfo(await lstat(lockPath), false);
      const lock = await lockFile(lockPath, "panel-backups", 2_000, "backup-busy");
      try { await this.verifyDirectory(); await this.recoverWrites(); return await operation(); }
      finally { lock.close(); }
    });
    this.serial = pending;
    return pending;
  }

  private async recoverWrites() {
    for (const name of await readdir(this.directory)) {
      const marker = suffix + ".", offset = name.indexOf(marker);
      if (offset < 0 || !idPattern.test(name.slice(0, offset)) || !idPattern.test(name.slice(offset + marker.length))) continue;
      const temporary = join(this.directory, name), info = await lstat(temporary);
      if (info.nlink === 2) {
        const published = await lstat(join(this.directory, name.slice(0, offset) + suffix)).catch(error => {
          if (missing(error)) fail("backup-permission", 403); throw error;
        });
        safeInfo(info, false, 2); safeInfo(published, false, 2);
        if (published.dev !== info.dev || published.ino !== info.ino) fail("backup-permission", 403);
      } else safeInfo(info, false);
      // writeJournal can stop before publishing, or between publishing its link and removing the stage.
      await this.verifyDirectory();
      await rm(temporary);
      await syncDirectory(this.directory);
    }
  }

  private async readPackage(id: string): Promise<{ manifest: Manifest; bytes: Uint8Array }> {
    assertId(id);
    await this.verifyDirectory();
    const path = join(this.directory, id + suffix);
    const checked = await lstat(path).catch(error => { if (missing(error)) fail("backup-not-found", 404); fail("backup-permission", 403); });
    safeInfo(checked, false);
    if (!samePath(await realpath(path), resolve(path)) || checked.dev !== (await lstat(this.directory)).dev) fail("backup-permission", 403);
    if (checked.size > this.limits.packageBytes) fail("backup-limit", 413);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch(error => { if (missing(error)) fail("backup-not-found", 404); fail("backup-permission", 403); });
    try {
      const info = await handle.stat();
      safeInfo(info, false);
      if (info.dev !== checked.dev || info.ino !== checked.ino || info.size !== checked.size || info.ctimeMs !== checked.ctimeMs) fail("backup-invalid-package");
      if (info.size > this.limits.packageBytes) fail("backup-limit", 413);
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const chunk = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
        if (chunk.bytesRead === 0) fail("backup-invalid-package");
        offset += chunk.bytesRead;
      }
      const extra = await handle.read(Buffer.alloc(1), 0, 1, info.size);
      const current = await handle.stat(), physical = await lstat(path);
      safeInfo(physical, false);
      if (extra.bytesRead !== 0 || current.size !== info.size || current.dev !== info.dev || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs ||
          physical.dev !== info.dev || physical.ino !== info.ino || !samePath(await realpath(path), resolve(path))) fail("backup-invalid-package");
      await this.verifyDirectory();
      return { manifest: this.parse(bytes), bytes };
    } finally { await handle.close(); }
  }

  private parse(bytes: Uint8Array): Manifest {
    if (bytes.byteLength === 0 || bytes.byteLength > this.limits.packageBytes) fail("backup-limit", 413);
    let value: unknown;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { fail("backup-invalid-package"); }
    if (!record(value) || value.format !== "lotus-panel-workspace" || value.version !== 1 ||
        !Number.isSafeInteger(value.createdAt) || (value.createdAt as number) < 0 || !Array.isArray(value.entries) ||
        value.entries.length === 0 || value.entries.length > this.limits.files) fail("backup-invalid-package");
    const paths = new Set<string>();
    let total = 0;
    const entries: StoredEntry[] = [];
    for (const entry of value.entries) {
      if (!record(entry) || !validPath(entry.path) || paths.has(workspacePathKey(entry.path)) ||
          !Number.isSafeInteger(entry.size) || (entry.size as number) < 0 || (entry.size as number) > this.limits.fileBytes ||
          typeof entry.sha256 !== "string" || !hashPattern.test(entry.sha256) || typeof entry.base64 !== "string") fail("backup-invalid-package");
      const size = entry.size as number;
      if (entry.base64.length !== Math.ceil(size / 3) * 4 || /[^A-Za-z0-9+/=]/u.test(entry.base64)) fail("backup-invalid-package");
      total += size;
      if (total > this.limits.totalBytes) fail("backup-limit", 413);
      const decoded = Buffer.from(entry.base64, "base64");
      if (decoded.length !== size || decoded.toString("base64") !== entry.base64 || digest(decoded) !== entry.sha256) fail("backup-invalid-package");
      try { checkedWorkspaceContent(entry.path, decoded); } catch { fail("backup-invalid-package"); }
      paths.add(workspacePathKey(entry.path));
      entries.push({ path: entry.path, size, sha256: entry.sha256, base64: entry.base64 });
    }
    // A file cannot also be the ancestor of another entry.
    for (const path of paths) {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index++) if (paths.has(parts.slice(0, index).join("/"))) fail("backup-invalid-package");
    }
    return { format: "lotus-panel-workspace", version: 1, createdAt: value.createdAt as number, entries };
  }

  private summary(id: string, manifest: Manifest, packageBytes: number): PanelBackupSummary {
    return { id, createdAt: manifest.createdAt, fileCount: manifest.entries.length,
      bytes: manifest.entries.reduce((sum, entry) => sum + entry.size, 0), packageBytes };
  }

  private async inventory() {
    await this.verifyDirectory();
    const backups: PanelBackupSummary[] = [];
    let storedBytes = 0;
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith(suffix) || !idPattern.test(name.slice(0, -suffix.length))) continue;
      const id = name.slice(0, -suffix.length);
      const { manifest, bytes } = await this.readPackage(id);
      storedBytes += bytes.byteLength;
      if (backups.length >= this.limits.packages || storedBytes > this.limits.storedBytes) fail("backup-limit", 413);
      backups.push(this.summary(id, manifest, bytes.byteLength));
    }
    backups.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { backups, storedBytes };
  }

  async list() {
    return this.locked(async () => ({ ...(await this.inventory()), limits: this.limits }));
  }

  private async save(manifest: Manifest, active?: () => boolean): Promise<PanelBackupSummary> {
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    if (bytes.byteLength > this.limits.packageBytes) fail("backup-limit", 413);
    const inventory = await this.inventory();
    if (inventory.backups.length >= this.limits.packages || inventory.storedBytes + bytes.byteLength > this.limits.storedBytes) fail("backup-limit", 413);
    live(active);
    await this.verifyDirectory();
    const id = crypto.randomUUID();
    await writeJournal(join(this.directory, id + suffix), manifest, true);
    return this.summary(id, manifest, bytes.byteLength);
  }

  async create(paths?: string[], active?: () => boolean) {
    if (paths !== undefined && (!Array.isArray(paths) || paths.length === 0 || paths.length > this.limits.files ||
        paths.some(path => !validPath(path)) || new Set(paths.map(path => workspacePathKey(path))).size !== paths.length)) fail("backup-invalid-selection");
    return this.locked(async () => {
      live(active);
      const files = await this.workspace.snapshot(paths);
      if (files.length === 0 || files.length > this.limits.files) fail("backup-limit", 413);
      const manifest: Manifest = { format: "lotus-panel-workspace", version: 1, createdAt: this.now(), entries: [] };
      let total = 0;
      const selected = paths && new Set(paths.map(path => workspacePathKey(path)));
      for (const file of files) {
        if (!validPath(file.path) || !(file.bytes instanceof Uint8Array) || selected && !selected.has(workspacePathKey(file.path))) fail("backup-invalid-package");
        total += file.bytes.byteLength;
        if (file.bytes.byteLength > this.limits.fileBytes || total > this.limits.totalBytes) fail("backup-limit", 413);
        manifest.entries.push({ path: file.path, size: file.bytes.byteLength, sha256: digest(file.bytes), base64: Buffer.from(file.bytes).toString("base64") });
      }
      if (selected && manifest.entries.length !== selected.size) fail("backup-invalid-selection");
      manifest.entries.sort((a, b) => a.path.localeCompare(b.path));
      const canonical = this.parse(new TextEncoder().encode(JSON.stringify(manifest)));
      return this.save(canonical, active);
    });
  }

  async importPackage(bytes: Uint8Array, active?: () => boolean) {
    const manifest = this.parse(bytes);
    return this.locked(async () => { live(active); return this.save(manifest, active); });
  }

  async preview(id: string) {
    return this.locked(async () => {
      const { manifest, bytes } = await this.readPackage(id);
      return { ...this.summary(id, manifest, bytes.byteLength),
        entries: manifest.entries.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
    });
  }

  async download(id: string): Promise<Uint8Array> {
    return this.locked(async () => (await this.readPackage(id)).bytes);
  }

  async restore(id: string, paths: string[], active?: () => boolean) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > this.limits.files ||
        paths.some(path => !validPath(path)) || new Set(paths.map(path => workspacePathKey(path))).size !== paths.length) fail("backup-invalid-selection");
    return this.locked(async () => {
      live(active);
      const { manifest } = await this.readPackage(id);
      const selected = new Set(paths.map(path => workspacePathKey(path)));
      const entries = manifest.entries.filter(entry => selected.has(workspacePathKey(entry.path)));
      if (entries.length !== selected.size) fail("backup-invalid-selection");
      live(active);
      return this.workspace.restore(entries.map(entry => ({ path: entry.path, bytes: Buffer.from(entry.base64, "base64") })), active);
    });
  }
}
