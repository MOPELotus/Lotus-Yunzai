import { samePath } from "./private-path.ts";
import { lstat, readdir, readFile, readlink, realpath, rm, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { lockFile } from './file-lock.ts';
import { exists } from './filesystem-transaction.ts';
import { isUpdateDotenvPath, persistentDirectories } from './update-activation.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const contains = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

async function processDirectories(): Promise<string[] | undefined> {
  if (process.platform !== 'linux') return [process.cwd(), process.execPath, ...process.argv.filter(isAbsolute)];
  const directories: string[] = [];
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/u.test(pid)) continue;
    try {
      if ((await lstat(`/proc/${pid}`)).uid !== process.getuid?.()) continue;
      directories.push(await readlink(`/proc/${pid}/cwd`));
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      if (code !== 'EACCES' && code !== 'EPERM') return;
      try {
        const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
        const absolute = args.filter(isAbsolute);
        // A non-dumpable unrelated process need not disable cleanup for every checkout.
        // Relative bot entrypoints cannot establish which checkout is in use.
        if (!absolute.length && ['(sd-pam)', 'sshd', 'sshd-session'].includes((await readFile(`/proc/${pid}/comm`, 'utf8')).trim())) continue;
        if (!absolute.length || args.some(arg => /^(?:app|run-managed|managed-entry)\.ts$/u.test(arg))) return;
        directories.push(...absolute);
      } catch { return; }
    }
  }
  return directories;
}

/** Only obsolete host archives are eligible; incomplete transactions and retained state are never deleted. */
export async function pruneUpdateBackups(active: string, minimumFreeBytes = 0): Promise<string[]> {
  const root = await realpath(active);
  const parent = dirname(root), prefix = `.${basename(root)}.lotus-previous-`;
  const journal = join(parent, `.${basename(root)}.lotus-update.json`);
  const lock = await lockFile(`${journal}.sqlite`, basename(root), 0);
  try {
    if (await exists(journal)) return [];
    const inUse = await processDirectories();
    // Unknown process ownership is not permission to remove a running checkout.
    if (!inUse) return [];
    const device = (await lstat(root)).dev;
    const candidates: { path: string; changed: number }[] = [];
    for (const name of await readdir(parent)) {
      if (!name.startsWith(prefix) || !uuid.test(name.slice(prefix.length))) continue;
      const path = join(parent, name), info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== device) continue;
      if (!await exists(join(path, '.git')) || !await exists(join(path, 'app.ts'))) continue;
      candidates.push({ path, changed: info.ctimeMs });
    }
    candidates.sort((a, b) => b.changed - a.changed || a.path.localeCompare(b.path));
    const removed: string[] = [];
    for (const { path } of [...candidates.slice(1), ...candidates.slice(0, 1)]) {
      if (path === candidates[0]?.path) {
        if (minimumFreeBytes <= 0) continue;
        const space = await statfs(root).catch(() => undefined);
        if (!space || space.bavail * space.bsize >= minimumFreeBytes) continue;
      }
      if (inUse.some(cwd => contains(path, cwd))) continue;
      const entries = await readdir(path);
      if (entries.some(name => persistentDirectories.includes(name as typeof persistentDirectories[number]) || isUpdateDotenvPath(name))) continue;
      // Recheck directly before deleting; rm removes symlinks without following their targets.
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path) || relative(parent, path).includes(sep)) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    }
    return removed;
  } finally { lock.close(); }
}
