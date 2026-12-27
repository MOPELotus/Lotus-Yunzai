import {randomBytes,createHash} from 'node:crypto';
import {join} from 'node:path';
import {createProfileStore,type Game, type GameCommandProfiles} from '../../packages/account/index.ts';
import type {AcquireRoleArchiveLock} from '../../packages/storage/index.ts';
import type {MessageEvent} from '../messages.ts';
import type {MessageFallbackContext} from '../commands.ts';
import {createGameProfileDefaults} from '../game-profile-defaults.ts';
import {issueScopedBusinessIdentity,matchesScopedBusinessIdentity,type ScopedBusinessIdentity} from '../scoped-business-identity.ts';
import {protocolConversationKey,type ProtocolIncomingMessage} from './optional-protocol.ts';
import type {OpaqueExecuteRequest,OpaqueExecuteService,OpaqueExecuteTarget} from '../../plugins/execute/opaque.ts';
const opaqueExecuteControl=/^#(确认|拒绝|撤销|停止)代操作(?:\s+([a-f0-9]{32}))?$/u;
const matchesOpaqueExecution=(command:string)=>/^#?(?:代(?:操作)?|执行|execute)(?=$|\s|@|#)/iu.test(command.trim())||opaqueExecuteControl.test(command.trim());
import {qqBotExecuteQuery,type QqBotExecuteQuery} from './qqbot-execute-query.ts';
interface Context{readonly protocolMessage?:ProtocolIncomingMessage;readonly profileOwner?:ScopedBusinessIdentity;readonly protocolExecute?:QqBotExecuteSession;readonly protocolDelegation?:QqBotDelegatedLease;readonly normalizedMessage?:string;readonly msg?:string;readonly isDelegated?:boolean}
export interface QqBotExecuteSession{readonly actor:string;readonly key:string;readonly signal:AbortSignal}
export interface QqBotDelegatedLease{readonly identity:ScopedBusinessIdentity;readonly command:string;readonly signal:AbortSignal;current():boolean;verify():Promise<void>}
interface Session extends QqBotExecuteSession{event:MessageEvent;cap:ScopedBusinessIdentity;command:string;kind:'execute'|'control';bind?: (scope:ScopedBusinessIdentity)=>void}
interface LeaseState{session:Session;target:ScopedBusinessIdentity;plan:QqBotExecuteQuery;binding:Binding;claim:boolean}
const sessions=new WeakMap<object,Session>(),leases=new WeakMap<object,LeaseState>();
const text=(context:Context)=>context.normalizedMessage??context.msg??'';
export function matchesQqBotExecuteSession(value:unknown,context:Context):value is QqBotExecuteSession{
 const s=value&&typeof value==='object'?sessions.get(value):undefined,m=context.protocolMessage;return !!s&&!s.signal.aborted&&!!m&&!context.isDelegated&&s.cap===context.profileOwner&&matchesScopedBusinessIdentity(s.cap,m)&&s.event.protocolMessage?.messageId===m.messageId&&s.command===text(context)&&(s.kind==='control'||s.cap.allows('host-maintenance'));
}
export function matchesQqBotDelegatedExecution(context:Context):boolean{
 const lease=context.protocolDelegation,state=lease&&leases.get(lease),m=context.protocolMessage;
 return !!state&&!!m&&context.isDelegated===true&&context.profileOwner===lease!.identity&&lease!.current()&&matchesScopedBusinessIdentity(lease!.identity,m)&&state.session.event.protocolMessage?.messageId===m.messageId&&lease!.command===text(context);
}
export function claimQqBotDelegatedExecution(lease:QqBotDelegatedLease,message:string,event:MessageEvent):boolean{
 const state=leases.get(lease);if(!state||state.claim||message!==lease.command||!matchesQqBotDelegatedExecution({...event,msg:message,protocolDelegation:lease,profileOwner:lease.identity,isDelegated:true}))return false;state.claim=true;return true;
}
export interface QqBotDelegatedOriginalSource {
 readonly actor:string;readonly actorIdentity:ScopedBusinessIdentity;readonly identity:ScopedBusinessIdentity;
 readonly game:Game|'planet';readonly profileId:number;readonly uid:string;readonly region:string;readonly gameBiz:string;
 readonly lease:QqBotDelegatedLease;readonly signal:AbortSignal;current():boolean;verify():Promise<void>;
}
/** A continuation uses the already approved local binding; it never grants a new query or role. */
export function getQqBotDelegatedOriginalSource(context:Context,selection:{readonly game:Game|'planet';readonly profileId:number;readonly uid:string;readonly region?:string;readonly gameBiz?:string}):QqBotDelegatedOriginalSource|undefined {
 const lease=context.protocolDelegation,state=lease&&leases.get(lease),message=context.protocolMessage;
 if(!lease||!state?.claim||!message||!matchesQqBotDelegatedExecution(context)||!state.plan.games.includes(selection.game)||
   !Number.isSafeInteger(selection.profileId)||selection.profileId<1||selection.profileId>255||typeof selection.uid!=='string')return;
 const roles=[...state.binding.roleKeys].map(key=>JSON.parse(key) as [number,string,string,string,string]);
 const role=roles.find(row=>row[0]===selection.profileId&&row[1]===selection.game&&row[2]===selection.uid&&
   (selection.region===undefined||row[3]===selection.region)&&(selection.gameBiz===undefined||row[4]===selection.gameBiz));
 if(!role||state.session.cap.conversationKey!==lease.identity.conversationKey||!state.session.cap.current())return;
 return Object.freeze({actor:state.session.actor,actorIdentity:state.session.cap,identity:lease.identity,
  game:selection.game,profileId:selection.profileId,uid:role[2],region:role[3],gameBiz:role[4],lease,signal:lease.signal,
  current:()=>state.session.cap.current()&&lease.current(),verify:async()=>{await state.session.cap.verify();await lease.verify();}});
}
export function matchesQqBotDelegatedOriginalBinding(context:Context,selection:{readonly game:Game|'planet';readonly owner:string;readonly profileId:number;readonly uid:string;readonly region?:string;readonly gameBiz?:string}):boolean {
 const source=getQqBotDelegatedOriginalSource(context,selection);return !!source&&source.identity.owner===selection.owner;
}
export interface QqBotExecuteOptions{
 readonly signal:AbortSignal;readonly lockFile:AcquireRoleArchiveLock;
 readonly resolveScope:(message:ProtocolIncomingMessage,signal:AbortSignal,requirements?:{requireLinked?:boolean})=>Promise<ScopedBusinessIdentity|undefined>;
 readonly readMembers:(message:ProtocolIncomingMessage,signal:AbortSignal)=>Promise<{members:readonly{actor:string;name?:string}[];complete:boolean}|undefined>;
 readonly dispatch:(command:string,event:MessageEvent,lease:QqBotDelegatedLease,bind?: (scope:ScopedBusinessIdentity)=>void)=>Promise<boolean>;
 readonly clock?:()=>number;
}
interface Binding{readonly profiles:readonly number[];readonly defaults:GameCommandProfiles;readonly digest:string;readonly roleKeys:ReadonlySet<string>;readonly games:readonly (Game|'planet')[]}
interface Grant{code:string;session:Session;target:ScopedBusinessIdentity;actor:string;plan:QqBotExecuteQuery;binding:Binding;expires:number;confirmed:boolean;consumed:boolean;controller:AbortController}
export function createQqBotExecute(options:QqBotExecuteOptions){
 const now=options.clock??Date.now,grants=new Map<string,Grant>(),lifetime=new AbortController();
 const current=(s:Session)=>!options.signal.aborted&&!lifetime.signal.aborted&&s.cap.current()&&(s.kind==='control'||s.cap.allows('host-maintenance'));
 const live=(g:Grant)=>now()<g.expires&&!g.controller.signal.aborted&&current(g.session)&&g.target.current();
 const synthetic=(m:ProtocolIncomingMessage,actor:string):ProtocolIncomingMessage=>({...m,actor,actorProfile:undefined,parts:[]});
 async function member(s:Session,actor:string){const result=await options.readMembers(s.event.protocolMessage!,s.signal);return !!result?.members.some(m=>m.actor===actor);}
 async function binding(cap:ScopedBusinessIdentity,plan:QqBotExecuteQuery):Promise<Binding>{
  await cap.verify();const defaults=await createGameProfileDefaults(join(cap.dataRoot,'game-profile-defaults'),cap.store,options.lockFile,{profileScope:cap}).read(cap.owner);
  const ids=plan.profileId?[plan.profileId]:[...new Set(plan.games.map(g=>g==='planet'?1:defaults[g]??1))];
  const rows=[],roleKeys=new Set<string>();for(const id of ids){const catalog=await cap.store.roleCatalog(cap.owner,id,{ownedOnly:true});const selected=await cap.store.checkinAccountContext(cap.owner,id);const selectedAccount=selected.account;
   const accountId=selectedAccount.stuid||selectedAccount.ltuid; if(!accountId)throw Error('execute-target-login-required');
   const planet=plan.games.includes('planet')?await cap.store.planetRoleCatalog(cap.owner,id,{ownedOnly:true}):undefined;
   const allowed=Object.fromEntries(plan.games.map(game=>[game,(game==='planet'?planet!.roles:catalog.catalog[game]).map(role=>[role.uid,role.region,role.gameBiz]).sort()]));
   if(!Object.values(allowed).some(roles=>roles.length))throw Error('execute-target-role-missing');
   for(const game of plan.games)for(const role of game==='planet'?planet!.roles:catalog.catalog[game])roleKeys.add(JSON.stringify([id,game,role.uid,role.region,role.gameBiz]));
   rows.push([id,accountId,allowed,catalog.active,planet?(planet.selected||planet.roles.find(role=>role.chosen)?.uid||planet.roles[0]?.uid):undefined]);
  }
  await cap.verify();return{profiles:ids,defaults,roleKeys,games:plan.games,digest:createHash('sha256').update(JSON.stringify([ids,defaults,rows])).digest('hex')};
 }
 async function verify(g:Grant){if(!live(g)||!await member(g.session,g.actor))throw new DOMException('execute-authorization-revoked','AbortError');const fresh=await binding(g.target,g.plan);if(fresh.digest!==g.binding.digest)throw new DOMException('execute-target-binding-changed','AbortError');if(!live(g))throw new DOMException('execute-authorization-revoked','AbortError');}
 function prune(){for(const [code,g]of grants)if(!live(g)){g.controller.abort();grants.delete(code);}while(grants.size>512){const first=grants.entries().next().value!;first[1].controller.abort();grants.delete(first[0]);}}
 function lease(g:Grant):QqBotDelegatedLease{
  const signal=AbortSignal.any([options.signal,lifetime.signal,g.controller.signal,g.session.cap.signal,g.target.signal]);
  const canCommit=()=>live(g)&&!signal.aborted;
  const base=createProfileStore(g.target.dataRoot,{scopedOwner:g.target.owner,current:canCommit});
  const allowedRead=new Set(['requestContext','requestSelectedContext','requestContexts','requestContextsForRead','savedRole','roleCatalog','checkinSettings','checkinAccountContext','accountContext','internationalRoleContext','deviceContext','saveRefreshedCredentials','saveRoles','saveDeviceFingerprint','planetRoleCatalog','syncPlanetCheckinDefaults']);
  const store=Object.fromEntries(Object.entries(base).map(([name,method])=>[name,typeof method!=='function'?method:async(...args:unknown[])=>{
   await verify(g);if(name==='listIds'){if(args[0]!==g.target.owner)throw new DOMException('execute-owner-outside-grant','AbortError');return [...g.binding.profiles];}if(name==='credentialRefreshScope')return Reflect.apply(method,base,args);
   if(!allowedRead.has(name)||args[0]!==g.target.owner||!g.binding.profiles.includes(Number(args[1])))throw new DOMException('execute-profile-outside-grant','AbortError');
   if(['requestContext','requestSelectedContext','savedRole','internationalRoleContext'].includes(name)&&!g.binding.games.includes(args[2] as Game))throw new DOMException('execute-game-outside-grant','AbortError');
   if(['requestContexts','requestContextsForRead'].includes(name)&&(!Array.isArray(args[2])||args[2].some(game=>!g.binding.games.includes(game))))throw new DOMException('execute-game-outside-grant','AbortError');
   if(name==='syncPlanetCheckinDefaults'&&(!g.binding.games.includes('planet')||!Array.isArray(args[3])||args[3].some((role:{uid:string;region:string;gameBiz:string})=>!g.binding.roleKeys.has(JSON.stringify([args[1],'planet',role.uid,role.region,role.gameBiz])))))throw new DOMException('execute-role-outside-grant','AbortError');
   let result=await Reflect.apply(method,base,args);await verify(g);
   const accepts=(source:{game:Game;role:{uid:string;region:string;gameBiz:string}})=>g.binding.roleKeys.has(JSON.stringify([args[1],source.game,source.role.uid,source.role.region,source.role.gameBiz]));
   if(name==='requestContextsForRead')result={...result,sources:result.sources.filter(accepts)};
   if(name==='requestContexts')result=result.filter(accepts);
   if(['requestContext','requestSelectedContext','internationalRoleContext'].includes(name)&&!accepts(result))throw new DOMException('execute-role-outside-grant','AbortError');
   if(name==='planetRoleCatalog'){if(!g.binding.games.includes('planet'))throw new DOMException('execute-game-outside-grant','AbortError');result={...result,roles:result.roles.filter((role:{uid:string;region:string;gameBiz:string})=>g.binding.roleKeys.has(JSON.stringify([args[1],'planet',role.uid,role.region,role.gameBiz])))};}
   if(name==='roleCatalog')result={...result,catalog:Object.fromEntries(Object.entries(result.catalog).map(([game,roles])=>[game,g.binding.games.includes(game as Game)?roles:[]]))};
   return result;
  }])) as ReturnType<typeof createProfileStore>;
  const identity=issueScopedBusinessIdentity({realmKey:g.target.realmKey,principal:g.target.principal,conversationKey:g.session.cap.conversationKey,protocolActor:g.session.actor,authRevision:g.target.authRevision,dataRoot:g.target.dataRoot,storageOwnerKey:g.target.owner,store,current:canCommit,signal,verify:()=>verify(g)});
  const result:QqBotDelegatedLease=Object.freeze({identity,command:g.plan.command,signal,current:canCommit,verify:()=>verify(g)});leases.set(result,{session:g.session,target:g.target,plan:g.plan,binding:g.binding,claim:false});return result;
 }
 const service:OpaqueExecuteService={session(context){const value=(context as Context).protocolExecute;return matchesQqBotExecuteSession(value,context)?value:undefined;},
  async control(value,action,code){const s=sessions.get(value);if(!s||!current(s))return'permission';prune();if(action==='stop'){for(const g of grants.values())if(g.session.actor===s.actor&&g.session.cap.conversationKey===s.cap.conversationKey)g.controller.abort();return'stopped';}
   const g=code&&grants.get(code);if(!g||!live(g)||s.cap.conversationKey!==g.session.cap.conversationKey)return'invalid';
   if(action==='confirm'){if(s.actor!==g.actor||s.cap!==g.target||g.consumed)return'invalid';await verify(g);g.confirmed=true;return'confirmed';}
   if(s.actor!==g.actor&&s.actor!==g.session.actor)return'permission';g.controller.abort();grants.delete(g.code);return'revoked';
  },
  async resolveTargets(value,request,signal){const s=sessions.get(value);if(!s||s.kind!=='execute'||!current(s))return{targets:[],skipped:0,notice:'permission'};
   if(request.group!=='here'||!['group','channel'].includes(s.event.protocolMessage!.conversation.kind))return{targets:[],skipped:0,notice:'unsupported'};
   const plan=qqBotExecuteQuery(request.command);if(!plan||plan.publicOnly)return{targets:[],skipped:0,notice:'unsafe'};prune();signal.throwIfAborted();
   const roster=await options.readMembers(s.event.protocolMessage!,signal);if(!roster)return{targets:[],skipped:0,notice:'unsupported'};
   const actors=request.users==='self'?[s.actor]:request.users==='all'?roster.members.map(m=>m.actor):request.users;
   const targets:OpaqueExecuteTarget[]=[];let skipped=0;
   for(const actor of actors){if(!roster.members.some(m=>m.actor===actor)){skipped++;continue;}
    const target=await options.resolveScope(synthetic(s.event.protocolMessage!,actor),options.signal,{requireLinked:true});if(!target){skipped++;continue;}
    let g=[...grants.values()].find(g=>!g.consumed&&live(g)&&g.session.actor===s.actor&&g.target===target&&g.session.cap===s.cap&&g.plan.command===plan.command);
    if(g){g.session=s;await verify(g);}else{
     if(request.users==='all'&&actor!==s.actor){skipped++;continue;}
     let approved:Binding;try{approved=await binding(target,plan);}catch{skipped++;continue;}
     g={code:randomBytes(16).toString('hex'),session:s,target,actor,plan,binding:approved,expires:now()+300_000,confirmed:actor===s.actor,consumed:false,controller:new AbortController()};grants.set(g.code,g);
    }
    if(!g.confirmed)return{targets:[],skipped,pending:{code:g.code,target:roster.members.find(m=>m.actor===actor)?.name??actor}};
    targets.push({actor,token:g});
   }return{targets,skipped};
  },
  async dispatch(value,target,request,signal){const s=sessions.get(value),g=target.token as Grant;if(!s||grants.get(g.code)!==g||g.session!==s||!g.confirmed||g.consumed||g.actor!==target.actor||g.plan.command!==qqBotExecuteQuery(request.command)?.command)return'stopped';
   await verify(g);signal.throwIfAborted();g.consumed=true;const delegated=lease(g);if(!request.hold)s.bind?.(delegated.identity);
   const ok=await options.dispatch(g.plan.command,{...s.event,...(request.hold?{reply:async()=>true,forward:async()=>true}:{}),isMaster:false,isDelegated:true,profileOwner:delegated.identity,protocolDelegation:delegated} as MessageEvent,delegated,s.bind);await delegated.verify();return ok?'handled':'stopped';
  }
 };
 return{authorize(event:MessageEvent,cap:ScopedBusinessIdentity,bind?:(scope:ScopedBusinessIdentity)=>void):QqBotExecuteSession|undefined{
   if(!event.protocolMessage||!matchesScopedBusinessIdentity(cap,event.protocolMessage)||event.isDelegated||!matchesOpaqueExecution(event.msg))return;
   const kind=opaqueExecuteControl.test(event.msg)?'control':'execute';if(kind==='execute'&&!cap.allows('host-maintenance'))return;
   const s:Session={actor:event.protocolMessage.actor,key:JSON.stringify([cap.conversationKey,event.protocolMessage.actor]),signal:AbortSignal.any([cap.signal,options.signal,lifetime.signal]),event,cap,command:event.msg,kind,bind};sessions.set(s,s);return s;
  },createModule:async()=>(await import('../../plugins/execute/opaque.ts')).createOpaqueExecuteModule({execute:service,signal:options.signal}),close(){lifetime.abort();for(const g of grants.values())g.controller.abort();grants.clear();}};
}
