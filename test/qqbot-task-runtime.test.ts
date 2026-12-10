import {test,expect} from 'bun:test';
import {mkdtemp,rm,readdir,stat,chmod,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createQqBotTaskRuntime} from '../lib/adapters/qqbot-task-runtime.ts';
import {issueScopedBusinessIdentity} from '../lib/scoped-business-identity.ts';
import {createProfileStore} from '../packages/account/index.ts';
import {protocolConversationKey,type ProtocolIncomingMessage} from '../lib/adapters/optional-protocol.ts';
const origin:ProtocolIncomingMessage={scope:{adapter:'qqbot',instance:'main',account:'app',platform:'qq'},conversation:{kind:'private',transportKind:'c2c',id:'actor'},actor:'actor',messageId:'m',parts:[]};
async function fixture(){const root=await mkdtemp(join(tmpdir(),'qqbot-tasks-'));let epoch='initial',clock=1000,writes=0,runs=0;const lifecycle=new AbortController();
 const scope=()=>issueScopedBusinessIdentity({realmKey:'a'.repeat(64),principal:'b'.repeat(64),conversationKey:protocolConversationKey(origin),authRevision:epoch,protocolActor:origin.actor,store:createProfileStore(join(root,'profiles')),dataRoot:root,storageOwnerKey:'qqbot_'+'b'.repeat(64),current:()=>true,signal:lifecycle.signal});
 const options={directory:join(root,'tasks'),signal:lifecycle.signal,clock:()=>clock,resolveScope:async()=>scope(),worker:()=>async({notify}:any)=>{runs++;await notify('message');},send:async()=>{writes++;return{status:'unknown' as const};}};
 return{root,lifecycle,scope,options,advance(){clock+=60000;},setEpoch(v:string){epoch=v;},counts:()=>({writes,runs}),close:async()=>{lifecycle.abort();await rm(root,{recursive:true,force:true});}};
}
test('explicit subscription persists private target, survives restart, and runs once per due interval without delivery retry',async()=>{const f=await fixture();let runtime=createQqBotTaskRuntime(f.options);
 try{await runtime.ready;await runtime.tick();expect(f.counts()).toEqual({writes:0,runs:0});const target={scope:origin.scope,conversation:origin.conversation,token:'x'.repeat(43)};
 const delivery=runtime.bind(origin,f.scope(),{createProactiveTarget:()=>target});expect(await delivery.subscribe({key:'reminder',type:'zzz-reminder',intervalMs:60000,payload:{profileId:1}})).toBe(true);
 const names=await readdir(f.options.directory);expect(names).toHaveLength(1);expect((await stat(join(f.options.directory,names[0]!))).mode&0o077).toBe(0);
 await runtime.close();runtime=createQqBotTaskRuntime(f.options);await runtime.ready;f.advance();await Promise.all([runtime.tick(),runtime.tick()]);expect(f.counts()).toEqual({writes:1,runs:1});await runtime.tick();expect(f.counts()).toEqual({writes:1,runs:1});
 expect(await runtime.bind(origin,f.scope(),{}).unsubscribe('reminder')).toBe(true);f.advance();await runtime.tick();expect(f.counts().writes).toBe(1);
 }finally{await runtime.close();await f.close();}});
test('restored subscription cannot revive after association generation changes, and invalid targets or tasks never register',async()=>{const f=await fixture();let runtime=createQqBotTaskRuntime(f.options);
 try{await runtime.ready;const delivery=runtime.bind(origin,f.scope(),{createProactiveTarget:()=>({scope:origin.scope,conversation:origin.conversation,token:'x'.repeat(43)})});
 expect(await delivery.subscribe({key:'../bad',type:'t',intervalMs:60000,payload:{}})).toBe(false);expect(await delivery.subscribe({key:'ok',type:'t',intervalMs:10,payload:{}})).toBe(false);
 expect(await runtime.bind(origin,f.scope(),{createProactiveTarget:()=>({scope:origin.scope,conversation:{...origin.conversation,id:'other'},token:'x'.repeat(43)})}).subscribe({key:'ok',type:'t',intervalMs:60000,payload:{}})).toBe(false);
 expect(await delivery.subscribe({key:'ok',type:'t',intervalMs:60000,payload:{}})).toBe(true);await runtime.close();f.setEpoch('rebound');runtime=createQqBotTaskRuntime(f.options);await runtime.ready;f.advance();await runtime.tick();expect(f.counts().writes).toBe(0);expect(await readdir(f.options.directory)).toEqual([]);
 }finally{await runtime.close();await f.close();}});
test('closing a running task cancels its delivery capability and stops further polling',async()=>{const f=await fixture();let started!:()=>void;const begin=new Promise<void>(r=>started=r);let result:unknown;
 const runtime=createQqBotTaskRuntime({...f.options,worker:()=>async({signal,notify})=>{started();await new Promise<void>(r=>{signal.addEventListener('abort',()=>r(),{once:true});if(signal.aborted)r();});result=await notify('late');}});
 try{await runtime.ready;expect(await runtime.bind(origin,f.scope(),{createProactiveTarget:()=>({scope:origin.scope,conversation:origin.conversation,token:'x'.repeat(43)})}).subscribe({key:'closing',type:'worker',intervalMs:60000,payload:{}})).toBe(true);f.advance();const pending=runtime.tick();await begin;await runtime.close();await pending;expect(result).toEqual({status:'rejected'});await runtime.tick();expect(f.counts().writes).toBe(0);}finally{await runtime.close();await f.close();}});
test('principal subscription moves one destination, cancels former worker and survives restart without duplicates',async()=>{
 const root=await mkdtemp(join(tmpdir(),'qqbot-task-move-'));const lifecycle=new AbortController();let clock=0;let block=true;let began!:()=>void;const started=new Promise<void>(r=>began=r);const delivered:string[]=[];let oldResult:unknown;
 const group={...origin,conversation:{kind:'group' as const,transportKind:'group',id:'group'},actor:'group-actor'};
 const scopes=(o:ProtocolIncomingMessage)=>issueScopedBusinessIdentity({realmKey:'a'.repeat(64),principal:'b'.repeat(64),conversationKey:protocolConversationKey(o),authRevision:o.conversation.id==='group'?'group-generation':'private',protocolActor:o.actor,store:createProfileStore(join(root,'profiles')),dataRoot:root,storageOwnerKey:'qqbot_'+'b'.repeat(64),current:()=>true,signal:lifecycle.signal});
 const options={directory:join(root,'tasks'),signal:lifecycle.signal,clock:()=>clock,resolveScope:async(o:ProtocolIncomingMessage)=>scopes(o),worker:()=>async({signal,notify}:any)=>{if(block){began();await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));oldResult=await notify('old');}else await notify('new');},send:async(target:any)=>{delivered.push(target.conversation.id);return{status:'accepted' as const};}};
 let runtime=createQqBotTaskRuntime(options);
 const binding=(o:ProtocolIncomingMessage)=>runtime.bind(o,scopes(o),{createProactiveTarget:()=>({scope:o.scope,conversation:o.conversation,token:'x'.repeat(43)})});
 const task={key:'common-checkin',scope:'principal' as const,type:'checkin',intervalMs:60000,payload:{}};
 try{
  await runtime.ready;expect(await binding(origin).subscribe(task)).toBe(true);clock+=60000;const pending=runtime.tick();await started;
  expect(await binding(group).subscribe(task)).toBe(true);expect(await binding(origin).describe!(task.key,'principal')).toEqual({kind:'group',owned:false});await pending;expect(oldResult).toEqual({status:'rejected'});expect(delivered).toEqual([]);expect(await readdir(options.directory)).toHaveLength(1);
  block=false;await runtime.close();runtime=createQqBotTaskRuntime(options);await runtime.ready;clock+=60000;await runtime.tick();expect(delivered).toEqual(['group']);
  expect(await binding(origin).unsubscribe(task.key,'principal')).toBe(true);clock+=60000;await runtime.tick();expect(delivered).toEqual(['group']);expect(await readdir(options.directory)).toHaveLength(0);
 }finally{await runtime.close();lifecycle.abort();await rm(root,{recursive:true,force:true});}
});

test('a branded capability cannot subscribe on behalf of a different actor in the same conversation',async()=>{const f=await fixture();const runtime=createQqBotTaskRuntime(f.options);try{await runtime.ready;const impostor={...origin,actor:'other'};const delivery=runtime.bind(impostor,f.scope(),{createProactiveTarget:()=>({scope:origin.scope,conversation:origin.conversation,token:'x'.repeat(43)})});expect(delivery.available).toBe(false);expect(await delivery.subscribe({key:'no',type:'no',intervalMs:60000,payload:{}})).toBe(false);expect(await readdir(f.options.directory)).toEqual([]);}finally{await runtime.close();await f.close();}});
test.each([{kind:'group',transportKind:'group',id:'group'},{kind:'channel',transportKind:'guild',id:'channel',parentId:'guild'}] as const)('conversation singleton keeps one owner, unknown seals and safe restart: %p',async(conversation)=>{
 const root=await mkdtemp(join(tmpdir(),'qqbot-singleton-')),lifecycle=new AbortController();let clock=0,writes=0,permission:boolean|'unknown'=true;const executed:string[]=[];const origins:ProtocolIncomingMessage[]=[];
 const group={...origin,conversation};const second={...group,actor:'operator-two'};
 const scope=(o:ProtocolIncomingMessage)=>{const principal=(o.actor===origin.actor?'a':'b').repeat(64);return issueScopedBusinessIdentity({realmKey:'c'.repeat(64),principal,protocolActor:o.actor,conversationKey:protocolConversationKey(o),authRevision:'epoch',store:createProfileStore(join(root,principal)),dataRoot:join(root,principal),storageOwnerKey:`qqbot_${principal}`,current:()=>true,signal:lifecycle.signal,permissions:['game-settings']});};
 const options={directory:join(root,'tasks'),signal:lifecycle.signal,clock:()=>clock,resolveScope:async(o:ProtocolIncomingMessage)=>scope(o),authorizeConversationTask:async()=>permission,worker:(s:ReturnType<typeof scope>)=>async({notify}:any)=>{executed.push(s.protocolActor);await notify('same community news');},send:async(_target:any,_message:any,_signal:any,descriptor:ProtocolIncomingMessage)=>{origins.push(descriptor);writes++;return{status:'unknown' as const};}};
 let runtime=createQqBotTaskRuntime(options);const bind=(o:ProtocolIncomingMessage)=>runtime.bind(o,scope(o),{createProactiveTarget:()=>({scope:o.scope,conversation:o.conversation,token:'x'.repeat(43)})});
 const task={key:'community',type:'planet.community-reminder',scope:'conversation-singleton' as const,intervalMs:60000,payload:{}};
 try{
  await runtime.ready;expect(await bind({...group,conversation:{kind:'private',transportKind:'dm',id:'dm',parentId:'guild'}}).subscribe(task)).toBe(false);expect(await bind({...group,conversation:{kind:'private',transportKind:'c2c',id:'user'}}).subscribe(task)).toBe(false);expect(await bind(group).subscribe(task)).toBe(true);clock+=60000;await runtime.tick();expect(writes).toBe(1);expect(origins).toEqual([{...group,messageId:'subscription-origin',parts:[]}]);expect(JSON.stringify(origins)).not.toContain('same community news');
  expect(await bind(second).subscribe(task)).toBe(true);expect(await readdir(options.directory)).toHaveLength(1);clock+=60000;await runtime.tick();expect(executed).toEqual([origin.actor,'operator-two']);expect(writes).toBe(1);
  await runtime.close();permission='unknown';runtime=createQqBotTaskRuntime(options);await runtime.ready;clock+=60000;await runtime.tick();expect(await readdir(options.directory)).toHaveLength(1);expect(executed).toHaveLength(2);
  permission=true;await runtime.tick();expect(executed).toHaveLength(3);expect(writes).toBe(1);
  permission=false;clock+=60000;await runtime.tick();expect(await readdir(options.directory)).toHaveLength(0);expect(await bind(group).subscribe(task)).toBe(false);
 }finally{await runtime.close();lifecycle.abort();await rm(root,{recursive:true,force:true});}
});

test('failed atomic subscription replacement preserves committed target and resumes its previous schedule',async()=>{
 const f=await fixture();const runtime=createQqBotTaskRuntime(f.options);const target={scope:origin.scope,conversation:origin.conversation,token:'x'.repeat(43)};
 try{await runtime.ready;const delivery=runtime.bind(origin,f.scope(),{createProactiveTarget:()=>target});const task={key:'stable',type:'worker',intervalMs:60000,payload:{version:'committed'}};expect(await delivery.subscribe(task)).toBe(true);const [file]=await readdir(f.options.directory);const before=await readFile(join(f.options.directory,file!),'utf8');await chmod(f.options.directory,0o777);expect(await delivery.subscribe({...task,payload:{version:'uncommitted'}})).toBe(false);await chmod(f.options.directory,0o700);expect(await readFile(join(f.options.directory,file!),'utf8')).toBe(before);f.advance();await runtime.tick();expect(f.counts()).toEqual({writes:1,runs:1});expect(JSON.parse(await readFile(join(f.options.directory,file!),'utf8')).payload).toEqual({version:'committed'});}finally{await chmod(f.options.directory,0o700).catch(()=>{});await runtime.close();await f.close();}
});
test('guild singleton spans channels while isolating guilds, ownership, restart and unknown delivery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'qqbot-guild-singleton-')),lifecycle=new AbortController();let clock=0,writes=0;const delivered:string[]=[];
 const channel=(id:string,guild='guild',actor=origin.actor):ProtocolIncomingMessage=>({...origin,conversation:{kind:'channel',transportKind:'guild',id,parentId:guild},actor});
 const scope=(o:ProtocolIncomingMessage)=>{const principal=(o.actor===origin.actor?'a':'b').repeat(64);return issueScopedBusinessIdentity({realmKey:'c'.repeat(64),principal,protocolActor:o.actor,conversationKey:protocolConversationKey(o),authRevision:'epoch',store:createProfileStore(join(root,principal)),dataRoot:join(root,principal),storageOwnerKey:`qqbot_${principal}`,current:()=>true,signal:lifecycle.signal,permissions:['game-settings']});};
 const options={directory:join(root,'tasks'),signal:lifecycle.signal,clock:()=>clock,resolveScope:async(o:ProtocolIncomingMessage)=>scope(o),authorizeConversationTask:async()=>true,worker:()=>async({notify}:any)=>{await notify('scheduled guild operation');},send:async(target:any)=>{writes++;delivered.push(target.conversation.id);return{status:'unknown' as const};}};
 let runtime=createQqBotTaskRuntime(options);const bind=(o:ProtocolIncomingMessage)=>runtime.bind(o,scope(o),{createProactiveTarget:()=>({scope:o.scope,conversation:o.conversation,token:'x'.repeat(43)})});
 const task={key:'guild-schedule',type:'guild.mute-schedule',scope:'guild-singleton' as const,intervalMs:60000,payload:{}};const a=channel('a'),b=channel('b'),other=channel('other','guild-two');
 try{
  await runtime.ready;expect(await bind({...a,conversation:{kind:'group',transportKind:'group',id:'fake'}}).subscribe(task)).toBe(false);
  expect(await bind(a).subscribe(task)).toBe(true);clock+=60000;await runtime.tick();expect(writes).toBe(1);expect(await bind(a).describe!(task.key,task.scope,task.type)).toEqual({kind:'channel',owned:true});
  expect(await bind(b).subscribe(task)).toBe(true);expect(await readdir(options.directory)).toHaveLength(1);expect(await bind(a).describe!(task.key,task.scope,task.type)).toEqual({kind:'channel',owned:false});expect(await bind(b).describe!(task.key,task.scope,task.type)).toEqual({kind:'channel',owned:true});clock+=60000;await runtime.tick();expect(writes).toBe(1);
  expect(await bind(other).subscribe(task)).toBe(true);expect(await readdir(options.directory)).toHaveLength(2);await runtime.close();runtime=createQqBotTaskRuntime(options);await runtime.ready;clock+=60000;await runtime.tick();expect(writes).toBe(2);expect(delivered).toEqual(['a','other']);
  expect(await bind(a).unsubscribe(task.key,task.scope,task.type)).toBe(true);expect(await bind(b).describe!(task.key,task.scope,task.type)).toBeUndefined();expect(await readdir(options.directory)).toHaveLength(1);
 }finally{await runtime.close();lifecycle.abort();await rm(root,{recursive:true,force:true});}
});
