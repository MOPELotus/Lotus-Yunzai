import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfileStore } from '../packages/account/index.ts';

const cn = ['genshin', 'honkai2', 'honkai3rd', 'tears_of_themis', 'honkai_sr', 'zzz', 'hna', 'planet'];
const os = ['genshin', 'honkai_sr', 'zzz', 'honkai3rd', 'tears_of_themis'];
const forums = ['1', '2', '3', '4', '5', '6', '8', '9', '10'];
const original = { enabled: false, profile: { id: 1, notify: { enable: false, prefer: 'private', fallback_groups: ['100'] } },
  user: { qq: '42', nickname: 'fixture' }, account: { cookie: 'fixture', stoken: 'fixture', current_uid: { gs: '100000042' }, game_roles: {} },
  device: { id: 'fixture-device', fp: 'fixture-fp' }, schedule: { mode: 'fixed', fixed_time: '12:34', allow_random: false },
  games: { cn: { enable: false, genshin: { checkin: false, black_list: ['100000043'], extra: true } },
    os: { enable: false, cookie: '', lang: 'en-us', genshin: { checkin: false, black_list: ['800000001'] } } },
  mihoyobbs: { enable: false, tasks: { checkin: false, read: false, like: true, cancel_like: false, share: false }, checkin_list: ['2'], extra: 'retained' },
  auto_redeem: { enable: false, games: ['gs'], planet: false, custom: 'retained' },
  cloud_games: { cn: { genshin: { enable: false, token: 'fixture-cloud' } } }, extra: { retained: true } };

async function fixture(run: (store: ReturnType<typeof createProfileStore>, path: string) => Promise<void>, document: unknown = original) {
  const root = await mkdtemp(join(tmpdir(), 'lotus-register-all-defaults-')), path = join(root, '42.yaml');
  try { await writeFile(path, Bun.YAML.stringify(document)); await run(createProfileStore(root), path); }
  finally { await rm(root, { recursive: true, force: true }); }
}
async function read(path: string) { return Bun.YAML.parse(await readFile(path, 'utf8')) as any; }
function checkAll(value: any, overseas = false) {
  expect(value.games.cn.enable).toBe(true);
  if (overseas) expect(value.games.os.enable).toBe(true);
  for (const key of cn) expect(value.games.cn[key].checkin).toBe(true);
  if (overseas) for (const key of os) expect(value.games.os[key].checkin).toBe(true);
  expect(value.mihoyobbs.enable).toBe(true);expect(value.mihoyobbs.tasks.checkin).toBe(true);expect(value.mihoyobbs.checkin_list).toEqual(forums);
  expect(value.auto_redeem).toMatchObject({ enable: true, games: ['gs', 'sr', 'zzz'], planet: true, local_enrollment: true });
}

test('first registration enables every supported default without requiring a UID or overseas credentials', () => fixture(async (store, path) => {
  const before = await store.checkinSettings('42', 1);
  await store.setCheckinEnabled('42', 1, before.revision, true);
  const saved = await read(path);checkAll(saved);
  expect(saved.enabled).toBe(true);expect(saved.profile).toEqual({ ...original.profile, defaults_migrated: { planet_community: true } });
  for (const key of ['user', 'account', 'device', 'schedule', 'cloud_games', 'extra']) expect(saved[key]).toEqual((original as any)[key]);
  expect(saved.games.cn.genshin).toEqual({ ...original.games.cn.genshin, checkin: true });
  expect(saved.games.os).toEqual(original.games.os);
  expect(saved.games.os.cookie).toBe('');expect(saved.games.os.lang).toBe('en-us');
  expect(saved.mihoyobbs.tasks).toEqual({ ...original.mihoyobbs.tasks, checkin: true });
  expect(saved.auto_redeem.custom).toBe('retained');
}));

test('repeated registration preserves individual opt-outs, while explicit re-enrollment resets defaults', () => fixture(async (store, path) => {
  let settings = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, settings.revision, true);
  const customized = await read(path);customized.games.cn.genshin.checkin = false;customized.games.os.zzz = { checkin: false };
  customized.mihoyobbs.checkin_list = ['2'];customized.auto_redeem.planet = false;customized.auto_redeem.games = ['sr'];
  await writeFile(path, Bun.YAML.stringify(customized));settings = await store.checkinSettings('42', 1);
  const bytes = await readFile(path, 'utf8');
  expect(await store.setCheckinEnabled('42', 1, settings.revision, true)).toMatchObject({ changed: false, revision: settings.revision });
  expect(await readFile(path, 'utf8')).toBe(bytes);
  await store.setCheckinEnabled('42', 1, settings.revision, false);settings = await store.checkinSettings('42', 1);
  await store.setCheckinEnabled('42', 1, settings.revision, true);checkAll(await read(path));
}));

test('group registration enables defaults once and later group binding preserves opt-outs', () => fixture(async (store, path) => {
  let settings = await store.checkinSettings('42', 1);await store.registerGroupCheckin('42', 1, settings.revision, 200);
  const first = await read(path);checkAll(first);expect(first.profile.notify).toEqual({ ...original.profile.notify, fallback_groups: ['100', '200'] });
  first.games.cn.planet.checkin = false;first.mihoyobbs.checkin_list = ['2'];first.auto_redeem.enable = false;
  await writeFile(path, Bun.YAML.stringify(first));settings = await store.checkinSettings('42', 1);
  await store.registerGroupCheckin('42', 1, settings.revision, 300);
  const added = await read(path);expect(added).toEqual({ ...first, profile: { ...first.profile,
    notify: { ...first.profile.notify, fallback_groups: ['100', '200', '300'] } } });
  settings = await store.checkinSettings('42', 1);expect(await store.registerGroupCheckin('42', 1, settings.revision, 300)).toMatchObject({ status: 'existing', revision: settings.revision });
}));

test('explicit bulk opt-in is atomic and preserves non-task data', () => fixture(async (store, path) => {
  const before = await read(path), settings = await store.checkinSettings('42', 1);
  await store.enableAllRegisteredTasks('42', 1, settings.revision);const after = await read(path);checkAll(after);expect(after.profile).toEqual({ ...before.profile, defaults_migrated: { planet_community: true } });
  for (const key of ['enabled', 'user', 'account', 'device', 'schedule', 'cloud_games', 'extra']) expect(after[key]).toEqual(before[key]);
  await expect(store.enableAllRegisteredTasks('42', 1, settings.revision)).rejects.toMatchObject({ code: 'changed' });
}, { ...original, enabled: true }));

test('bulk opt-in rejects unregistered or logged-out profiles without altering data', async () => {
  for (const document of [original, { ...original, enabled: true, account: {} }]) await fixture(async (store, path) => {
    const before = await readFile(path, 'utf8'), settings = await store.checkinSettings('42', 1);
    await expect(store.enableAllRegisteredTasks('42', 1, settings.revision)).rejects.toBeDefined();
    expect(await readFile(path, 'utf8')).toBe(before);
  }, document);
});

test('web settings continue to honor explicit individual selections on first enable', () => fixture(async (store, path) => {
  const settings = await store.webCheckinSettings('42', 1);
  await store.setWebCheckinSettings('42', 1, settings.revision, { ...settings, enabled: true,
    community: false, forums: [], games: { ...settings.games, planet: false, genshin: false }, osEnabled: false });
  const saved = await read(path);expect(saved.games.cn.genshin.checkin).toBe(false);expect(saved.games.cn.planet.checkin).toBe(false);
  expect(saved.games.os.enable).toBe(false);expect(saved.mihoyobbs.enable).toBe(false);expect(saved.auto_redeem.enable).toBe(false);
}));

test('redemption settings can atomically select planet alone and preserve its preference while master is off', () => fixture(async (store, path) => {
  let settings = await store.previewRedeemSettings('42', 1);
  await store.setPreviewRedeemSettings('42', 1, settings.revision, true, [], undefined, undefined, { planet: true, enroll: true });
  settings = await store.previewRedeemSettings('42', 1);
  expect(settings).toMatchObject({ enabled: true, games: [], planet: true, allowNewJournal: true });
  await store.setPreviewRedeemSettings('42', 1, settings.revision, false);
  settings = await store.previewRedeemSettings('42', 1);
  expect(settings).toMatchObject({ enabled: false, games: [], planet: true });
  await store.setPreviewRedeemSettings('42', 1, settings.revision, false, [], undefined, undefined, { planet: false });
  settings = await store.previewRedeemSettings('42', 1);
  expect(settings.planet).toBe(false);
  const before = await readFile(path, 'utf8');
  await expect(store.setPreviewRedeemSettings('42', 1, settings.revision, true, [], undefined, undefined, { planet: false })).rejects.toMatchObject({ code: 'invalid' });
  expect(await readFile(path, 'utf8')).toBe(before);
  await expect(store.setPreviewRedeemSettings('42', 1, settings.revision, false, [], undefined, undefined, { planet: 'false' as unknown as boolean })).rejects.toMatchObject({ code: 'invalid' });
  expect(await readFile(path, 'utf8')).toBe(before);
}));

test('first web registration with an explicit empty forum selection does not insert a forum', () => fixture(async (store, path) => {
  const settings = await store.webCheckinSettings('42', 1);
  await store.setWebCheckinSettings('42', 1, settings.revision, { ...settings, enabled: true, community: true, forums: [] });
  const saved = await read(path);
  expect(saved.mihoyobbs.enable).toBe(true);expect(saved.mihoyobbs.tasks.checkin).toBe(true);expect(saved.mihoyobbs.checkin_list).toEqual([]);
  expect(saved.auto_redeem.enable).toBe(false);
}, { ...original, mihoyobbs: { enable: false, tasks: { checkin: false }, checkin_list: [] } }));

test('per-forum changes preserve enabled peers, tasks and opt-out even on later credential writes', () => fixture(async (store, path) => {
  let settings = await store.checkinSettings('42', 1);
  await store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum: '10', enabled: false });
  let saved = await read(path);
  expect(saved.mihoyobbs).toEqual({ ...original.mihoyobbs, enable: true, tasks: { ...original.mihoyobbs.tasks, checkin: true }, checkin_list: ['2', '6'] });
  expect(saved.schedule).toEqual(original.schedule);expect(saved.auto_redeem).toEqual(original.auto_redeem);
  settings = await store.checkinSettings('42', 1);
  await store.saveRefreshedCredentials('42', 1, settings.revision, { cookie: 'renewed', ltoken: 'renewed' });
  expect((await read(path)).mihoyobbs.checkin_list).toEqual(['2', '6']);
  settings = await store.checkinSettings('42', 1);
  await store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum: '8', enabled: true });
  saved = await read(path);expect(saved.mihoyobbs.checkin_list).toEqual(['2', '6', '8']);
}, { ...original, enabled: true, mihoyobbs: { ...original.mihoyobbs, enable: true, tasks: { ...original.mihoyobbs.tasks, checkin: true }, checkin_list: ['2', '6', '10'] } }));

test('enabling one forum from a disabled community enables only that forum without registering the profile', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);
  await store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum: '6', enabled: true });
  const saved = await read(path);
  expect(saved.enabled).toBe(false);expect(saved.mihoyobbs.enable).toBe(true);expect(saved.mihoyobbs.tasks).toEqual({ ...original.mihoyobbs.tasks, checkin: true });
  expect(saved.mihoyobbs.checkin_list).toEqual(['6']);expect(saved.profile.defaults_migrated.planet_community).toBe(true);
  expect(saved.games).toEqual(original.games);expect(saved.auto_redeem).toEqual(original.auto_redeem);
}));

test('disabling one forum on an inactive community preserves its master switch and validates forum and revision', () => fixture(async (store, path) => {
  let settings = await store.checkinSettings('42', 1);
  await store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum: '2', enabled: false });
  const saved = await read(path);expect(saved.enabled).toBe(false);expect(saved.mihoyobbs.enable).toBe(false);expect(saved.mihoyobbs.tasks).toEqual(original.mihoyobbs.tasks);expect(saved.mihoyobbs.checkin_list).toEqual([]);
  await expect(store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum: '8', enabled: true })).rejects.toMatchObject({ code: 'changed' });
  settings = await store.checkinSettings('42', 1);const bytes = await readFile(path, 'utf8');
  for (const forum of ['7', '99', '02', '']) await expect(store.setProfileCheckinSettings('42', 1, settings.revision, { type: 'community-forum', forum, enabled: true })).rejects.toMatchObject({ code: 'invalid' });
  expect(await readFile(path, 'utf8')).toBe(bytes);
}));

test('first registration then web opt-out survives credential and role updates and repeated registration', () => fixture(async (store, path) => {
  let state = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, state.revision, true);
  let web = await store.webCheckinSettings('42', 1);
  await store.setWebCheckinSettings('42', 1, web.revision, { ...web, forums: web.forums.filter(id => id !== 10), games: { ...web.games, planet: false } });
  state = await store.checkinSettings('42', 1);await store.saveRefreshedCredentials('42', 1, state.revision, { cookie: 'renewed', ltoken: 'renewed' });
  state = await store.checkinSettings('42', 1);
  await store.saveRoles('42', 1, state.revision, { gs: [], sr: [], zzz: [], hyg: [{ uid: '100000042', gameBiz: 'hyg_cn', region: 'prod_gf_cn', chosen: true, nickname: 'fixture' }] });
  state = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, state.revision, true);
  const saved = await read(path);expect(saved.mihoyobbs.checkin_list.map(String)).not.toContain('10');expect(saved.games.cn.planet.checkin).toBe(false);
  expect(saved.schedule).toEqual(original.schedule);expect(saved.profile.defaults_migrated.planet_community).toBe(true);
}));

test('saving an unchanged explicit web forum selection seals the legacy migration opt-out', () => fixture(async (store, path) => {
  const web = await store.webCheckinSettings('42', 1);await store.setWebCheckinSettings('42', 1, web.revision, web);
  const state = await store.checkinSettings('42', 1);await store.saveRefreshedCredentials('42', 1, state.revision, { cookie: 'renewed', ltoken: 'renewed' });
  const saved = await read(path);expect(saved.mihoyobbs.checkin_list).toEqual(['2']);expect(saved.profile.defaults_migrated.planet_community).toBe(true);
  expect(saved.schedule).toEqual(original.schedule);
}, { ...original, enabled: true, mihoyobbs: { ...original.mihoyobbs, enable: true, tasks: { ...original.mihoyobbs.tasks, checkin: true } } }));

const verifiedOs = { ...original.games.os, cookie: 'account_id_v2=77; cookie_token_v2=v2_fixture; account_mid_v2=fixture',
  verified_account_id: '77', verified_realm: 'SG', verified_activity_cookie: 'ltuid_v2=77; ltoken_v2=v2_fixture; ltmid_v2=fixture' };

test('verified hybrid profiles enable overseas defaults without replacing overseas credentials or preferences', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, settings.revision, true);
  const saved = await read(path);checkAll(saved, true);
  expect(saved.games.os.cookie).toBe(verifiedOs.cookie);expect(saved.games.os.verified_activity_cookie).toBe(verifiedOs.verified_activity_cookie);
  expect(saved.games.os.lang).toBe(original.games.os.lang);expect(saved.games.os.genshin.black_list).toEqual(original.games.os.genshin.black_list);
  expect(saved.account).toEqual(original.account);
}, { ...original, games: { ...original.games, os: verifiedOs } }));

test('unverified overseas cookies never opt a domestic profile into overseas defaults', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, settings.revision, true);
  const saved = await read(path);checkAll(saved);expect(saved.games.os).toEqual({ ...original.games.os, cookie: 'unverified-cookie' });
}, { ...original, games: { ...original.games, os: { ...original.games.os, cookie: 'unverified-cookie' } } }));

test('domestic registration without any overseas section does not create one', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, settings.revision, true);
  const saved = await read(path);checkAll(saved);expect(saved.games).not.toHaveProperty('os');
}, { ...original, games: { cn: original.games.cn } }));

test('OS-only registration enables verified overseas tasks without enabling CN community, games or planet redemption', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);expect(settings.loggedIn).toBe(true);
  await store.setCheckinEnabled('42', 1, settings.revision, true);const saved = await read(path);
  expect(saved.enabled).toBe(true);expect(saved.games.os.enable).toBe(true);for (const key of os) expect(saved.games.os[key].checkin).toBe(true);
  expect(saved.games.cn).toEqual(original.games.cn);expect(saved.mihoyobbs).toEqual(original.mihoyobbs);expect(saved.profile).toEqual(original.profile);
  expect(saved.auto_redeem).toEqual({ ...original.auto_redeem, enable: true, games: ['gs', 'sr', 'zzz'], local_enrollment: true });
  expect(saved.auto_redeem.planet).toBe(false);expect(saved.schedule).toEqual(original.schedule);expect(saved.cloud_games).toEqual(original.cloud_games);
}, { ...original, account: {}, games: { ...original.games, os: verifiedOs } }));

test('a domestic profile with only verified overseas activity credentials is recognized as hybrid', () => fixture(async (store, path) => {
  const settings = await store.checkinSettings('42', 1);await store.setCheckinEnabled('42', 1, settings.revision, true);checkAll(await read(path), true);
}, { ...original, games: { ...original.games, os: { ...verifiedOs, cookie: '' } } }));
