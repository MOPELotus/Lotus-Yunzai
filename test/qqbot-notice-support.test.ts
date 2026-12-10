import { expect, test } from 'bun:test';
import { qqBotNoticeSupports } from '../lib/adapters/qqbot-notice-support.ts';
import type { ProtocolIncomingMessage } from '../lib/adapters/optional-protocol.ts';
const source: ProtocolIncomingMessage = { scope: { adapter: 'qqbot', platform: 'qq', instance: 'main', account: 'app' }, conversation: { kind: 'group', transportKind: 'group', id: 'room' }, actor: 'actor', messageId: 'trigger', parts: [] };
test('notification availability follows the actual instance and enabled event subscriptions', () => {
 const config = { instance: 'main', appId: 'app', groupAndPrivate: true, guild: false, noticeGroups: ['group-members','guild-members'] };
 expect(qqBotNoticeSupports(config,source,'welcome')).toBe(true);
 expect(qqBotNoticeSupports(config,source,'request')).toBe(true);
 expect(qqBotNoticeSupports(config,source,'admin')).toBe(false);
 expect(qqBotNoticeSupports(config,source,'friend')).toBe(false);
 expect(qqBotNoticeSupports({...config,noticeGroups:[]},source,'member')).toBe(false);
 expect(qqBotNoticeSupports(config,{...source,scope:{...source.scope,instance:'other'}},'welcome')).toBe(false);
 expect(qqBotNoticeSupports(config,{...source,scope:{...source.scope,account:'other'}},'welcome')).toBe(false);
 const channel = {...source,conversation:{kind:'channel' as const,transportKind:'guild',id:'channel',parentId:'guild'}};
 expect(qqBotNoticeSupports(config,channel,'welcome')).toBe(false);
 expect(qqBotNoticeSupports({...config,guild:true},channel,'welcome')).toBe(true);
});
