import { hasPublicMode, samePath } from "../private-path.ts";
import { createHash, randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from '../scoped-business-identity.ts';
import type { MessageReply } from '../messages.ts';
import type { ProtocolBusinessDelivery, ProtocolBusinessSubscription, ProtocolBusinessTaskHandler } from '../protocol-business-tasks.ts';
import { protocolConversationKey, type ProtocolIncomingMessage, type ProtocolReceipt } from './optional-protocol.ts';
export interface QqBotTaskTarget { readonly scope: ProtocolIncomingMessage['scope']; readonly conversation: ProtocolIncomingMessage['conversation']; readonly token: string }
export interface QqBotTaskSend { createProactiveTarget?(): QqBotTaskTarget | undefined }
interface Job extends ProtocolBusinessSubscription {
  version: 1; id: string; owner: string; principal: string; authRevision: string;
  origin: ProtocolIncomingMessage; target: QqBotTaskTarget; nextAt: number; deliveryClaims?: string[];
}
interface Running { job: Job; controller: AbortController; pending?: Promise<void> }
export interface QqBotTaskRuntimeOptions {
  readonly directory: string;
  readonly signal: AbortSignal;
  readonly resolveScope: (origin: ProtocolIncomingMessage, signal: AbortSignal) => Promise<ScopedBusinessIdentity | undefined>;
  readonly authorizeConversationTask?: (origin: ProtocolIncomingMessage, scope: ScopedBusinessIdentity, signal: AbortSignal, target: QqBotTaskTarget) => Promise<boolean | "unknown">;
  readonly worker: (scope: ScopedBusinessIdentity, type: string) => ProtocolBusinessTaskHandler | undefined | Promise<ProtocolBusinessTaskHandler | undefined>;
  readonly send: (target: QqBotTaskTarget, message: MessageReply, signal: AbortSignal, origin: ProtocolIncomingMessage) => Promise<ProtocolReceipt>;
  readonly clock?: () => number;
  readonly pollMs?: number;
  readonly onStatus?: (status: { id: string; stage: 'restore'|'scope'|'worker'|'delivery'|'persist'; status: string }) => void;
}
const keyPattern=/^[a-z][a-z0-9_.:-]{0,95}$/u;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision=(scope:ScopedBusinessIdentity)=>('authRevision' in scope && typeof scope.authRevision==='string')?scope.authRevision:undefined;
function validTask(task:ProtocolBusinessSubscription){
 return (task.scope===undefined||task.scope==="conversation"||task.scope==="principal"||task.scope==="conversation-singleton"||task.scope==="guild-singleton")&&keyPattern.test(task.key)&&keyPattern.test(task.type)&&Number.isSafeInteger(task.intervalMs)&&task.intervalMs>=60000&&task.intervalMs<=86400000;
}
function guildScope(origin:ProtocolIncomingMessage){return origin.conversation.kind==='channel'&&origin.conversation.transportKind==='guild'&&typeof origin.conversation.parentId==='string'&&origin.conversation.parentId.length>0;}
function descriptor(origin:ProtocolIncomingMessage):ProtocolIncomingMessage {
 return {scope:{...origin.scope},conversation:{...origin.conversation},actor:origin.actor,messageId:'subscription-origin',parts:[]};
}
function taskId(scope:ScopedBusinessIdentity,origin:ProtocolIncomingMessage,key:string,mode?:"conversation"|"principal"|"conversation-singleton"|"guild-singleton",type?:string){return hash(mode==="guild-singleton"?[scope.realmKey,origin.conversation.parentId,type,key]:mode==="conversation-singleton"?[scope.realmKey,protocolConversationKey(origin),type,key]:mode==="principal"?[scope.realmKey,scope.owner,scope.principal,"principal",key]:[scope.realmKey,scope.owner,protocolConversationKey(origin),origin.actor,key]);}
/** Only explicit subscriptions mint transport targets; private manifests are restored with fresh identity checks. */
export function createQqBotTaskRuntime(options:QqBotTaskRuntimeOptions){
 const directory=resolve(options.directory), jobs=new Map<string,Running>(), replacing=new Set<string>(), now=options.clock??Date.now;
 let mutation=Promise.resolve();
 function mutate<T>(action:()=>Promise<T>):Promise<T>{const run=mutation.then(action);mutation=run.then(()=>{},()=>{});return run;}
 let closed=false, timer:ReturnType<typeof setInterval>|undefined;
 const report=(id:string,stage:Parameters<NonNullable<QqBotTaskRuntimeOptions['onStatus']>>[0]['stage'],status:string)=>{try{options.onStatus?.({id,stage,status});}catch{}};
 async function ensure(){await mkdir(directory,{recursive:true,mode:0o700});const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink()||hasPublicMode(info)||!samePath(await realpath(directory), directory))throw Error('qqbot-task-directory');}
 async function persist(job:Job, guard:()=>boolean=()=>true){
  await ensure();const tmp=join(directory,'.'+randomUUID());let handle;
  try{handle=await open(tmp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);await handle.writeFile(JSON.stringify(job));await handle.sync();await handle.close();handle=undefined;
   if(closed||options.signal.aborted||!guard())throw Error('qqbot-task-stopped');renameSync(tmp,join(directory,job.id+'.json'));
  }finally{await handle?.close();await rm(tmp,{force:true}).catch(()=>{});}
 }
 async function remove(id:string){const old=jobs.get(id);if(old){old.controller.abort();jobs.delete(id);}await rm(join(directory,id+'.json'),{force:true});}
 function matches(scope:ScopedBusinessIdentity,job:Job){return (job.scope!=='guild-singleton'||guildScope(job.origin))&&matchesScopedBusinessIdentity(scope,job.origin)&&scope.owner===job.owner&&scope.principal===job.principal&&scope.conversationKey===protocolConversationKey(job.origin)&&revision(scope)===job.authRevision&&taskId(scope,job.origin,job.key,job.scope,job.type)===job.id;}
 async function singletonAllowed(origin:ProtocolIncomingMessage,scope:ScopedBusinessIdentity,signal:AbortSignal,target:QqBotTaskTarget):Promise<boolean|'unknown'>{
  if(signal.aborted)return 'unknown';
  if(!(origin.conversation.kind==='group'&&origin.conversation.transportKind==='group'||origin.conversation.kind==='channel'&&origin.conversation.transportKind==='guild')||!matchesScopedBusinessIdentity(scope,origin)||!scope.allows('game-settings')&&!scope.allows('host-maintenance'))return false;
  if(!options.authorizeConversationTask)return 'unknown';
  const result=await options.authorizeConversationTask(origin,scope,signal,target).catch(()=>'unknown' as const);
  return signal.aborted?'unknown':!scope.current()?false:result;
 }
 async function execute(entry:Running){
  const {job}=entry;const signal=AbortSignal.any([options.signal,entry.controller.signal]);
  try{
   const scope=await options.resolveScope(job.origin,signal);
   if(signal.aborted)return;
   if(!scope||!matches(scope,job)){report(job.id,'scope','revoked');if(jobs.get(job.id)===entry)await remove(job.id);return;}
   if((job.scope==='conversation-singleton'||job.scope==='guild-singleton')){const permission=await singletonAllowed(job.origin,scope,signal,job.target);if(permission==='unknown'){report(job.id,'scope','unavailable');return;}if(!permission){if(jobs.get(job.id)===entry)await remove(job.id);return;}}
   const active=AbortSignal.any([signal,scope.signal]);await scope.verify();
   const worker=await options.worker(scope,job.type);if(!worker){report(job.id,'worker','unavailable');return;}
   // Persist the next due time before any business write. A restart cannot immediately replay an uncertain run.
   job.nextAt=now()+job.intervalMs;await persist(job,()=>jobs.get(job.id)===entry&&!replacing.has(job.id)&&matches(scope,job)&&!active.aborted);
   if(active.aborted||!matches(scope,job)||replacing.has(job.id))return;
   await worker({payload:structuredClone(job.payload),signal:active,notify:async message=>{
    if(active.aborted||replacing.has(job.id)||!matches(scope,job)||jobs.get(job.id)!==entry)return{status:'rejected'};
    if((job.scope==='conversation-singleton'||job.scope==='guild-singleton')){
     const claimed=await mutate(async()=>{
      if(active.aborted||replacing.has(job.id)||jobs.get(job.id)!==entry||!matches(scope,job))return false;
      let proof:string;try{const raw=JSON.stringify(message);if(raw.length>16*1024*1024)return false;proof=hash([Math.floor(now()/86400000),raw]);}catch{return false;}
      if(job.deliveryClaims?.includes(proof))return false;
      job.deliveryClaims=[...(job.deliveryClaims??[]).slice(-127),proof];
      await persist(job,()=>!active.aborted&&jobs.get(job.id)===entry&&matches(scope,job));return true;
     });if(!claimed)return{status:'rejected'};
    }
    const receipt=await options.send(job.target,message,active,descriptor(job.origin)).catch(()=>({status:'unknown'} as const));report(job.id,'delivery',receipt.status);return receipt;
   }});
  }catch{if(!signal.aborted)report(job.id,'worker','failed');}
 }
 let ticking:Promise<void>|undefined;
 function tick():Promise<void>{
  if(closed||options.signal.aborted)return Promise.resolve();
  if(ticking)return ticking;
  ticking=(async()=>{
   const due=[...jobs.values()].filter(entry=>!entry.pending&&entry.job.nextAt<=now());let cursor=0;
   await Promise.all(Array.from({length:Math.min(3,due.length)},async()=>{
    for(;;){const entry=due[cursor++];if(!entry||closed||options.signal.aborted)return;
     if(jobs.get(entry.job.id)!==entry)continue;
     entry.pending=execute(entry).finally(()=>{entry.pending=undefined;});await entry.pending;
    }
   }));
  })().finally(()=>{ticking=undefined;});return ticking;
 }
 async function restore(){
  await ensure();const names=await readdir(directory);if(names.length>2048)throw Error('qqbot-task-limit');
  for(const name of names){if(closed||options.signal.aborted)return;if(!/^[a-f0-9]{64}\.json$/u.test(name))continue;let handle;
   try{const path=join(directory,name),before=process.platform==='win32'?await lstat(path):undefined;if(before&&(!before.isFile()||before.isSymbolicLink()||!samePath(await realpath(path),path)))throw Error();
    handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);const info=await handle.stat();if(!info.isFile()||hasPublicMode(info)||info.size>65536||(before&&(info.dev!==before.dev||info.ino!==before.ino)))throw Error();const job=JSON.parse(await handle.readFile('utf8')) as Job;
    if(job.version!==1||job.id!==name.slice(0,-5)||!validTask(job)||!job.authRevision||(job.deliveryClaims!==undefined&&(!Array.isArray(job.deliveryClaims)||job.deliveryClaims.length>128||!job.deliveryClaims.every(value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value))))||!Number.isFinite(job.nextAt)||!job.origin||job.origin.parts.length!==0||!job.target||job.target.token.length!==43||protocolConversationKey(job.target)!==protocolConversationKey(job.origin))throw Error();
    const scope=await options.resolveScope(job.origin,options.signal);if(options.signal.aborted||closed)return;if(!scope||!matches(scope,job)){await remove(job.id);continue;}if((job.scope==='conversation-singleton'||job.scope==='guild-singleton')&&await singletonAllowed(job.origin,scope,options.signal,job.target)===false){await remove(job.id);continue;}if(!closed&&!options.signal.aborted)jobs.set(job.id,{job,controller:new AbortController()});
   }catch{report(name.slice(0,-5),'restore','invalid');}finally{await handle?.close();}
  }
 }
 const ready=restore().then(()=>{if(!closed&&!options.signal.aborted)timer=setInterval(()=>void tick(),options.pollMs??15000).unref();});
 ready.catch(()=>report('runtime','restore','failed'));
 const close=async()=>{if(closed)return;closed=true;if(timer)clearInterval(timer);for(const entry of jobs.values())entry.controller.abort();await Promise.allSettled([...jobs.values()].flatMap(entry=>entry.pending?[entry.pending]:[]));jobs.clear();};
 options.signal.addEventListener('abort',()=>void close(),{once:true});
 return {ready,tick,close,bind(origin:ProtocolIncomingMessage,scope:ScopedBusinessIdentity,send:QqBotTaskSend):ProtocolBusinessDelivery{
  const allowed=()=>!closed&&!options.signal.aborted&&matchesScopedBusinessIdentity(scope,origin)&&!!revision(scope);
  return Object.freeze({get available(){return allowed()&&typeof send.createProactiveTarget==='function';},
   async subscribe(task:ProtocolBusinessSubscription){return mutate(async()=>{
    await ready;if(!allowed()||!validTask(task))return false;
    let payload:unknown;try{const raw=JSON.stringify(task.payload);if(!raw||raw.length>16384)return false;payload=JSON.parse(raw);}catch{return false;}
    const target=send.createProactiveTarget?.();if(!target||target.token.length!==43||protocolConversationKey(target)!==protocolConversationKey(origin))return false;
    if(task.scope==='guild-singleton'&&!guildScope(origin))return false;
    if((task.scope==='conversation-singleton'||task.scope==='guild-singleton')&&await singletonAllowed(origin,scope,options.signal,target)!==true)return false;
    const id=taskId(scope,origin,task.key,task.scope,task.type);if(!jobs.has(id)&&jobs.size>=1024)return false;
    const previousEntry=jobs.get(id),previous=previousEntry?.job;
    if((task.scope==='conversation-singleton'||task.scope==='guild-singleton')&&previous){
     const oldScope=await options.resolveScope(previous.origin,options.signal);
     // A live previous owner must independently pass the same current server-role proof.
     if(oldScope&&matches(oldScope,previous)&&await singletonAllowed(previous.origin,oldScope,options.signal,previous.target)==='unknown')return false;
    }
    const job:Job={...task,payload,version:1,id,owner:scope.owner,principal:scope.principal,authRevision:revision(scope)!,origin:descriptor(origin),target:structuredClone(target),nextAt:Math.max(now()+task.intervalMs,previous?.nextAt??0),...((task.scope==='conversation-singleton'||task.scope==='guild-singleton')&&{deliveryClaims:[...(previous?.deliveryClaims??[])]})};
    // Replacing a principal target revokes the old worker before publishing the new destination.
    replacing.add(id);
    try{await persist(job,()=>allowed()&&jobs.get(id)===previousEntry);previousEntry?.controller.abort();jobs.set(id,{job,controller:new AbortController()});return true;}
    catch{
     // Failed replacement leaves the last committed target and its advanced run/claim journal intact.
     report(id,'persist','failed');return false;
    }finally{replacing.delete(id);}
   });},async describe(key:string,mode?:'conversation'|'principal'|'conversation-singleton'|'guild-singleton',type?:string){await ready;if(!allowed()||mode==='guild-singleton'&&!guildScope(origin)||!keyPattern.test(key)||(mode!==undefined&&mode!=='conversation'&&mode!=='principal'&&mode!=='conversation-singleton'&&mode!=='guild-singleton')||((mode==='conversation-singleton'||mode==='guild-singleton')&&(!type||!keyPattern.test(type))))return;if((mode==='conversation-singleton'||mode==='guild-singleton')){const target=send.createProactiveTarget?.();if(!target||await singletonAllowed(origin,scope,options.signal,target)!==true)return;}const entry=jobs.get(taskId(scope,origin,key,mode,type));if(!entry||entry.controller.signal.aborted)return;return{kind:entry.job.target.conversation.kind,owned:entry.job.owner===scope.owner&&entry.job.principal===scope.principal&&entry.job.origin.actor===origin.actor&&entry.job.authRevision===revision(scope)&&protocolConversationKey(entry.job.origin)===protocolConversationKey(origin)};},async unsubscribe(key:string,mode?:'conversation'|'principal'|'conversation-singleton'|'guild-singleton',type?:string){return mutate(async()=>{await ready;if(!allowed()||mode==='guild-singleton'&&!guildScope(origin)||!keyPattern.test(key)||(mode!==undefined&&mode!=='conversation'&&mode!=='principal'&&mode!=='conversation-singleton'&&mode!=='guild-singleton')||((mode==='conversation-singleton'||mode==='guild-singleton')&&(!type||!keyPattern.test(type))))return false;if((mode==='conversation-singleton'||mode==='guild-singleton')){const target=send.createProactiveTarget?.();if(!target||await singletonAllowed(origin,scope,options.signal,target)!==true)return false;}await remove(taskId(scope,origin,key,mode,type));return true;});}});
 }};
}
