import { constants, closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { MAX_PROFILE_ID, type createProfileStore } from "@lotus-yunzai/account";
import { lockFile } from "./file-lock.ts";
import { samePath } from "./private-path.ts";
import { syncDirectory } from "./filesystem-transaction.ts";

export type CheckinAudienceScope = { readonly mode: "profiles" | "friends"; readonly groups?: never } |
  { readonly mode: "groups" | "either"; readonly groups: readonly number[] };
export interface CheckinAudienceContacts {
  /** Omit unavailable snapshots; an empty set means a verified empty roster. */
  readonly friends?: ReadonlySet<string>;
  readonly groups: ReadonlyMap<number, ReadonlySet<string>>;
  /** Only true when every current bot group has a complete membership snapshot. */
  readonly allGroupsComplete: boolean;
}
export interface CheckinAudienceAccess {
  readonly actor: string;
  /** The adapter, bot, user and private conversation must all be represented. */
  readonly session: string;
  readonly administrator: () => boolean;
  readonly signal: AbortSignal;
  readonly authorized: () => boolean;
}
export class CheckinAudienceError extends Error {
  constructor(readonly code: "denied" | "unavailable" | "expired" | "changed" | "invalid" | "limit") { super(code); }
}
interface ProfileRef { readonly qq: string; readonly profileId: number }
interface AuditRow extends ProfileRef { readonly status: "linked" | "departed" | "unknown" | "unreadable"; readonly revision?: string }
interface AuditPlan {
  readonly token: string; readonly actor: string; readonly session: string; readonly qq: string;
  readonly createdAt: number; readonly rows: readonly AuditRow[];
}
interface CleanupManifest {
  readonly version: 1; readonly token: string; readonly actor: string; readonly session: string;
  readonly createdAt: number; readonly rows: readonly { readonly qq: string; readonly profileId: number; readonly revision: string }[];
}
interface Options {
  readonly directory: string;
  readonly profiles: Pick<ReturnType<typeof createProfileStore>, "listIds" | "checkinSettings" | "credentialRefreshScope">;
  readonly readContacts: (request: { readonly groups: "all" | readonly number[]; readonly friends: boolean; readonly signal: AbortSignal }) => Promise<CheckinAudienceContacts>;
  readonly now?: () => number;
  /** User-visible OS lock subject supplied by the host text catalog. */
  readonly lockSubject: string;
}
const maxRows = 50;
const maxContacts = 200_000;
const pendingTtl = 5 * 60_000;
const restoreTtl = 24 * 60 * 60_000;
const idPattern = /^[1-9]\d{0,18}$/u;
const tokenPattern = /^[a-f0-9]{32}$/u;
const maxBytes = 2 * 1024 * 1024;
function fail(code: CheckinAudienceError["code"]): never { throw new CheckinAudienceError(code); }
function validId(value: number) { return Number.isSafeInteger(value) && value > 0; }
function filename(qq: string, id: number) {
  if (!idPattern.test(qq) || !Number.isInteger(id) || id < 1 || id > MAX_PROFILE_ID) fail("invalid");
  return `${qq}${id === 1 ? "" : `-${id}`}.yaml`;
}
function digest(value: Buffer) { return createHash("sha256").update(value).digest("hex"); }
function missing(error: unknown) { return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"; }
function scopeOf(value: unknown): CheckinAudienceScope {
  if (!value || typeof value !== "object" || !("mode" in value)) fail("invalid");
  if (value.mode === "profiles" || value.mode === "friends") return { mode: value.mode };
  if (value.mode !== "groups" && value.mode !== "either" || !("groups" in value) || !Array.isArray(value.groups) ||
      value.groups.length < 1 || value.groups.length > 20 || value.groups.some(id => typeof id !== "number" || !validId(id))) fail("invalid");
  return { mode: value.mode, groups: [...new Set(value.groups as number[])].sort((a, b) => a - b) };
}
async function privateDirectory(path: string) {
  const created = await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || !samePath(await realpath(path), resolve(path))) fail("invalid");
  await chmod(path, 0o700);
  await syncDirectory(path);
  if (created) {
    for (let current = resolve(path); ; current = dirname(current)) {
      await syncDirectory(dirname(current));
      if (samePath(current, resolve(created)) || dirname(current) === current) break;
    }
  }
}
async function snapshot(path: string, optional = false): Promise<Buffer | undefined> {
  const namedBefore = await lstat(path).catch(error => {
    if (optional && missing(error)) return undefined;
    throw error;
  });
  if (!namedBefore) return;
  if (!namedBefore.isFile() || namedBefore.isSymbolicLink() || namedBefore.nlink !== 1) fail("invalid");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (optional && missing(error)) return undefined;
    throw error;
  });
  if (!file) return;
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > maxBytes || before.nlink !== 1 || before.ino !== namedBefore.ino || before.dev !== namedBefore.dev) fail("invalid");
    const bytes = await file.readFile();
    const after = await file.stat(), named = await lstat(path);
    if (bytes.length !== before.size || before.ino !== named.ino || before.dev !== named.dev ||
        !named.isFile() || named.nlink !== 1 || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail("changed");
    return bytes;
  } finally { await file.close(); }
}
function snapshotSync(path: string, companion?: string): Buffer {
  const named = lstatSync(path);
  const linked = companion === undefined ? undefined : lstatSync(companion);
  const allowedLinks = linked ? 2 : 1;
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== allowedLinks ||
      linked && (!linked.isFile() || linked.isSymbolicLink() || linked.nlink !== 2 || linked.dev !== named.dev || linked.ino !== named.ino)) fail("invalid");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(descriptor);
    if (before.dev !== named.dev || before.ino !== named.ino || !before.isFile() || before.size > maxBytes || before.nlink !== allowedLinks) fail("changed");
    const bytes = readFileSync(descriptor), after = fstatSync(descriptor), visible = lstatSync(path);
    if (bytes.length !== before.size || !visible.isFile() || visible.nlink !== allowedLinks || visible.dev !== before.dev || visible.ino !== before.ino ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail("changed");
    return bytes;
  } finally { closeSync(descriptor); }
}
async function durableWrite(path: string, bytes: Buffer | string) {
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(dirname(path));
}
async function jsonWrite(path: string, value: unknown, verifyCommit?: () => void) {
  const staged = join(dirname(path), `.audience-${randomBytes(16).toString("hex")}`);
  try {
    await durableWrite(staged, JSON.stringify(value) + "\n");
    verifyCommit?.();
    renameSync(staged, path);
    await syncDirectory(dirname(path));
  } finally { await rm(staged, { force: true }); }
}
function verify(access: CheckinAudienceAccess, qq?: string) {
  access.signal.throwIfAborted();
  if (!idPattern.test(access.actor) || !access.session || !access.authorized() || qq && qq !== access.actor && !access.administrator()) fail("denied");
}
function contactsOf(value: CheckinAudienceContacts) {
  const sets = [...value.groups.values(), ...(value.friends ? [value.friends] : [])];
  if (value.groups.size > 5000 || sets.reduce((n, set) => n + set.size, 0) > maxContacts ||
      [...value.groups.keys()].some(id => !validId(id)) || sets.some(set => [...set].some(id => !idPattern.test(id)))) fail("unavailable");
  return value;
}
function relationship(contacts: CheckinAudienceContacts, qq: string): "linked" | "departed" | "unknown" {
  if (contacts.friends?.has(qq) || [...contacts.groups.values()].some(members => members.has(qq))) return "linked";
  return contacts.friends !== undefined && contacts.allGroupsComplete === true ? "departed" : "unknown";
}

export function createCheckinAudienceService(options: Options) {
  const root = resolve(options.directory), scopePath = join(root, "scope.json"), archive = join(root, "quarantine");
  const now = options.now ?? Date.now;
  const plans = new Map<string, AuditPlan>();
  let scopeLifetime = new AbortController();
  async function scopedLock<T>(run: () => Promise<T>) {
    await privateDirectory(root);
    const lock = await lockFile(join(root, ".audience.sqlite"), options.lockSubject);
    try { return await run(); } finally { lock.close(); }
  }
  async function readScope(): Promise<CheckinAudienceScope> {
    const bytes = await snapshot(scopePath, true);
    return bytes ? scopeOf(JSON.parse(bytes.toString("utf8"))) : { mode: "profiles" };
  }
  async function profilePath(row: ProfileRef) {
    const directory = await options.profiles.credentialRefreshScope();
    if (!samePath(await realpath(directory), resolve(directory))) fail("invalid");
    return join(directory, filename(row.qq, row.profileId));
  }
  async function withProfile<T>(row: ProfileRef, run: (path: string) => Promise<T>) {
    const path = await profilePath(row);
    const lock = await lockFile(join(dirname(path), `.${basename(path)}.lotus-profile.sqlite`), options.lockSubject);
    try { return await run(path); } finally { lock.close(); }
  }
  return {
    scope: readScope,
    get scopeSignal(): AbortSignal { return scopeLifetime.signal; },
    async setScope(scope: CheckinAudienceScope, access: CheckinAudienceAccess) {
      const verifyOwner = () => { verify(access); if (!access.administrator()) fail("denied"); };
      verifyOwner();
      const parsed = scopeOf(scope);
      return scopedLock(async () => {
        verifyOwner();
        const previous = await readScope();
        verifyOwner();
        if (JSON.stringify(previous) !== JSON.stringify(parsed)) {
          await jsonWrite(scopePath, parsed, verifyOwner);
          const retired = scopeLifetime;
          scopeLifetime = new AbortController();
          retired.abort();
        }
        return parsed;
      });
    },
    /** Apply to registered profiles at both plan creation and execution time. */
    async select<T extends { readonly qq: string }>(rows: readonly T[], signal: AbortSignal): Promise<readonly T[]> {
      signal = AbortSignal.any([signal, scopeLifetime.signal]);
      signal.throwIfAborted();
      const scope = await readScope();
      signal.throwIfAborted();
      if (scope.mode === "profiles") return rows;
      const contacts = contactsOf(await options.readContacts({
        groups: scope.mode === "friends" ? [] : scope.groups!, friends: scope.mode !== "groups", signal,
      }));
      signal.throwIfAborted();
      if (scope.mode !== "groups" && contacts.friends === undefined ||
          scope.mode !== "friends" && scope.groups!.some(id => !contacts.groups.has(id))) fail("unavailable");
      return rows.filter(row => scope.mode !== "groups" && contacts.friends!.has(row.qq) ||
        scope.mode !== "friends" && scope.groups!.some(id => contacts.groups.get(id)!.has(row.qq)));
    },
    async audit(qq: string, profileId: number | undefined, access: CheckinAudienceAccess) {
      verify(access, qq);
      if (!idPattern.test(qq) || profileId !== undefined && (!Number.isInteger(profileId) || profileId < 1 || profileId > MAX_PROFILE_ID)) fail("invalid");
      const ids = profileId === undefined ? await options.profiles.listIds(qq) : [profileId];
      if (ids.length > maxRows) fail("limit");
      verify(access, qq);
      const contacts = contactsOf(await options.readContacts({ groups: "all", friends: true, signal: access.signal }));
      verify(access, qq);
      const relation = relationship(contacts, qq);
      const rows: AuditRow[] = [];
      for (const id of [...new Set(ids)]) {
        verify(access, qq);
        try {
          const current = await options.profiles.checkinSettings(qq, id);
          rows.push({ qq, profileId: id, revision: current.revision, status: relation });
        } catch { rows.push({ qq, profileId: id, status: "unreadable" }); }
      }
      verify(access, qq);
      for (const [key, plan] of plans) if (now() - plan.createdAt > pendingTtl) plans.delete(key);
      if (plans.size >= 1000) fail("limit");
      const token = rows.some(row => row.status === "departed") ? randomBytes(16).toString("hex") : undefined;
      if (token) plans.set(token, { token, actor: access.actor, session: access.session, qq, createdAt: now(), rows });
      return { qq, rows, token };
    },
    async confirm(token: string, access: CheckinAudienceAccess) {
      verify(access);
      const plan = plans.get(token);
      if (!plan || plan.actor !== access.actor || plan.session !== access.session || now() - plan.createdAt > pendingTtl) fail("expired");
      verify(access, plan.qq);
      return scopedLock(async () => {
        verify(access, plan.qq);
        if (plans.get(token) !== plan || now() - plan.createdAt > pendingTtl) fail("expired");
        const contacts = contactsOf(await options.readContacts({ groups: "all", friends: true, signal: access.signal }));
        verify(access, plan.qq);
        if (now() - plan.createdAt > pendingTtl) fail("expired");
        if (relationship(contacts, plan.qq) !== "departed") { plans.delete(token); fail("changed"); }
        plans.delete(token);
        await privateDirectory(archive);
        const directory = join(archive, token);
        await mkdir(directory, { mode: 0o700 });
        await syncDirectory(archive);
        const selected = plan.rows.filter((row): row is AuditRow & { revision: string } => row.status === "departed" && !!row.revision);
        const manifest: CleanupManifest = { version: 1, token, actor: plan.actor, session: plan.session, createdAt: now(),
          rows: selected.map(({ qq, profileId, revision }) => ({ qq, profileId, revision })) };
        await jsonWrite(join(directory, "manifest.json"), manifest);
        let count = 0, skipped = 0;
        for (const row of manifest.rows) {
          let changed = false;
          try {
            verify(access, row.qq);
            await withProfile(row, async path => {
              verify(access, row.qq);
              const bytes = await snapshot(path);
              if (!bytes || digest(bytes) !== row.revision) fail("changed");
              const target = join(directory, filename(row.qq, row.profileId));
              // A separate private snapshot allows undo after a crash during removal.
              await durableWrite(target, bytes);
              if (digest(snapshotSync(path)) !== row.revision) fail("changed");
              verify(access, row.qq);
              unlinkSync(path);
              changed = true;
              count++;
              await syncDirectory(dirname(path));
            });
          } catch { if (!changed) skipped++; }
        }
        verify(access, plan.qq);
        return { token, count, skipped };
      });
    },
    async restore(token: string, access: CheckinAudienceAccess) {
      verify(access);
      if (!tokenPattern.test(token)) fail("invalid");
      return scopedLock(async () => {
        verify(access);
        const directory = join(archive, token);
        if (!samePath(await realpath(directory).catch(() => ""), directory)) fail("expired");
        const raw: unknown = JSON.parse((await snapshot(join(directory, "manifest.json")))!.toString("utf8"));
        if (!raw || typeof raw !== "object") fail("invalid");
        const manifest = raw as CleanupManifest;
        if (manifest.version !== 1 || manifest.token !== token || manifest.actor !== access.actor || manifest.session !== access.session ||
            typeof manifest.createdAt !== "number" || !Number.isFinite(manifest.createdAt) || now() < manifest.createdAt || now() - manifest.createdAt > restoreTtl ||
            !Array.isArray(manifest.rows) || manifest.rows.length > maxRows) fail("expired");
        let count = 0, skipped = 0;
        for (const row of manifest.rows) {
          let changed = false;
          try {
            verify(access, row.qq);
            await withProfile(row, async path => {
              const source = join(directory, filename(row.qq, row.profileId));
              const bytes = await snapshot(source);
              if (!bytes || digest(bytes) !== row.revision) fail("changed");
              const staged = join(dirname(path), `.audience-restore-${token}-${filename(row.qq, row.profileId)}`);
              try {
                const interrupted = await lstat(staged).catch(error => { if (missing(error)) return undefined; throw error; });
                if (interrupted?.nlink === 2) {
                  // Recover only our recorded publication's two names after an interrupted link/unlink.
                  if (digest(snapshotSync(staged, path)) !== row.revision) fail("changed");
                  verify(access, row.qq);
                  unlinkSync(staged);
                } else {
                  if (!interrupted) await durableWrite(staged, bytes);
                  if (digest(snapshotSync(staged)) !== row.revision) fail("changed");
                  verify(access, row.qq);
                  // Publication is create-only. The durable archive remains available after undo.
                  linkSync(staged, path);
                  unlinkSync(staged);
                }
                changed = true;
                count++;
                await syncDirectory(dirname(path));
              } finally { await rm(staged, { force: true }); }
            });
          } catch { if (!changed) skipped++; }
        }
        verify(access);
        return { count, skipped };
      });
    },
  };
}
