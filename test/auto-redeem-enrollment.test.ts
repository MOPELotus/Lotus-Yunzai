import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfileStore, type Game } from '../packages/account/index.ts';

async function fixture(run: (profiles: ReturnType<typeof createProfileStore>, file: string) => Promise<void>, loggedIn = true) {
  const root = await mkdtemp(join(tmpdir(), 'lotus-auto-redeem-enrollment-'));
  const file = join(root, '42.yaml');
  try {
    await writeFile(file, Bun.YAML.stringify({ version: 1, enabled: true, user: { qq: '42' },
      profile: { id: 1, notify: { enable: true, prefer: 'group', fallback_groups: ['123'] } },
      account: loggedIn ? { cookie: 'old', stoken: 'token' } : {},
      auto_redeem: { enable: false, games: ['zzz'], local_enrollment: false, extra: { preserved: true } },
      schedule: { mode: 'fixed', fixed_time: '08:01' }, mihoyobbs: { enable: true },
      games: { cn: { enable: true, genshin: { checkin: true } }, os: { enable: false } } }));
    await run(createProfileStore(root), file);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('atomic redemption enrollment writes exact targets and preserves unrelated profile fields', () => fixture(async (profiles, file) => {
  const before = Bun.YAML.parse(await readFile(file, 'utf8')) as any;
  const settings = await profiles.previewRedeemSettings('42', 1);
  await profiles.setAutomaticRedeemTargets('42', 1, settings.revision, ['sr', 'sr'], true);
  expect(Bun.YAML.parse(await readFile(file, 'utf8'))).toEqual({ ...before,
    auto_redeem: { ...before.auto_redeem, enable: true, games: ['sr'], planet: true, local_enrollment: true } });
  expect(await profiles.previewRedeemSettings('42', 1)).toMatchObject({ enabled: true, games: ['sr'], allowNewJournal: true });
  expect(await profiles.listPlanetRedeemProfiles()).toEqual([{ qq: '42', profileId: 1 }]);
  const current = await readFile(file, 'utf8');
  await expect(profiles.setAutomaticRedeemTargets('42', 1, settings.revision, ['gs'], false)).rejects.toBeDefined();
  expect(await readFile(file, 'utf8')).toBe(current);
}));

test('planet-only enrollment remains active without adding another game and obeys the master switch', () => fixture(async (profiles) => {
  const original = await profiles.previewRedeemSettings('42', 1);
  await profiles.setAutomaticRedeemTargets('42', 1, original.revision, [], true);
  expect(await profiles.previewRedeemSettings('42', 1)).toMatchObject({ enabled: true, games: [] });
  expect(await profiles.listPreviewRedeemProfiles()).toEqual([{ qq: '42', profileId: 1, games: [], allowNewJournal: true }]);
  expect(await profiles.listPlanetRedeemProfiles()).toEqual([{ qq: '42', profileId: 1 }]);
  let current = await profiles.previewRedeemSettings('42', 1);
  await profiles.setPreviewRedeemSettings('42', 1, current.revision, false);
  expect(await profiles.listPlanetRedeemProfiles()).toEqual([]);
  expect((await profiles.previewRedeemSettings('42', 1)).enabled).toBe(false);
  current = await profiles.previewRedeemSettings('42', 1);
  await profiles.setPreviewRedeemSettings('42', 1, current.revision, true, []);
  expect((await profiles.planetRedeemSettings('42', 1)).enabled).toBe(true);
  expect((await profiles.previewRedeemSettings('42', 1)).games).toEqual([]);
}));

test('empty, unsupported and malformed targets cannot modify a profile', () => fixture(async (profiles, file) => {
  const original = await readFile(file, 'utf8'), settings = await profiles.previewRedeemSettings('42', 1);
  for (const [games, planet] of [[[], false], [['bh3'], false], [['planet'], true], [['gs'], 'yes'], [null, false]] as const) {
    await expect(profiles.setAutomaticRedeemTargets('42', 1, settings.revision, games as unknown as Game[], planet as boolean)).rejects.toBeDefined();
    expect(await readFile(file, 'utf8')).toBe(original);
  }
}));

test('logged-out profiles cannot enroll even with explicit valid targets', () => fixture(async (profiles, file) => {
  const original = await readFile(file, 'utf8'), settings = await profiles.previewRedeemSettings('42', 1);
  await expect(profiles.setAutomaticRedeemTargets('42', 1, settings.revision, ['gs'], true)).rejects.toBeDefined();
  expect(await readFile(file, 'utf8')).toBe(original);
}, false));
