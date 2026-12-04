import { expect, test } from 'bun:test';
import { normalizeGameCommand } from '../lib/command-prefix.ts';
import { namedCheckinCommand } from '../lib/game-checkin-commands.ts';
import { isSystemHelpAlias } from '../plugins/system/help-command.ts';
import type { MessageEvent } from '../lib/messages.ts';
const normalize = (msg: string, game?: MessageEvent['game']) => normalizeGameCommand({msg,game} as MessageEvent).msg;
test('planet symbols route read commands and help without changing other game prefixes',()=>{
 for(const prefix of ['&','＆']) {
  expect(normalize(prefix+'菜谱 菌菇汤')).toBe('#星布谷地菜谱 菌菇汤');
  expect(normalize(prefix+'资料 档案2','sr')).toBe('#星布谷地资料 档案2');
  expect(isSystemHelpAlias(prefix+'帮助')).toBe(true);
  expect(isSystemHelpAlias(prefix+'社区帮助')).toBe(true);
 }
 expect(normalize('*面板')).toBe('#星铁面板');
 expect(normalize('%面板')).toBe('#绝区零面板');
 expect(normalize('#面板')).toBe('#面板');
 expect(normalize('p菜谱 菌菇汤')).toBe('p菜谱 菌菇汤');
});
test('planet game and community check-ins preserve requested profile and use their separate targets',()=>{
 for(const prefix of ['&','＆']){
  expect(namedCheckinCommand(normalize(prefix+'签到2'))).toEqual({profileId:2,target:{kind:'game',game:'planet'}});
  for(const name of ['社区','米游社','mys'])expect(namedCheckinCommand(normalize(prefix+name+'签到3'))).toEqual({profileId:3,target:{kind:'community',forum:'10'}});
  expect(normalize(prefix+'开启签到2')).toBe('#开启星布谷地签到2');
  expect(normalize(prefix+'关闭游戏签到')).toBe('#关闭星布谷地游戏签到');
 }
 expect(namedCheckinCommand(normalize('&签到9999'))).toBeUndefined();
});
