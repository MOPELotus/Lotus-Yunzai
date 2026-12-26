import { constants, closeSync, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { hasPublicMode, samePath } from "../private-path.ts";

const maximum = 2_147_483_647;
const validAccount = (account: number) => Number.isSafeInteger(account) && account > 0;
function fail(code: string): never { throw new Error(`icqq-message-id:${code}`); }
function optionalStat(path: string) {
  try { return lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
function directory(path: string) {
  const absolute = resolve(path);
  if (!isAbsolute(path) || !samePath(path, absolute)) fail("unsafe-path");
  let current = parse(absolute).root;
  for (const component of relative(current, absolute).split(sep).filter(Boolean)) {
    current = join(current, component);
    let info = optionalStat(current);
    if (!info) { mkdirSync(current, {mode: 0o700}); info = lstatSync(current); }
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(realpathSync(current), current)) fail("unsafe-path");
  }
  const info = lstatSync(absolute);
  if (hasPublicMode(info) || (typeof process.getuid === "function" && info.uid !== process.getuid())) fail("unsafe-directory");
  return absolute;
}
function privateFile(path: string) {
  const info = optionalStat(path);
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || hasPublicMode(info) ||
      (typeof process.getuid === "function" && info.uid !== process.getuid()))) fail("unsafe-file");
  return info;
}

/** Reserve blocks durably before issuing IDs, including across native SDK reconnects and host restarts. */
export function createIcqqMessageIdAllocator(path: string, account: number, blockSize = 4096): () => number {
  if (!validAccount(account) || !Number.isInteger(blockSize) || blockSize < 1 || blockSize > 4096) fail("configuration");
  // Validate before creating any file; private leaf prevents other users replacing state or locks.
  const root = directory(path);
  const statePath = join(root, `${account}.json`), lockPath = join(root, `${account}.lock`);
  let next = 0, limit = 0;
  function reserve() {
    directory(root);
    let lock: number;
    try { lock = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("locked"); throw error; }
    const owned = fstatSync(lock);
    const temp = join(root, `.${account}-${randomUUID()}.tmp`);
    let tempCreated = false;
    try {
      let start = 1;
      const info = privateFile(statePath);
      if (info) {
        if (info.size > 512) fail("state");
        const fd = openSync(statePath, constants.O_RDONLY | constants.O_NOFOLLOW);
        let raw: string;
        try {
          const actual = fstatSync(fd);
          if (actual.ino !== info.ino || actual.dev !== info.dev || actual.size > 512) fail("unsafe-file");
          raw = readFileSync(fd, "utf8");
        } finally { closeSync(fd); }
        let value: unknown;
        try { value = JSON.parse(raw); } catch { fail("state"); }
        if (!value || typeof value !== "object" || Array.isArray(value)) fail("state");
        const state = value as Record<string, unknown>;
        if (Object.keys(state).sort().join(",") !== "account,next,version" || state.version !== 1 ||
            state.account !== String(account) || typeof state.next !== "number" || !Number.isInteger(state.next) ||
            state.next < 1 || state.next > maximum + 1) fail("state");
        start = state.next;
      }
      if (start > maximum) fail("exhausted");
      const end = Math.min(start + blockSize, maximum + 1);
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      tempCreated = true;
      try { writeFileSync(fd, JSON.stringify({version: 1, account: String(account), next: end}) + "\n"); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, statePath); tempCreated = false;
      if (process.platform !== "win32") {
        const dirfd = openSync(dirname(statePath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
      }
      next = start; limit = end;
    } finally {
      closeSync(lock);
      if (tempCreated && existsSync(temp)) unlinkSync(temp);
      const current = optionalStat(lockPath);
      if (current?.ino === owned.ino && current.dev === owned.dev) unlinkSync(lockPath);
    }
  }
  return () => { if (next === limit) reserve(); return next++; };
}

// Pure conversion callers have no persistence root. Never reuse their IDs between bridge instances in this process.
const processCounters = new Map<number, number>();
export function nextProcessIcqqMessageId(account: number): number {
  if (!validAccount(account)) fail("configuration");
  const value = processCounters.get(account) ?? 1;
  if (value > maximum) fail("exhausted");
  processCounters.set(account, value + 1);
  return value;
}
