import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneUpdateBackups } from '../lib/update-backup-cleanup.ts';

async function fixture(run: (root: string, archive: () => Promise<string>) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), 'lotus-backup-prune-'));
  const root = join(parent, 'bot'); await mkdir(root);
  async function archive() {
    const path = join(parent, `.bot.lotus-previous-${crypto.randomUUID()}`);
    await mkdir(join(path, '.git'), { recursive: true });
    await writeFile(join(path, 'app.ts'), '');
    await Bun.sleep(5);
    return path;
  }
  try { await run(root, archive); } finally { await rm(parent, { recursive: true, force: true }); }
}

test('successful maintenance keeps one latest archive and ignores foreign directories and symlinks', () => fixture(async (root, archive) => {
  const old = await archive(), latest = await archive();
  const foreign = join(root, '../.bot.lotus-previous-unrelated'); await mkdir(foreign);
  const target = join(root, '../private'); await mkdir(target); await writeFile(join(target, 'keep'), 'private');
  await symlink(target, join(root, `../.bot.lotus-previous-${crypto.randomUUID()}`));
  expect(await pruneUpdateBackups(root)).toEqual([old]);
  expect(await Bun.file(join(latest, 'app.ts')).exists()).toBe(true);
  expect(await Bun.file(join(target, 'keep')).text()).toBe('private');
  expect(await pruneUpdateBackups(root)).toEqual([]);
}));

test('unfinished activation prevents any pruning; archives retaining state are preserved', () => fixture(async (root, archive) => {
  const old = await archive(); await mkdir(join(old, 'data')); await writeFile(join(old, 'data', 'keep'), 'state');
  const olderCode = await archive(); await archive();
  const journal = join(root, '../.bot.lotus-update.json'); await writeFile(journal, '{}');
  expect(await pruneUpdateBackups(root)).toEqual([]);
  await rm(journal);
  expect(await pruneUpdateBackups(root)).toEqual([olderCode]);
  expect(await Bun.file(join(old, 'data', 'keep')).text()).toBe('state');
}));

test('a live process working in an older checkout protects it until exit', () => fixture(async (root, archive) => {
  const old = await archive(); await archive();
  const worker = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.stdin.text()'], { cwd: old, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  try {
    await worker.stdout.getReader().read();
    expect(await pruneUpdateBackups(root)).toEqual([]);
  } finally { worker.stdin.end(); await worker.exited; }
  expect(await pruneUpdateBackups(root)).toEqual([old]);
}));

test('low-space update preflight can reclaim the last code archive but preserves retained state and active transactions', () => fixture(async (root, archive) => {
  const retained = await archive(); await mkdir(join(retained, 'data'));
  const latest = await archive();
  const journal = join(root, '../.bot.lotus-update.json'); await writeFile(journal, '{}');
  expect(await pruneUpdateBackups(root, Number.MAX_SAFE_INTEGER)).toEqual([]);
  await rm(journal);
  expect(await pruneUpdateBackups(root, Number.MAX_SAFE_INTEGER)).toEqual([latest]);
  expect(await Bun.file(join(retained, 'app.ts')).exists()).toBe(true);
}));

test('sufficient free space preserves the latest rollback archive during update preflight', () => fixture(async (root, archive) => {
  const latest = await archive();
  expect(await pruneUpdateBackups(root, 1)).toEqual([]);
  expect(await Bun.file(join(latest, 'app.ts')).exists()).toBe(true);
}));

test('low-space cleanup never removes the latest archive while a process still uses it', () => fixture(async (root, archive) => {
  const latest = await archive();
  const worker = Bun.spawn([process.execPath, '-e', 'console.log("ready"); await Bun.stdin.text()'], { cwd: latest, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  try {
    await worker.stdout.getReader().read();
    expect(await pruneUpdateBackups(root, Number.MAX_SAFE_INTEGER)).toEqual([]);
  } finally { worker.stdin.end(); await worker.exited; }
  expect(await pruneUpdateBackups(root, Number.MAX_SAFE_INTEGER)).toEqual([latest]);
}));
