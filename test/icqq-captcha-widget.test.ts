import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

interface Script {
  src?: string;
  onload?: () => void;
  onerror?: () => void;
}
type CaptchaResult = { ret?: number | string; errorCode?: number; ticket?: string; randstr?: string; sid?: string };
type Callback = (result: CaptchaResult | null) => void;
const parametersSource = readFileSync(new URL('../web/icqq-login/captcha-parameters.js', import.meta.url), 'utf8');
const widgetSource = readFileSync(new URL('../web/icqq-login/captcha.js', import.meta.url), 'utf8');
const origin = 'https://bot.example';
const nonce = '12345678-1234-4234-a234-123456789abc';
function fixture(url = 'https://ti.qq.com/safe/tools/captcha/sms-verify-login?uin=12345&sid=challenge%2Dsession&aid=2081081773&login_appid=16', userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36') {
  const scripts: Script[] = [];
  const messages: { data: Record<string, unknown>; target: string }[] = [];
  const status = { textContent: '' }, element = {};
  const frames: { appId: string; options: Record<string, unknown>; callback: Callback }[] = [];
  const legacy: { element: unknown; options: Record<string, unknown> & { callback: Callback } }[] = [];
  let shows = 0;
  const window: {
    parent: { postMessage(data: Record<string, unknown>, target: string): void };
    TencentCaptcha?: new (appId: string, callback: Callback, options: Record<string, unknown>) => { show(): void };
    capInit?: (element: unknown, options: Record<string, unknown> & { callback: Callback }) => void;
  } = { parent: { postMessage(data, target) { messages.push({ data, target }); } } };
  const context = {
    URL, window, navigator: { userAgent },
    document: { getElementById: (id: string) => id === 'status' ? status : element,
      createElement: () => ({}), head: { append(script: Script) { scripts.push(script); } } },
    location: { hash: '#' + encodeURIComponent(JSON.stringify({ url, parentOrigin: origin, nonce })), pathname: '/icqq-login/captcha/' },
    history: { replaceState() {} },
  };
  runInNewContext(parametersSource, context);
  runInNewContext(widgetSource, context);
  return { scripts, messages, status, element, frames, legacy, navigator: context.navigator, shows: () => shows,
    installNt() {
      window.TencentCaptcha = class {
        constructor(appId: string, callback: Callback, options: Record<string, unknown>) { frames.push({ appId, callback, options }); }
        show() { shows++; }
      };
    },
    installLegacy() { window.capInit = (element, options) => { legacy.push({ element, options }); }; },
  };
}

test('NT widget uses official app and challenge fields and posts a single result to the fixed parent origin', () => {
  const f = fixture();
  expect(f.scripts.map(script => script.src)).toEqual(['https://captcha.gtimg.com/TCaptcha.js']);
  f.installNt(); f.scripts[0]!.onload!();
  expect(f.frames).toHaveLength(1); expect(f.shows()).toBe(1);
  expect(f.frames[0]!.appId).toBe('2081081773');
  expect(f.frames[0]!.options).toEqual({ type: 'full', showHeader: false, login_appid: '16', uin: '12345', sid: 'challenge%2Dsession', enableAged: true });
  expect(f.messages).toHaveLength(0);
  f.frames[0]!.callback({ ret: 0, ticket: 'fixture-ticket', randstr: 'fixture-random', sid: 'untrusted-result-sid' });
  expect(f.messages).toEqual([{ target: origin, data: { type: 'lotus.icqq.captcha', nonce, ticket: 'fixture-ticket', randstr: 'fixture-random', sid: 'challenge%2Dsession' } }]);
  f.frames[0]!.callback({ ret: 0, ticket: 'second-ticket', randstr: 'second-random' });
  expect(f.messages).toHaveLength(1);
});

test('widget receives its Android compatibility UA before loading scripts and preserves real Android clients', () => {
  const f = fixture();
  expect(f.navigator.userAgent).toContain('Android');
  expect(f.navigator.userAgent).toContain('Chrome/159.0.0.0 Mobile');
  expect(f.navigator.userAgent).not.toContain('Windows NT');
  const android = 'Mozilla/5.0 (Linux; Android 15; Mobile) Chrome/159.0.0.0 Mobile Safari/537.36';
  const mobile = fixture(undefined, android);
  expect(mobile.navigator.userAgent).toBe(android);
});

test('official script loading has one fallback and does not start a widget or fabricate a result after both fail', () => {
  const f = fixture(); f.scripts[0]!.onerror!();
  expect(f.scripts.map(script => script.src)).toEqual(['https://captcha.gtimg.com/TCaptcha.js', 'https://ssl.captcha.qq.com/TCaptcha.js']);
  f.installNt(); f.scripts[1]!.onload!(); expect(f.shows()).toBe(1);
  expect(f.messages).toHaveLength(0);
  const failed = fixture(); failed.scripts[0]!.onerror!(); failed.scripts[1]!.onerror!();
  expect(failed.scripts).toHaveLength(2); expect(failed.shows()).toBe(0); expect(failed.messages).toHaveLength(0);
  expect(failed.status.textContent).toContain('未能加载');
});

test('error and terror callbacks never submit a login action', () => {
  const f = fixture(); f.installNt(); f.scripts[0]!.onload!(); const callback = f.frames[0]!.callback;
  const invalid: (CaptchaResult | null)[] = [null,
    { ret: 1, ticket: 'fixture-ticket', randstr: 'fixture-random' },
    { ret: '0', ticket: 'fixture-ticket', randstr: 'fixture-random' },
    { ret: 0, errorCode: 1001, ticket: 'fixture-ticket', randstr: 'fixture-random' },
    { ret: 0, ticket: 'terror_1001_appid_time', randstr: 'fixture-random' },
    { ret: 0, ticket: 'TERROR_1001_appid_time', randstr: 'fixture-random' },
    { ret: 0, ticket: '', randstr: 'fixture-random' },
    { ret: 0, ticket: 'fixture-ticket', randstr: '' },
    { ret: 0, ticket: 'fixture-ticket' },
    { ret: 0, ticket: 'bad\nticket', randstr: 'fixture-random' },
    { ret: 0, ticket: 'fixture-ticket', randstr: 'bad\nrandom' },
    { ret: 0, ticket: 'x'.repeat(2049), randstr: 'fixture-random' },
    { ret: 0, ticket: 'fixture-ticket', randstr: 'x'.repeat(2049) },
  ];
  for (const result of invalid) { callback(result); expect(f.messages).toHaveLength(0); }
  callback({ ret: 0, errorCode: 0, ticket: 'fixture-ticket', randstr: 'fixture-random' });
  expect(f.messages).toHaveLength(1);
});

test('legacy capInit retains the issued query and capcd with the same guarded completion channel', () => {
  const search = '?aid=16&uin=12345&sid=legacy-session&cap_cd=original%2Bvalue';
  const f = fixture('https://ssl.captcha.qq.com/template/wireless_mqq_captcha.html' + search);
  expect(f.scripts[0]!.src).toBe('https://ssl.captcha.qq.com/template/TCapIframeApi.js' + search);
  f.installLegacy(); f.scripts[0]!.onload!(); expect(f.legacy).toHaveLength(1);
  expect(f.legacy[0]!.element).toBe(f.element); expect(f.legacy[0]!.options.showHeader).toBe(true);
  expect(f.legacy[0]!.options.capcd).toBe('original%2Bvalue');
  f.legacy[0]!.options.callback({ ret: 0, ticket: 'fixture-ticket', randstr: 'fixture-random', sid: 'wrong-result-sid' });
  expect(f.messages).toEqual([{ target: origin, data: { type: 'lotus.icqq.captcha', nonce, ticket: 'fixture-ticket', randstr: 'fixture-random', sid: 'legacy-session' } }]);
  expect(f.frames).toHaveLength(0);
});

test('unrecognized NT routes do not load any third-party script', () => {
  const f = fixture('https://ti.qq.com/safe/tools/captcha/unrecognized?uin=12345&sid=session');
  expect(f.scripts).toHaveLength(0); expect(f.messages).toHaveLength(0); expect(f.shows()).toBe(0);
  expect(f.status.textContent).toBe('验证参数已失效。');
});
