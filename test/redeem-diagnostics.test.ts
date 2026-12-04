import { expect, test } from 'bun:test';
import type { ProfileAccountContext } from '../packages/account/index.ts';
import { openHoYoLabRedemption, submitPreviewCode, type RedeemDiagnostic } from '../packages/hoyo-client/redeem-submit.ts';
import type { HoyoTransport } from '../packages/hoyo-client/credentials.ts';

const secret = 'private-credential-do-not-log';
const source: ProfileAccountContext = {
  qq: '42', profileId: 1, revision: 'fixture',
  account: { cookie: `account_id=77; cookie_token=${secret}`, stuid: '77', ltuid: '77', ltoken: '', mid: '', stoken: '', stokenCookie: '' },
  device: { id: '', fp: '', name: '', model: '', androidVersion: '', raw: {} },
};
const role = { uid: '123456789', region: 'cn_gf01' };
async function run(transport: HoyoTransport) {
  const diagnostics: RedeemDiagnostic[] = [];
  const result = await submitPreviewCode(source, 'gs', role, 'PRIVATE_CODE', transport, undefined, undefined, value => { diagnostics.push(value); });
  const encoded = JSON.stringify(diagnostics);
  expect(encoded).not.toContain(secret);
  expect(encoded).not.toContain(role.uid);
  expect(encoded).not.toContain('PRIVATE_CODE');
  expect(diagnostics.every(value => Object.keys(value).every(key => ['reason', 'httpStatus', 'retcode', 'errorCode'].includes(key)))).toBe(true);
  return { result, diagnostics };
}

test('transport diagnostics include only a bounded safe code, never the error message or URL', async () => {
  const outcome = await run(async () => { throw Object.assign(new Error(`https://example.invalid/?cookie=${secret}`), { code: 'ECONNRESET' }); });
  expect(outcome).toEqual({ result: { status: 'unknown' }, diagnostics: [{ reason: 'transport', errorCode: 'ECONNRESET' }] });
  const unsafe = await run(async () => { throw Object.assign(new Error(secret), { code: `Cookie=${secret}` }); });
  expect(unsafe.diagnostics).toEqual([{ reason: 'transport' }]);
});

test('unknown API result records only HTTP status and numeric return code', async () => {
  const outcome = await run(async () => Response.json({ retcode: -987654, message: secret, data: { cookie: secret } }));
  expect(outcome).toEqual({ result: { status: 'unknown' }, diagnostics: [{ reason: 'api', httpStatus: 200, retcode: -987654 }] });
  const malformed = await run(async () => Response.json({ retcode: secret, message: secret }));
  expect(malformed.diagnostics).toEqual([{ reason: 'response', httpStatus: 200 }]);
});

test('HTTP and parsing failures remain distinguishable without copying the response', async () => {
  const http = await run(async () => new Response(secret, { status: 502 }));
  expect(http).toEqual({ result: { status: 'unknown' }, diagnostics: [{ reason: 'http', httpStatus: 502 }] });
  const malformed = await run(async () => new Response(`<html>${secret}</html>`, { headers: { 'Content-Type': 'application/json' } }));
  expect(malformed.result).toEqual({ status: 'unknown' });
  expect(malformed.diagnostics[0]).toMatchObject({ reason: 'response', httpStatus: 200 });
});

test('diagnostic callback failures cannot change or reject an uncertain submission', async () => {
  const transport: HoyoTransport = async () => Response.json({ retcode: -987654 });
  expect(await submitPreviewCode(source, 'gs', role, 'PRIVATE_CODE', transport, undefined, undefined, () => { throw Error(secret); }))
    .toEqual({ status: 'unknown' });
  expect(await submitPreviewCode(source, 'gs', role, 'PRIVATE_CODE', transport, undefined, undefined, async () => { throw Error(secret); }))
    .toEqual({ status: 'unknown' });
  await Promise.resolve();
});

test('confirmed success and known terminal API outcomes do not emit unknown diagnostics', async () => {
  for (const [retcode, status] of [[0, 'succeeded'], [-2017, 'already-used'], [-2016, 'rate-limited'], [-2003, 'invalid']] as const) {
    const outcome = await run(async () => Response.json({ retcode }));
    expect(outcome).toEqual({ result: { status }, diagnostics: [] });
  }
});

test('timeout, redirect and challenge diagnostics never include response secrets', async () => {
  const signal = new AbortController(), diagnostics: RedeemDiagnostic[] = [];
  const timed = await submitPreviewCode(source, 'gs', role, 'PRIVATE_CODE', async () => { signal.abort(); throw Object.assign(new Error(secret), { code: 'ETIMEDOUT' }); },
    signal.signal, undefined, value => { diagnostics.push(value); });
  expect(timed).toEqual({ status: 'unknown' });
  expect(diagnostics).toEqual([{ reason: 'timeout', errorCode: 'ETIMEDOUT' }]);
  const redirected = await run(async () => { const response = Response.json({ secret }); Object.defineProperty(response, 'redirected', { value: true }); return response; });
  expect(redirected.diagnostics).toEqual([{ reason: 'redirect', httpStatus: 200 }]);
  const challenge = await run(async () => Response.json({ retcode: 0 }, { headers: { 'x-rpc-aigis': secret } }));
  expect(challenge).toEqual({ result: { status: 'blocked' }, diagnostics: [{ reason: 'challenge', httpStatus: 200 }] });
});

test('international redemption forwards diagnostics through its options without changing the submit result', async () => {
  const diagnostics: RedeemDiagnostic[] = [], osRole = { uid: '800000001', region: 'os_asia' };
  const client = await openHoYoLabRedemption({ accountId: '77', realm: 'SG', language: 'zh-cn',
    cookie: `account_id_v2=77; cookie_token_v2=v2_${secret}; account_mid_v2=fixture` }, 'gs', async url =>
    url.hostname === 'api-account-os.hoyolab.com' ? Response.json({ retcode: 0, data: { list: [{ game_uid: osRole.uid, region: osRole.region, game_biz: 'hk4e_global' }] } })
      : Response.json({ retcode: -987654, message: secret }),
    { verifyProfile: async () => {}, onDiagnostic: value => { diagnostics.push(value); } });
  expect(await client.submit('PRIVATE_CODE', osRole, async () => true)).toBe('unknown');
  expect(diagnostics).toEqual([{ reason: 'api', httpStatus: 200, retcode: -987654 }]);
  expect(JSON.stringify(diagnostics)).not.toContain(secret);
});
