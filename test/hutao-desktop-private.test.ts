import {test,expect} from 'bun:test';
import {containsHutaoDesktopCommand,hasHutaoDesktopSecret,hasOAuthCallbackInput,isHutaoDesktopCallbackInput} from '../lib/hutao-desktop-private.ts';
import {sanitizeRuntimeLog} from '../lib/runtime-logs.ts';
test('OAuth callbacks and malformed Hutao callback commands are classified without exposing state or code',()=>{
 for(const input of ['#原神胡桃云回调 bad-token',' ＃ 原神 胡桃云 回调 malformed','https://registered.example/callback?code=fixture-code&state=fixture-state','https://registered.example/#code=fixture-code&state=fixture-state',
  'lotus-fixture://oauth/callback?code=fixture-code&state=fixture-state',
  'cn.example.lotus:/callback?code=fixture-code&state=fixture-state',
  'http://127.0.0.1:49152/callback?code=fixture-code&state=fixture-state',
  'http://[::1]:49152/callback?code=fixture-code&state=fixture-state']){
  expect(hasHutaoDesktopSecret(input)).toBe(true);const clean=sanitizeRuntimeLog(input);expect(clean).not.toContain('fixture-code');expect(clean).not.toContain('fixture-state');expect(clean).not.toContain('bad-token');expect(clean).not.toContain('malformed');
 }
 expect(isHutaoDesktopCallbackInput('#原神胡桃云回调 garbage')).toBe(true);
 expect(hasOAuthCallbackInput('https://news.example/?state=published')).toBe(false);
 expect(hasOAuthCallbackInput('lotus-fixture://ordinary/path?state=published')).toBe(false);
 expect(hasHutaoDesktopSecret('#原神充值记录')).toBe(false);
});
test('all Hutao actions are barred from outer delegated commands while ordinary queries remain unaffected',()=>{
 for(const action of ['授权','上传','下载','退出','回调'])expect(containsHutaoDesktopCommand('#代操作 123 #原神胡桃云'+action)).toBe(true);
 expect(containsHutaoDesktopCommand('#代操作 123 #原神面板')).toBe(false);
});
