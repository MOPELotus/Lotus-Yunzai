import type {QqBotGuildMuteOptions} from "../adapters/qqbot/index.ts";
import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfileStore } from '../packages/account/index.ts';
import { issueScopedBusinessIdentity } from '../lib/scoped-business-identity.ts';
import { protocolConversationKey, type ProtocolIncomingMessage } from '../lib/adapters/optional-protocol.ts';
import { createQqBotGuildSchedule, normalizeQqBotGuildMuteCron } from '../lib/adapters/qqbot-guild-schedule.ts';
import type { ProtocolBusinessSubscription } from '../lib/protocol-business-tasks.ts';
import type { MessageFallbackContext } from '../lib/commands.ts';
import { lockFile } from '../lib/file-lock.ts';

test('guild mute cron uses Shanghai and bounds scheduling to one invocation per minute',()=>{
 expect(normalizeQqBotGuildMuteCron('20:00')).toBe('0 0 20 * * *');
 expect(normalizeQqBotGuildMuteCron('23：59')).toBe('0 59 23 * * *');
 expect(normalizeQqBotGuildMuteCron('0 0 4 * * ?')).toBe('0 0 4 * * ?');
 for(const text of ['24:00','12:60','* * * * * *','0,30 * * * * *','0 70 4 * * *','0 0 4 * * * bogus'])expect(normalizeQqBotGuildMuteCron(text)).toBeUndefined();
});
async function fixture(run:(f:Awaited<ReturnType<typeof setup>>)=>Promise<void>){const f=await setup();try{await run(f);}finally{f.module.close();await rm(f.root,{recursive:true,force:true});}}
async function setup(){
 const root=await mkdtemp(join(tmpdir(),'lotus-guild-schedule-')),principal='a'.repeat(64),owner=`qqbot_${principal}`;
 const controller=new AbortController();let now=Date.parse('2026-12-10T11:59:00Z'),allowed=true,permission=true,writes=0,checks=0;
 let result:'ok'|'unknown'|'rejected'='ok',subscribe=true,owned=true;
 const incoming:ProtocolIncomingMessage={scope:{adapter:'qqbot',platform:'qq',instance:'fixture',account:'fixture-bot'},conversation:{kind:'channel',id:'channel',parentId:'guild',transportKind:'guild'},actor:'operator',messageId:'command',parts:[]};
 const scope=issueScopedBusinessIdentity({realmKey:'b'.repeat(64),principal,authRevision:'fixture-auth',protocolActor:incoming.actor,conversationKey:protocolConversationKey(incoming),store:createProfileStore(join(root,'profiles'),{scopedOwner:owner}),storageOwnerKey:owner,dataRoot:root,current:()=>true,signal:controller.signal,permissions:['host-maintenance']});
 const tasks=new Map<string,ProtocolBusinessSubscription>(),notices:string[]=[];
 const options={profileScope:scope,signal:controller.signal,lockFile,clock:()=>now,
   authorize:async()=>{checks++;return allowed;},issueGrant:async(_message:ProtocolIncomingMessage,operation:QqBotGuildMuteOptions)=>({scope:{adapter:'qqbot' as const,platform:'qq' as const,instance:'fixture',account:'fixture-bot'},conversation:{kind:'channel' as const,transportKind:'guild' as const,parentId:'guild',id:'channel'},actor:incoming.actor,...operation,nonce:'fixture-nonce',token:'fixture-token'}),
   executeGrant:async()=>{checks++;if(!permission)return {status:'rejected' as const};writes++;return result==='ok'?{status:'ok' as const,data:{}}:{status:result};}};
 const module=createQqBotGuildSchedule(options);
 const context:MessageFallbackContext={profileOwner:scope,protocolMessage:incoming,message_type:'group',isMaster:false,isBotMaster:()=>false,normalizedMessage:'',reply:()=>true,
  protocolDelivery:{available:true,subscribe:async task=>{if(subscribe)tasks.set(task.key,task);return subscribe;},unsubscribe:async key=>{tasks.delete(key);return true;},describe:async key=>tasks.has(key)?{kind:'channel' as const,owned}:undefined}};
 const dispatch=(text:string,ctx=context)=>module.dispatch(text,{...ctx,normalizedMessage:text});
 const confirm=async(text:string)=>{const reply=await dispatch(text);expect(reply).toContain('#确认频道定时');const token=/#确认频道定时 ([a-f0-9]{12})/u.exec(reply!)![1];return dispatch(`#确认频道定时 ${token}`);};
 const worker=async(task=tasks.get('guild-mute:on')!,instance=module)=>instance.worker({payload:task.payload,signal:controller.signal,notify:async reply=>{notices.push(String(reply));return {status:'accepted'};}});
 return {root,scope,controller,module,context,incoming,tasks,notices,options,dispatch,confirm,worker,setNow:(value:string)=>{now=Date.parse(value);},setAllowed:(value:boolean)=>{allowed=value;},setPermission:(value:boolean)=>{permission=value;},setResult:(value:typeof result)=>{result=value;},setSubscribe:(value:boolean)=>{subscribe=value;},setOwned:(value:boolean)=>{owned=value;},counts:()=>({writes,checks})};
}
test('guild task changes need fresh explicit confirmation and durable subscription; cancellation is confirmed too',()=>fixture(async f=>{
 const prompt=await f.dispatch('#设置定时禁言 20:00');expect(prompt).toContain('确认频道定时');expect(f.tasks.size).toBe(0);
 expect(await f.dispatch('#确认频道定时 000000000000')).toContain('失效');
 expect(await f.confirm('#设置定时禁言 20:00')).toContain('已启用');
 const task=f.tasks.get('guild-mute:on')!;expect(task.scope).toBe('guild-singleton');expect(task.type).toBe('qqbot.guild-mute-schedule');
 expect(await f.dispatch('#定时禁言任务')).toContain('0 0 20 * * *');
 expect(f.counts().writes).toBe(0);
 await f.dispatch('#取消定时禁言');expect(f.tasks.size).toBe(1);
 expect(await f.confirm('#取消定时禁言')).toContain('已取消');expect(f.tasks.size).toBe(0);
 f.setSubscribe(false);expect(await f.confirm('#设置定时解禁 21:00')).toContain('未启用');
 expect(await f.dispatch('#定时禁言任务')).toContain('暂无');
}));
test('Shanghai due occurrence claims once before writing, including concurrent ticks and process restart',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');
 f.setNow('2026-12-10T12:00:15Z');await Promise.all([f.worker(),f.worker()]);expect(f.counts().writes).toBe(1);
 const restarted=createQqBotGuildSchedule(f.options);try{await f.worker(undefined,restarted);expect(f.counts().writes).toBe(1);}finally{restarted.close();}
 f.setNow('2026-12-11T12:00:15Z');await f.worker();expect(f.counts().writes).toBe(2);
 f.setNow('2026-12-10T12:00:15Z');await f.worker();expect(f.counts().writes).toBe(2);
}));
test('unknown writes and permission revocation remain claimed and never replay after restart',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');f.setNow('2026-12-10T12:00:15Z');f.setResult('unknown');await f.worker();
 expect(f.counts().writes).toBe(1);expect(f.notices[0]).toContain('不会自动重复');
 const restarted=createQqBotGuildSchedule(f.options);try{await f.worker(undefined,restarted);expect(f.counts().writes).toBe(1);}finally{restarted.close();}
 f.setNow('2026-12-11T12:00:15Z');f.setPermission(false);await f.worker();expect(f.counts().writes).toBe(1);
 f.setPermission(true);await f.worker();expect(f.counts().writes).toBe(1);
}));
test('QQ groups, forged actors, lost operator permission, stale confirmations and scope revocation never schedule',()=>fixture(async f=>{
 const group={...f.incoming,conversation:{kind:'group' as const,id:'group',transportKind:'group'}};
 expect(await f.dispatch('#设置定时禁言 20:00',{...f.context,protocolMessage:group})).toContain('普通 QQ 群未接入');
 expect(await f.dispatch('#设置定时禁言 20:00',{...f.context,protocolMessage:{...f.incoming,actor:'attacker'}})).toContain('当前已授权');
 f.setAllowed(false);expect(await f.dispatch('#设置定时禁言 20:00')).toContain('未能确认');f.setAllowed(true);
 const prompt=await f.dispatch('#设置定时禁言 20:00');const token=/#确认频道定时 ([a-f0-9]{12})/u.exec(prompt!)![1];
 f.setNow('2026-12-10T12:02:00Z');expect(await f.dispatch(`#确认频道定时 ${token}`)).toContain('失效');
 expect(f.tasks.size).toBe(0);expect(f.counts().writes).toBe(0);f.controller.abort();
 expect(await f.dispatch('#设置定时禁言 20:00')).toContain('当前已授权');
}));
test('default catchup skips missed old intervals and never executes before task registration',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');f.setNow('2026-12-10T12:05:00Z');await f.worker();expect(f.counts().writes).toBe(0);
 f.setNow('2026-12-10T11:58:59Z');await f.worker();expect(f.counts().writes).toBe(0);
}));

test('tampered grant bindings are refused before journal claim and do not poison the valid occurrence',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');f.setNow('2026-12-10T12:00:15Z');
 const task=f.tasks.get('guild-mute:on')!,original=task.payload as {grant:Record<string,unknown>};
 for(const override of [{actor:'attacker'},{seconds:0},{authority:'another-generation'},{conversation:undefined}]){
  await f.worker({...task,payload:{...original,grant:{...original.grant,...override}}});
 }
 expect(f.counts().writes).toBe(0);await f.worker();expect(f.counts().writes).toBe(1);
}));
test('failed schedule replacement retains the previous active business record',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');f.setSubscribe(false);
 expect(await f.confirm('#设置定时禁言 21:00')).toContain('未启用');
 expect(await f.dispatch('#定时禁言任务')).toContain('0 0 20 * * *');
 f.setNow('2026-12-10T12:00:15Z');await f.worker();expect(f.counts().writes).toBe(1);
}));
test('explicit bounded catchup runs only the most recent missed occurrence once',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');f.setNow('2026-12-10T12:05:00Z');
 const catchup=createQqBotGuildSchedule({...f.options,catchUpMs:10*60_000});
 try{await f.worker(undefined,catchup);await f.worker(undefined,catchup);expect(f.counts().writes).toBe(1);}finally{catchup.close();}
}));

test('listing trusts current guild ownership and never presents stale private records after takeover or cancellation',()=>fixture(async f=>{
 await f.confirm('#设置定时禁言 20:00');
 expect(await f.dispatch('#定时禁言任务')).toContain('每次 24 小时');
 f.setOwned(false);const replaced=await f.dispatch('#定时禁言任务');
 expect(replaced).toContain('其他已授权会话');expect(replaced).not.toContain('0 0 20');
 f.tasks.delete('guild-mute:on');expect(await f.dispatch('#定时禁言任务')).toContain('暂无');
 expect(f.counts().writes).toBe(0);
}));
