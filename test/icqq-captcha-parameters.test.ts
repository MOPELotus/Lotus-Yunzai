import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

interface Parameters {
  readonly kind: 'nt' | 'legacy';
  readonly appId?: string;
  readonly loginAppId?: string;
  readonly uin?: string;
  readonly sid?: string;
  readonly search?: string;
  readonly capcd?: string;
}
const source = readFileSync(new URL('../web/icqq-login/captcha-parameters.js', import.meta.url), 'utf8');
const context = { URL } as { URL: typeof URL; lotusIcqqCaptchaParameters?: (value: unknown) => Parameters | undefined };
runInNewContext(source, context);
const parse = context.lotusIcqqCaptchaParameters!;
const base = 'https://ti.qq.com/safe/tools/captcha/sms-verify-login';

test('NT widget parameters preserve the official challenge fields without forwarding unrelated query values', () => {
  const value = parse(base + '?uin=12345&sid=opaque%2Dsid&aid=2081081773&login_appid=16&_wv=2');
  expect(value).toEqual({ kind: 'nt', uin: '12345', sid: 'opaque%2Dsid', appId: '2081081773', loginAppId: '16' });
  expect(Object.isFrozen(value)).toBe(true);
  expect(parse(base + '?uin=42&sid=session-1')).toEqual({ kind: 'nt', uin: '42', sid: 'session-1', appId: '2081081773' });
  expect(parse(base + '?UIN=12345&SID=session&AID=16&LOGIN_APPID=16')).toMatchObject({ appId: '16', loginAppId: '16', sid: 'session' });
});

test('legacy template retains its original query and capcd while using the challenge SID', () => {
  const search = '?style=simple&aid=16&uin=12345&sid=session&cap_cd=original%2Bvalue&clientype=1&apptype=2';
  expect(parse('https://ssl.captcha.qq.com/template/wireless_mqq_captcha.html' + search)).toEqual({ kind: 'legacy', search, sid: 'session', capcd: 'original%2Bvalue' });
});

test('only the exact issued HTTPS widget pages and bounded unambiguous parameters are accepted', () => {
  const invalid: unknown[] = [null, {}, 12, '',
    'http://ti.qq.com/safe/tools/captcha/sms-verify-login?uin=12345&sid=session',
    'https://ti.qq.com.attacker.invalid/safe/tools/captcha/sms-verify-login?uin=12345&sid=session',
    'https://ti.qq.com:444/safe/tools/captcha/sms-verify-login?uin=12345&sid=session',
    'https://user@ti.qq.com/safe/tools/captcha/sms-verify-login?uin=12345&sid=session',
    base + '/?uin=12345&sid=session', base + '?uin=12345&sid=session#fragment',
    base, base + '?uin=12345', base + '?sid=session', base + '?uin=12345&sid=',
    base + '?uin=bad&sid=session', base + '?uin=12345&sid=session&aid=bad',
    base + '?uin=12345&sid=session&login_appid=bad', base + '?uin=12345&sid=session&sid=other',
    base + '?uin=12345&sid=session&SID=other', base + '?uin=12345&sid=%0aheader',
    base + '?uin=12345&sid=%ZZ', base + '?uin=12345&sid=%3Cscript%3E',
    base + '?uin=12345&sid=' + 'x'.repeat(2049), base + '?uin=12345&sid=' + '%41'.repeat(683), base + '?uin=' + '1'.repeat(21) + '&sid=session',
    base + '?uin=12345&sid=session&fromOldPc=1', base + '?uin=12345&sid=session&fromWx=1',
    base + '?uin=12345&sid=session&ignored=' + 'x'.repeat(4096),
    base + '?uin=12345&sid=session\n', base.replace('https://', 'https:\\') + '?uin=12345&sid=session',
  ];
  for (const value of invalid) expect(parse(value)).toBeUndefined();
});
