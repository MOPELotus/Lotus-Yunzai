import { expect, test } from 'bun:test';
import { CommandRegistry, sendCommandReply } from '../lib/commands.ts';
import { redeemCodeCommands } from '../lib/redeem-code-commands.ts';
import type { RedeemCodeService, RedeemPreviewResult } from '../packages/hoyo-client/redeem-preview/index.ts';
import type { Game } from '../packages/account/index.ts';
import type { MessageEvent } from '../lib/messages.ts';
import { createModule as createPlanetModule } from '../plugins/planet/index.ts';
import { holyfoxCodeSource } from '../plugins/planet/code-sources.ts';

function fixture(options: { readonly onOverseas?: () => void; readonly overseasFailure?: boolean } = {}) {
  const domestic: Game[] = [], overseas: string[] = [], previews: string[] = [];
  const registry = new CommandRegistry();
  const service = { async query(game: string): Promise<RedeemPreviewResult> {
    previews.push(game);
    return { game: game as Game, gameName: game, checkedAt: 1, codes: [], status: 'unavailable' };
  } } as RedeemCodeService;
  registry.registerModule(redeemCodeCommands({ async fetch(url, init) {
    const target = new URL(url);
    expect(target.origin).toBe('https://bbs-api-os.hoyolab.com');
    expect(target.pathname).toBe('/community/painter/wapi/circle/channel/guide/material');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('omit');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).has('Cookie')).toBe(false);
    overseas.push(target.searchParams.get('game_id')!);
    options.onOverseas?.();
    return Response.json(options.overseasFailure ? { retcode: -100, message: 'private fixture diagnostic' }
      : { retcode: 0, data: { modules: [{ exchange_group: { bonuses: [
        { exchange_code: 'GLOBAL_CODE', code_status: 'ON' },
        { exchange_code: 'global_code', code_status: 'ON' },
        { exchange_code: '', code_status: 'OFF' },
      ] } }] } });
  } }, service, undefined, undefined, { async query(game, signal) {
    signal?.throwIfAborted();
    domestic.push(game);
    return { game, status: 'available', source: 'https://fixture.invalid/cn', checkedAt: 1,
      codes: ['CN_CODE'], unverified: [] };
  } }));
  async function run(message: string, normalized = message, signal?: AbortSignal) {
    const sent: unknown[] = [];
    const event: MessageEvent = { msg: message, message, raw_message: message, post_type: 'message',
      message_type: 'group', isGroup: true, isPrivate: false, isMaster: false,
      self_id: 99, user_id: 42, group_id: 77, privateCredentialSignal: signal,
      reply(reply) { sent.push(reply); return true; } };
    const reply = await registry.dispatchFallback(event, () => true, () => false, normalized);
    if (reply !== undefined) await sendCommandReply(event, reply);
    return sent;
  }
  return { domestic, overseas, previews, run, registry };
}

test('available-code aliases default to CN and explicit names take precedence over prefixes', async () => {
  const f = fixture();
  for (const [command, game] of [
    ['可用兑换码', 'gs'], ['#可用兑换码', 'gs'], ['*可用兑换码', 'sr'],
    ['%可用兑换码', 'zzz'], ['％可用兑换码', 'zzz'], ['/可用兑换码', 'gs'],
    ['原神可用兑换码', 'gs'], ['*原神可用兑换码', 'gs'], ['%崩铁可用兑换码', 'sr'],
    ['#崩坏：星穹铁道可用兑换码', 'sr'], ['#星穹铁道国服可用兑换码', 'sr'],
    ['，星铁可用兑换码', 'sr'], [',绝区零国服可用兑换码', 'zzz'], ['#zzz可用兑换码', 'zzz'],
  ] as const) {
    const sent = await f.run(command);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('CN_CODE');
    expect(f.domestic.at(-1)).toBe(game);
  }
  expect(f.overseas).toHaveLength(0);
  expect(f.previews).toHaveLength(0);
});

test('international available-code aliases use only the anonymous, existing HoYoLAB feed', async () => {
  const f = fixture();
  for (const [command, id] of [
    ['国际服可用兑换码', '2'], ['#国际服可用兑换码', '2'], ['*国际服可用兑换码', '6'],
    ['%国际服可用兑换码', '8'], ['％国际服可用兑换码', '8'], ['/国际服可用兑换码', '2'],
    ['#崩铁国际服可用兑换码', '6'], ['%原神国际服可用兑换码', '2'],
    ['，绝区零国际服可用兑换码', '8'], ['绝区零国际服可用兑换码', '8'],
  ] as const) {
    const sent = await f.run(command);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('国际服');
    expect(sent[0]).toContain('GLOBAL_CODE');
    expect(String(sent[0]).match(/GLOBAL_CODE/gu)).toHaveLength(1);
    expect(sent[0]).not.toContain('CN_CODE');
    expect(f.overseas.at(-1)).toBe(id);
  }
  expect(f.domestic).toHaveLength(0);
  expect(f.previews).toHaveLength(0);
});

test('unknown, Planet and write commands never default into a tri-game available query', async () => {
  const f = fixture();
  for (const command of ['，可用兑换码', ',国服可用兑换码', '#星布谷地可用兑换码', '*星布国际服可用兑换码',
    '#未知可用兑换码', '&&可用兑换码', '##可用兑换码', ',#可用兑换码', '，*星铁可用兑换码',
    ',/国际服可用兑换码', '#可用兑换码2', '#兑换码使用 TEST_CODE',
    '#批量兑换 档案1 TEST_CODE', '#注册自动兑换前瞻兑换码']) {
    expect(await f.run(command)).toHaveLength(0);
  }
  for (const command of ['#崩三国服可用兑换码', '#崩三国际服可用兑换码'])
    expect(await f.run(command)).toHaveLength(1);
  expect(f.domestic).toHaveLength(0);
  expect(f.overseas).toHaveLength(0);
  expect(f.previews).toHaveLength(0);
});

test('normalized input and cancellation apply equally to domestic and international queries', async () => {
  const f = fixture();
  expect(await f.run('not a code command', '*国际服可用兑换码')).toHaveLength(1);
  expect(f.overseas).toEqual(['6']);
  const cancelled = new AbortController(); cancelled.abort();
  expect(await f.run('#可用兑换码', '#可用兑换码', cancelled.signal)).toHaveLength(0);
  expect(await f.run('#国际服可用兑换码', '#国际服可用兑换码', cancelled.signal)).toHaveLength(0);
  expect(f.domestic).toHaveLength(0);
  expect(f.overseas).toEqual(['6']);
  const midway = new AbortController();
  const active = fixture({ onOverseas: () => midway.abort() });
  expect(await active.run('#国际服可用兑换码', '#国际服可用兑换码', midway.signal)).toHaveLength(0);
  expect(active.overseas).toHaveLength(1);
});

test('international feed errors are redacted and never fall back to domestic codes', async () => {
  const f = fixture({ overseasFailure: true });
  const sent = await f.run('#国际服可用兑换码');
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain('private fixture diagnostic');
  expect(sent[0]).not.toContain('CN_CODE');
  expect(sent[0]).not.toContain('GLOBAL_CODE');
  expect(f.domestic).toHaveLength(0);
});

test('host and Planet handlers keep comma defaults and explicit game names separate in one registry', async () => {
  const f = fixture();
  let planetReads = 0;
  const lifecycle = new AbortController();
  const planet = createPlanetModule({ signal: lifecycle.signal, hoyoTransport: async (url) => {
    expect(url.href).toBe(holyfoxCodeSource); planetReads++;
    return Response.json({ codes: [{ code: 'PLANET_PUBLIC_FIXTURE' }] });
  } });
  f.registry.registerModule(planet);
  try {
    const planetary = await f.run(',可用兑换码');
    expect(planetary.join('\n')).toContain('PLANET_PUBLIC_FIXTURE');
    expect(f.domestic).toHaveLength(0);
    const domestic = await f.run(',原神可用兑换码');
    expect(domestic).toHaveLength(1);
    expect(domestic[0]).toContain('CN_CODE');
    expect(domestic[0]).not.toContain('PLANET_PUBLIC_FIXTURE');
    expect(f.domestic).toEqual(['gs']);
    const overseas = await f.run(',星铁国际服可用兑换码');
    expect(overseas).toHaveLength(1);
    expect(overseas[0]).toContain('GLOBAL_CODE');
    expect(f.overseas).toEqual(['6']);
    expect(planetReads).toBe(1);
  } finally { planet.dispose(); lifecycle.abort(); }
});
