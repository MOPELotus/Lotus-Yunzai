import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfileHoyoClient } from '../packages/hoyo-client/index.ts';
import { gameCheckinCommands, namedCheckinCommand } from '../lib/game-checkin-commands.ts';
import { createCheckinScheduleStore } from '../lib/checkin-schedule-store.ts';
import { checkinScheduleClock } from '../lib/checkin-schedule-plan.ts';
import type { CheckinAuditEntry } from '../lib/checkin-audit.ts';

const cnKeys = ['genshin', 'honkai2', 'honkai3rd', 'tears_of_themis', 'honkai_sr', 'zzz', 'hna', 'planet'];
const osKeys = ['genshin', 'honkai_sr', 'zzz', 'honkai3rd', 'tears_of_themis'];
const allCn = { enable: true, ...Object.fromEntries(cnKeys.map(key => [key, { checkin: true }])) };
const allOs = { enable: true, ...Object.fromEntries(osKeys.map(key => [key, { checkin: true }])) };
const community = { enable: true, tasks: { checkin: true }, checkin_list: ['1', '2', '3', '4', '5', '6', '8', '9', '10'] };
const osAccount = { cookie: 'account_id_v2=77; cookie_token_v2=v2_fixture; account_mid_v2=fixture-mid',
  verified_account_id: '77', verified_realm: 'SG', lang: 'zh-cn' };
const base = { enabled: true, user: { qq: '42' }, profile: { id: 1 }, device: { id: 'fixture-device', fp: 'fixture-fp' } };

async function fixture(document: object, run: (root: string, lifecycle: AbortController, audit: CheckinAuditEntry[]) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lotus-checkin-service-isolation-')), lifecycle = new AbortController(), audit: CheckinAuditEntry[] = [];
  try { await writeFile(join(root, '42.yaml'), Bun.YAML.stringify(document)); await run(root, lifecycle, audit); }
  finally { lifecycle.abort(); await rm(root, { recursive: true, force: true }); }
}
const schedule = (signal: AbortSignal) => ({ date: checkinScheduleClock().date, signal, verifyDay() {} });

test('CN-only profiles with all overseas switches enabled skip missing credentials without failing a valid CN check-in', () => fixture({
  ...base, account: { cookie: 'account_id=77; cookie_token=fixture', stoken: 'fixture', stuid: '77', ltuid: '77' },
  games: { cn: { enable: true, genshin: { checkin: true }, honkai_sr: { checkin: false }, zzz: { checkin: false } }, os: allOs },
}, async (root, lifecycle, audit) => {
  let cnReads = 0, unexpectedTransport = 0;
  const module = gameCheckinCommands(root, lifecycle.signal, {
    transport: async () => { unexpectedTransport++; throw Error('no overseas credential may be sent'); },
    makeClient: (profiles, transport) => ({ ...createProfileHoyoClient(profiles, transport),
      async refreshCredentials(context) { return context; },
      async fetchCheckinRoles(_context, game) { expect(game).toBe('gs'); return [{ uid: '100000042', region: 'cn_gf01', gameBiz: 'hk4e_cn', chosen: true, nickname: 'fixture' }]; },
      async fetchCnGameCheckinInfo(context: Parameters<ReturnType<typeof createProfileHoyoClient>['fetchCnGameCheckinInfo']>[0]) { cnReads++; return { signed: true, firstBind: false, revision: context.revision, refreshedCookie: false }; },
    }),
    renderReceipt: async () => { throw Error('text fixture'); }, audit: { async append(entry) { audit.push(entry); } },
  });
  const result = await module.runScheduled('42', 1, schedule(lifecycle.signal));
  expect(result).toMatchObject({ status: 'complete', stage: 'checkin', ok: true, retryCommunity: undefined });
  expect(cnReads).toBe(1);expect(unexpectedTransport).toBe(0);
  expect(audit.at(-1)?.counts).toMatchObject({ already: 1, skipped: 5 });expect(audit.at(-1)?.counts?.failed).toBeUndefined();
}));

function overseasProfile() { return { ...base, account: {}, games: { cn: allCn, os: { ...allOs, ...osAccount } }, mihoyobbs: community }; }

test('OS-only profiles skip default CN community tasks while their verified overseas check-in still submits and confirms', () => fixture(overseasProfile(), async (root, lifecycle, audit) => {
  const calls: string[] = [];let signed = false;
  const module = gameCheckinCommands(root, lifecycle.signal, {
    transport: async (url, init) => {
      expect(url.hostname.endsWith('hoyolab.com')).toBe(true);calls.push(url.pathname);
      if (url.hostname === 'api-account-os.hoyolab.com') return Response.json({ retcode: 0, data: { list: [{ game_uid: '800000001', region: 'os_asia', game_biz: 'hk4e_global' }] } });
      expect(url.pathname === '/event/sol/info' || url.pathname === '/event/sol/sign').toBe(true);
      if (init.method === 'POST') { signed = true; return Response.json({ retcode: 0, data: {} }); }
      return Response.json({ retcode: 0, data: { is_sign: signed, first_bind: false, total_sign_day: signed ? 1 : 0 } });
    }, renderReceipt: async () => { throw Error('text fixture'); }, audit: { async append(entry) { audit.push(entry); } },
  });
  const result = await module.runScheduled('42', 1, schedule(lifecycle.signal));
  expect(result).toMatchObject({ status: 'complete', stage: 'checkin', ok: true, retryCommunity: undefined });
  expect(signed).toBe(true);expect(calls.filter(path => path === '/event/sol/sign')).toHaveLength(1);
  expect(audit.at(-1)?.counts).toMatchObject({ signed: 1, skipped: 13 });expect(audit.at(-1)?.counts?.failed).toBeUndefined();
}));

test('verified overseas credentials rejected as expired remain an actual failure rather than a missing-credential skip', () => fixture(overseasProfile(), async (root, lifecycle, audit) => {
  let calls = 0;
  const module = gameCheckinCommands(root, lifecycle.signal, { transport: async url => {
    expect(url.hostname).toBe('api-account-os.hoyolab.com');calls++;return Response.json({ retcode: -100, message: 'expired', data: null });
  }, renderReceipt: async () => { throw Error('text fixture'); }, audit: { async append(entry) { audit.push(entry); } } });
  const result = await module.runScheduled('42', 1, schedule(lifecycle.signal));
  expect(result).toMatchObject({ status: 'complete', stage: 'checkin', ok: false });expect(calls).toBe(1);
  expect(audit.at(-1)?.counts).toMatchObject({ failed: 1, skipped: 13 });
}));

test('full manual runs also skip unbound overseas services instead of returning a failed binding request', () => fixture({
  ...base, account: { cookie: 'account_id=77; cookie_token=fixture', stoken: 'fixture' },
  games: { cn: { enable: false }, os: allOs },
}, async (root, lifecycle, audit) => {
  let calls = 0;
  const module = gameCheckinCommands(root, lifecycle.signal, { transport: async () => { calls++;throw Error('no service credentials'); },
    scheduleStore: createCheckinScheduleStore(join(root, 'plans')), audit: { async append(entry) { audit.push(entry); } } });
  const result = await module.runWeb('42', 1, { signal: lifecycle.signal, verifySession: async () => {} });
  expect(result.status).toBe('completed');expect(calls).toBe(0);expect(result.message).not.toContain('绑定');
  expect(audit.at(-1)?.counts).toMatchObject({ skipped: 5 });expect(audit.at(-1)?.counts?.failed).toBeUndefined();
}));

test('explicitly requesting a missing CN community credential keeps the actionable bind prompt without issuing a request', () => fixture(overseasProfile(), async (root, lifecycle, audit) => {
  let calls = 0;
  const module = gameCheckinCommands(root, lifecycle.signal, { transport: async () => { calls++;throw Error('no CN credential'); },
    renderReceipt: async () => { throw Error('text fixture'); }, scheduleStore: createCheckinScheduleStore(join(root, 'plans')),
    audit: { async append(entry) { audit.push(entry); } } });
  const command = namedCheckinCommand('#米游社原神签到');expect(command).toBeDefined();
  const reply = await module.runNamed('42', command!, { signal: lifecycle.signal, verifySession: async () => {} });
  expect(String(reply)).toContain('绑定米游社凭据');expect(calls).toBe(0);expect(audit.at(-1)?.ok).toBe(false);
}));
