import { hasPublicMode, samePath } from "../private-path.ts";
import {createHash,randomUUID} from "node:crypto";
import {renameSync} from "node:fs";
import {mkdir,lstat,realpath,readFile,writeFile,rm} from "node:fs/promises";
import {isAbsolute,join,resolve,parse,relative,sep} from "node:path";
import {MAX_PROFILE_ID,normalizeProfileRoleArtworkUrl,type Game,type GameRole} from "../../packages/account/index.ts";
import type {AcquireRoleArchiveLock} from "../../packages/storage/index.ts";
import {lockFile as defaultLock} from "../file-lock.ts";
import {qqBotProfilePrincipal} from "./qqbot-profiles.ts";
import {createGameProfileDefaults} from "../game-profile-defaults.ts";
import {isScopedBusinessIdentity,matchesScopedBusinessIdentity,type ScopedBusinessIdentity} from "../scoped-business-identity.ts";
import {protocolConversationKey,type ProtocolIncomingMessage,type ProtocolScope,type ProtocolConversation} from "./optional-protocol.ts";

export interface QqBotGroupProfile {
 readonly owner:string;readonly principal:string;readonly profileId:number;
 readonly role:Readonly<Pick<GameRole,"uid"|"region"|"gameBiz">&{nickname?:string;avatar?:string}>;
 /** Digest of public role metadata only; private profile revisions stay inside verify closures. */
 readonly revision:string;readonly roleOwned:boolean;readonly observedAt:number;
 current():boolean;verify():Promise<void>;
}
export interface QqBotGroupProfileProvider {
 readonly conversationKey:string;readonly stateKey:string;
 /** Guild enumeration remains guild membership; it never claims channel permission coverage. */
 readonly membership:Readonly<{kind:"group"|"guild";id:string}>|undefined;
 readonly complete:boolean;
 list(game:Game,options?:{signal?:AbortSignal}):Promise<readonly QqBotGroupProfile[]|undefined>;
 current():boolean;verify():Promise<void>;
 isVisible(game:Game,owner:string):Promise<boolean>;
 setVisibility(game:Game,enabled:boolean):Promise<boolean>;
 groupEnabled(game:Game,feature?:string):Promise<boolean>;
 setGroupEnabled(game:Game,enabled:boolean,feature?:string):Promise<boolean>;
}
export interface QqBotGroupMemberSnapshot {
 readonly members:readonly {readonly actor:string;readonly name?:string;readonly bot?:boolean}[];
 readonly complete:boolean;
 readonly scope?:ProtocolScope;readonly conversation?:ProtocolConversation;
 readonly membership?:Readonly<{kind:"group"|"guild";id:string}>;
}
export interface QqBotGroupProfilesOptions {
 readonly origin:ProtocolIncomingMessage;readonly profileScope:ScopedBusinessIdentity;readonly signal:AbortSignal;
 readonly resolveScope:(message:ProtocolIncomingMessage,signal:AbortSignal,requirements?:{requireLinked?:boolean})=>Promise<ScopedBusinessIdentity|undefined>;
 readonly readMembers:(origin:ProtocolIncomingMessage,signal:AbortSignal)=>Promise<QqBotGroupMemberSnapshot|undefined>;
 readonly stateDirectory:string;readonly lockFile?:AcquireRoleArchiveLock;readonly clock?:()=>number;
}
const invalid=()=>new DOMException("qqbot-group-profiles-revoked","AbortError");
const actorId=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=512&&!/[\p{Cc}\p{Cf}]/u.test(value);
const games:readonly Game[]=["gs","sr","zzz"];
async function privateDirectory(path:string){
 const root=resolve(path);let cursor=parse(root).root;
 for(const part of relative(cursor,root).split(sep).filter(Boolean)){
  cursor=join(cursor,part);await mkdir(cursor,{mode:0o700}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="EEXIST")throw e;});
  const stat=await lstat(cursor);if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await realpath(cursor), cursor))throw invalid();
 }
 if(hasPublicMode(await lstat(root)))throw invalid();return root;
}
/** Only actors returned by the trusted current-route member reader can be resolved to profiles. */
export function createQqBotGroupProfiles(options:QqBotGroupProfilesOptions):QqBotGroupProfileProvider {
 const scope=options.profileScope,origin=structuredClone(options.origin),conversationKey=protocolConversationKey(origin);
 if(!matchesScopedBusinessIdentity(scope,origin)||
    !["group","channel"].includes(origin.conversation.kind)||!isAbsolute(options.stateDirectory))throw invalid();
 const stateKey=createHash("sha256").update(JSON.stringify([scope.realmKey,conversationKey])).digest("hex"),now=options.clock??Date.now;
 const active=()=>scope.current()&&!options.signal.aborted,guard=()=>{if(!active())throw invalid();};
 const lock=options.lockFile??defaultLock,memberScopes=new Map<string,ScopedBusinessIdentity>();
 let snapshot:{members:Map<string,{actor:string;name?:string}>;at:number;complete:boolean;membership:Readonly<{kind:"group"|"guild";id:string}>}|undefined;
 let pending:Promise<typeof snapshot>|undefined;
 const defaults=new WeakMap<ScopedBusinessIdentity,ReturnType<typeof createGameProfileDefaults>>();
 const selected=async(cap:ScopedBusinessIdentity,game:Game)=>{
  await cap.verify();let config=defaults.get(cap);if(!config){config=createGameProfileDefaults(join(cap.dataRoot,"game-profile-defaults"),cap.store,lock,{profileScope:cap});defaults.set(cap,config);}
  const profileId=(await config.read(cap.owner))[game]??1;if(!Number.isInteger(profileId)||profileId<1||profileId>MAX_PROFILE_ID)throw invalid();
  const before=await cap.store.roleCatalog(cap.owner,profileId),role=await cap.store.savedRole(cap.owner,profileId,game),owned=await cap.store.roleCatalog(cap.owner,profileId,{ownedOnly:true}),after=await cap.store.roleCatalog(cap.owner,profileId);
  if(before.revision!==after.revision||owned.revision!==after.revision||!/^\d{1,20}$/u.test(role.uid))throw invalid();
  const avatar=normalizeProfileRoleArtworkUrl(role.avatar),nickname=role.nickname.replace(/[\p{Cc}\p{Cf}]/gu,"").slice(0,128);
  const publicRole=Object.freeze({uid:role.uid,region:role.region,gameBiz:role.gameBiz,...(nickname?{nickname}:{}),...(avatar?{avatar}:{})});
  const roleOwned=owned.catalog[game].some(candidate=>candidate.uid===role.uid&&candidate.region===role.region&&candidate.gameBiz===role.gameBiz);
  const revision=createHash("sha256").update(JSON.stringify([profileId,publicRole,roleOwned])).digest("hex");
  return{profileId,revision,privateRevision:after.revision,roleOwned,role:publicRole};
 };
 async function members(force=false){
  guard();if(!force&&snapshot&&now()-snapshot.at>=0&&now()-snapshot.at<=1000)return snapshot;
  if(pending)return pending;
  const request=(async()=>{
   const activeSignal=AbortSignal.any([scope.signal,options.signal,AbortSignal.timeout(20_000)]);
   const raw=await options.readMembers(origin,activeSignal);guard();activeSignal.throwIfAborted();
   if(!raw||!Array.isArray(raw.members)||raw.members.length>10000||typeof raw.complete!=="boolean"){snapshot=undefined;return;}
   if(raw.scope&&JSON.stringify([raw.scope.adapter,raw.scope.instance,raw.scope.platform??null,raw.scope.account])!==JSON.stringify([origin.scope.adapter,origin.scope.instance,origin.scope.platform??null,origin.scope.account]))throw invalid();
   if(raw.conversation&&protocolConversationKey({scope:origin.scope,conversation:raw.conversation})!==conversationKey)throw invalid();
   const expected=origin.conversation.kind==="group"?{kind:"group" as const,id:origin.conversation.id}:origin.conversation.parentId?{kind:"guild" as const,id:origin.conversation.parentId}:undefined;
   const membership=raw.membership??expected;if(!membership||!expected||membership.kind!==expected.kind||membership.id!==expected.id)throw invalid();
   const found=new Map<string,{actor:string;name?:string}>();for(const member of raw.members){if(!actorId(member.actor)||member.bot)continue;found.set(member.actor,{actor:member.actor,...(typeof member.name==="string"?{name:member.name.slice(0,128)}:{})});}
   snapshot={members:found,at:now(),complete:raw.complete,membership:Object.freeze({...membership})};return snapshot;
  })();pending=request;
  try{return await request;}catch(e){snapshot=undefined;throw e;}finally{if(pending===request)pending=undefined;}
 }
 async function resolveMember(actor:string){
  const message:ProtocolIncomingMessage={...origin,actor,messageId:"group-profile-observation",parts:[]};
  const cap=await options.resolveScope(message,options.signal,{requireLinked:true});guard();
  if(!cap||cap.principal===qqBotProfilePrincipal(message)||!matchesScopedBusinessIdentity(cap,message)||cap.realmKey!==scope.realmKey)return;
  memberScopes.set(actor,cap);return cap;
 }
 async function verify(){guard();await scope.verify();const fresh=await members();if(!fresh)throw invalid();const own=await options.resolveScope(origin,options.signal);if(own!==scope||!matchesScopedBusinessIdentity(own,origin)||!fresh.members.has(origin.actor))throw invalid();guard();}
 const file=join(resolve(options.stateDirectory),stateKey,"visibility.json");
 type Visibility=Partial<Record<Game,Record<string,boolean>>>;
 type Preferences={games:Visibility;enabled:Visibility};
 const featureKey=(value:string)=>/^[a-z][a-z0-9._-]{0,63}$/u.test(value);
 async function readPreferences():Promise<Preferences>{
  await privateDirectory(join(resolve(options.stateDirectory),stateKey));guard();
  try{const info=await lstat(file);if(!info.isFile()||info.isSymbolicLink()||hasPublicMode(info)||info.nlink!==1||info.size>3*1024*1024)throw invalid();
   const parsed=JSON.parse(await readFile(file,"utf8"));if(!parsed||parsed.version!==1||!parsed.games||typeof parsed.games!=="object")throw invalid();
   const result:Visibility={};for(const game of games){const values=parsed.games[game];if(values===undefined)continue;if(!values||typeof values!=="object"||Array.isArray(values))throw invalid();
    const safe:Record<string,boolean>={};for(const [owner,value]of Object.entries(values)){if(!/^qqbot_[a-f0-9]{64}$/u.test(owner)||typeof value!=="boolean")throw invalid();safe[owner]=value;}result[game]=safe;}
   const enabled:Visibility={};for(const game of games){const values=parsed.enabled?.[game];if(values===undefined)continue;if(!values||typeof values!=="object"||Array.isArray(values))throw invalid();
    const safe:Record<string,boolean>={};for(const [key,value]of Object.entries(values)){if(!featureKey(key)||typeof value!=="boolean")throw invalid();safe[key]=value;}enabled[game]=safe;}
   return {games:result,enabled};
  }catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return{games:{},enabled:{}};throw e;}
 }
 async function ownerVisible(game:Game,owner:string){return (await readPreferences()).games[game]?.[owner]!==false;}
 async function updatePreferences(change:(values:Preferences)=>void,allowed:()=>boolean){
  await verify();if(!allowed())return false;const directory=await privateDirectory(join(resolve(options.stateDirectory),stateKey));
  const lease=await lock(join(directory,".visibility-lock.sqlite"),"qqbot-group-visibility");let staged:string|undefined;
  try{const values=await readPreferences();change(values);staged=join(directory,`.${randomUUID()}.tmp`);
   await writeFile(staged,JSON.stringify({version:1,...values}),{mode:0o600,flag:"wx"});await verify();guard();if(!allowed())throw invalid();renameSync(staged,file);staged=undefined;return true;
  }finally{lease.close();if(staged)await rm(staged,{force:true});}
 }
 const provider:QqBotGroupProfileProvider={conversationKey,stateKey,get membership(){return snapshot?.membership;},get complete(){return snapshot?.complete??false;},current:active,verify,
  async list(game,{signal}={}){
   if(!games.includes(game))return;const fresh=await members(true);if(!fresh)return;await verify();signal?.throwIfAborted();
   const rows:QqBotGroupProfile[]=[];
   // Profile reads remain bounded and local; no credentials or cross-owner archive objects leave this host helper.
   for(const actor of fresh.members.keys()){
    signal?.throwIfAborted();guard();const cap=await resolveMember(actor);if(!cap)continue;
    try{
     const value=await selected(cap,game);if(!await ownerVisible(game,cap.owner))continue;await cap.verify();
     const current=()=>active()&&cap.current()&&snapshot!==undefined&&now()-snapshot.at>=0&&now()-snapshot.at<=1000&&snapshot.members.has(actor);
     rows.push(Object.freeze({owner:cap.owner,principal:cap.principal,profileId:value.profileId,role:value.role,revision:value.revision,roleOwned:value.roleOwned,observedAt:now(),current,async verify(){
      signal?.throwIfAborted();await verify();const membersNow=await members();if(!membersNow?.members.has(actor))throw invalid();
      if(await resolveMember(actor)!==cap)throw invalid();const latest=await selected(cap,game);
      if(latest.profileId!==value.profileId||latest.privateRevision!==value.privateRevision||latest.revision!==value.revision||latest.roleOwned!==value.roleOwned||latest.role.uid!==value.role.uid||!await ownerVisible(game,cap.owner))throw invalid();await cap.verify();guard();
     }}));
    }catch(e){if(!active()||signal?.aborted)throw e;}
   }
   await members(true);await verify();signal?.throwIfAborted();return Object.freeze(rows.filter(row=>row.current()));
  },
  async isVisible(game,owner){if(!games.includes(game))return false;await verify();for(const actor of snapshot!.members.keys()){
    const cap=memberScopes.get(actor)??await resolveMember(actor);if(cap?.owner===owner&&cap.current())return ownerVisible(game,owner);
   }return false;},
  async setVisibility(game,enabled){
   if(!games.includes(game)||typeof enabled!=="boolean")return false;
   return updatePreferences(values=>{values.games[game]={...values.games[game],[scope.owner]:enabled};},()=>true);
  },
  async groupEnabled(game,feature="default"){if(!games.includes(game)||!featureKey(feature))return false;await verify();return (await readPreferences()).enabled[game]?.[feature]!==false;},
  async setGroupEnabled(game,enabled,feature="default"){
   if(!games.includes(game)||typeof enabled!=="boolean"||!featureKey(feature)||!scope.allows("game-settings"))return false;
   return updatePreferences(values=>{values.enabled[game]={...values.enabled[game],[feature]:enabled};},()=>scope.allows("game-settings"));
  },
 };
 return Object.freeze(provider);
}
