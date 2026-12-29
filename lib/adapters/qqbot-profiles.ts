import { hasPublicMode, samePath } from "../private-path.ts";
import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
const text = createTranslator("core", catalog.messages);
import { lockFile } from "../file-lock.ts";
import { issueScopedBusinessIdentity, type ScopedBusinessIdentity, type ScopedBusinessPermission } from "../scoped-business-identity.ts";
import { createQqBotProfileLinks } from "./qqbot-profile-links.ts";
import { createHash } from "node:crypto";
import { mkdir, lstat, realpath, readdir, readFile, writeFile, rename, link, rm } from "node:fs/promises";
import { join, resolve, parse, relative, sep } from "node:path";
import { createProfileStore, MAX_PROFILE_ID, type ProfileLoginResult, type ProfileLoginSlot, type ProfileAccountContext, type Game } from "../../packages/account/index.ts";
import { createPassportQr, createCredentialExchange, createHoyoClient, createProfileHoyoClient } from "../../packages/hoyo-client/index.ts";
import { protocolConversationKey } from "./optional-protocol.ts";
import type { ProtocolIncomingMessage, ProtocolScope, ProtocolConversation, ProtocolReplyPart, ProtocolReceipt, ProtocolSend } from "./optional-protocol.ts";

type Store = ReturnType<typeof createProfileStore>;
type Send = ProtocolSend;
export interface QqBotConfirmedProfileAlias {
  readonly scope:ProtocolScope;readonly conversation:ProtocolConversation;readonly actor:string;
  readonly conversationKey:string;readonly authRevision:string;
  current():boolean;verify():Promise<void>;
  /** Resolve persisted identity metadata only; never dispatch this descriptor as an incoming message. */
  resolveIdentity(signal:AbortSignal):Promise<ScopedBusinessIdentity|undefined>;
}
export interface QqBotProfileOptions {
  readonly directory: string;
  readonly permissions?: (message:ProtocolIncomingMessage)=>readonly ScopedBusinessPermission[];
  readonly transport?: Parameters<typeof createProfileHoyoClient>[1];
  readonly renderQRCode?: (url: string, profileId: number) => Promise<{ png: Uint8Array }>;
  readonly login?: (slot: ProfileLoginSlot, send: Send, signal: AbortSignal, verify: () => Promise<void>) => Promise<ProfileLoginResult>;
  readonly notes?: (profiles: Store, profile: number, signal: AbortSignal, owner: string) => Promise<string>;
}
/** This digest is a namespace key, never a replacement QQ number or an authority alias. */
export function qqBotProfilePrincipal(message: ProtocolIncomingMessage): string {
  const {scope,actor}=message;
  if(scope.adapter!=="qqbot" || !scope.instance || !scope.account || !actor || [scope.instance,scope.account,actor].some(v=>typeof v!=="string" || !v.length || v.length>512 || /[\p{Cc}\p{Cf}]/u.test(v)))throw new Error("qqbot-profile-identity");
  return createHash("sha256").update(JSON.stringify([scope.adapter,scope.instance,scope.platform??null,scope.account,message.conversation.transportKind??message.conversation.kind,message.conversation.transportKind==="dm"?(message.conversation.parentId??message.conversation.id):null,message.conversation.kind==="group"||message.conversation.kind==="channel"?message.conversation.id:null,actor])).digest("hex");
}
async function migratePrivateOwner(directory:string,owner:string,current:()=>boolean){
  const guard=()=>{if(!current())throw new DOMException("qqbot-profile-revoked","AbortError");};
  if(!(await readdir(directory)).some(name=>/^1(?:-[1-9]\d{0,2})?\.yaml$/u.test(name)))return;
  const lock=await lockFile(join(directory,".qqbot-owner-migration.sqlite"),"qqbot-owner-migration");
  try{for(const name of await readdir(directory)){
    const match=/^1(?:-([1-9]\d{0,2}))?\.yaml$/u.exec(name);if(!match)continue;
    const id=Number(match[1]??1);if(id>MAX_PROFILE_ID)throw new Error("qqbot-profile-migration");
    guard();const path=join(directory,name),stat=await lstat(path);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||hasPublicMode(stat))throw new Error("qqbot-profile-migration");
    await createProfileStore(directory).describe("1",id);
    const original=await readFile(path);const parsed=Bun.YAML.parse(original.toString("utf8")) as Record<string,unknown>;
    const user=parsed.user!==null&&typeof parsed.user==="object"?parsed.user as Record<string,unknown>:{};
    const migrated=Bun.YAML.stringify({...parsed,user:{...user,qq:owner}});
    const target=join(directory,`${owner}${id===1?"":`-${id}`}.yaml`),staged=join(directory,`.qqbot-migrate-${crypto.randomUUID()}`);
    try{
      await writeFile(staged,migrated,{mode:0o600,flag:"wx"});guard();
      if(!(await readFile(path)).equals(original))throw new Error("qqbot-profile-migration-changed");
      await link(staged,target).catch(async(e:NodeJS.ErrnoException)=>{
        if(e.code!=="EEXIST")throw e;const info=await lstat(target);
        if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||hasPublicMode(info)||(await readFile(target,"utf8"))!==migrated)throw new Error("qqbot-profile-migration-conflict");
      });
      guard();if(!(await readFile(path)).equals(original))throw new Error("qqbot-profile-migration-changed");await rm(path);
    }finally{await rm(staged,{force:true});}
  }}finally{lock.close();}
}
async function prepareProfileRoot(root:string){
  const base=resolve(root); let cursor=parse(base).root;
  for(const component of relative(cursor,base).split(sep).filter(Boolean)){
    cursor=join(cursor,component);let info=await lstat(cursor).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;});
    if(!info){await mkdir(cursor,{mode:0o700}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="EEXIST")throw e;});info=await lstat(cursor);}
    if(!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(cursor), cursor))throw new Error("qqbot-profile-path");
  }
  if(!samePath(await realpath(base), base) || !(await lstat(base)).isDirectory() || hasPublicMode(await lstat(base)))throw new Error("qqbot-profile-path");
  return base;
}
async function storeAt(root:string,principal:string,current:()=>boolean=()=>true){
  if(!/^[a-f0-9]{64}$/u.test(principal))throw new Error("qqbot-profile-principal");
  const base=await prepareProfileRoot(root);
  const path=join(base,principal);await mkdir(path,{mode:0o700}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="EEXIST")throw e;});
  const stat=await lstat(path);
  if(!stat.isDirectory() || stat.isSymbolicLink() || hasPublicMode(stat) || !samePath(await realpath(path), path))throw new Error("qqbot-profile-path");
  const owner=`qqbot_${principal}`;await migratePrivateOwner(path,owner,current);
  return createProfileStore(path,{scopedOwner:owner,current});
}
export async function renderQqBotLoginQr(url:string,profileId:number,generatedAt=new Date().toLocaleString("sv-SE",{hour12:false})) {
  const QRCode=await import("qrcode");
  const qrPng=await QRCode.default.toBuffer(url,{margin:1,scale:10,errorCorrectionLevel:"M"});
  const { renderPassportQrCard }=await import("@lotus-yunzai/skia/passport-qr");
  return renderPassportQrCard({profileId,qrPng,generatedAt},{mode:"auto"});
}
const privateConversation=(m:ProtocolIncomingMessage)=>m.conversation.kind==="private" && ["c2c","dm"].includes(m.conversation.transportKind??"");
const gameLabels={gs:()=>text("qqbot-profile.game-gs"),sr:()=>text("qqbot-profile.game-sr"),zzz:()=>text("qqbot-profile.game-zzz"),planet:()=>text("qqbot-profile.game-planet")} as const;
const gameNames={原神:"gs",星铁:"sr",绝区零:"zzz"} as const;
export function createQqBotProfileCommands(options: QqBotProfileOptions) {
  const running=new Map<string,AbortController>();
  const scopes=new Set<ScopedBusinessIdentity>();
  const scopePolicies=new WeakMap<ScopedBusinessIdentity,string>();
  const scopeOrigins=new WeakMap<ScopedBusinessIdentity,ProtocolIncomingMessage>();
  type Revocation=Parameters<Awaited<ReturnType<typeof createQqBotProfileLinks>>["revoke"]>[0];
  const pendingRevocations=new Map<string,Revocation>(),persistingRevocations=new Map<string,Promise<boolean>>();
  let recovery:Promise<void>|undefined,lifecycleBroken=false;
  const sameRealm=(a:ProtocolScope,b:ProtocolScope)=>JSON.stringify([a.adapter,a.instance,a.platform??null,a.account])===JSON.stringify([b.adapter,b.instance,b.platform??null,b.account]);
  const matchesRevocation=(target:Revocation,m:ProtocolIncomingMessage,principal?:string)=>sameRealm(target.scope,m.scope)&&(target.privateOwner===principal&&!!principal||(target.actor===undefined||m.actor===target.actor)&&(target.channelId?m.conversation.kind==="channel"&&m.conversation.parentId===target.guildId&&m.conversation.id===target.channelId:target.guildId?m.conversation.parentId===target.guildId:protocolConversationKey(m)===protocolConversationKey({scope:target.scope,conversation:target.conversation!})));
  const blocked=(m:ProtocolIncomingMessage,principal?:string)=>lifecycleBroken||[...pendingRevocations.values()].some(target=>matchesRevocation(target,m,principal));
  let scopeCache=new WeakMap<AbortSignal,Map<string,ScopedBusinessIdentity>>();
  const touchScope=(scope:ScopedBusinessIdentity)=>{scopes.delete(scope);scopes.add(scope);};
  let closed=false;
  let links: Promise<Awaited<ReturnType<typeof createQqBotProfileLinks>>> | undefined;
  const transport=options.transport??fetch;
  const qr=createPassportQr(transport), exchange=createCredentialExchange(transport), catalog=createHoyoClient(transport);
  const openLinks=async()=>{
    if(!links){const pending=prepareProfileRoot(options.directory).then(()=>createQqBotProfileLinks(resolve(options.directory)));links=pending;void pending.catch(()=>{if(links===pending)links=undefined;});}
    return links;
  };
  const resolveProfileScope=async(message:ProtocolIncomingMessage,signal:AbortSignal,requirements:{requireLinked?:boolean}={}):Promise<ScopedBusinessIdentity|undefined>=>{
    if(closed||signal.aborted)return;
    await recoverRevocations();if(closed||signal.aborted)return;
    const raw=qqBotProfilePrincipal(message),conversationKey=protocolConversationKey(message),cacheKey=JSON.stringify([raw,conversationKey]);
    const cached=scopeCache.get(signal)??new Map<string,ScopedBusinessIdentity>();scopeCache.set(signal,cached);
    const permissions=[...new Set(options.permissions?.(message)??[])].filter(p=>p==="game-settings"||p==="host-maintenance").sort();
    const policy=JSON.stringify(permissions);
    const previous=cached.get(cacheKey);
    if(previous?.current()&&scopePolicies.get(previous)===policy){if(requirements.requireLinked&&!privateConversation(message)&&previous.principal===raw)return;touchScope(previous);return previous;}
    previous?.abort();
    const db=await openLinks(),principal=db.resolve(message,raw);
    if(blocked(message,principal))return;
    if(requirements.requireLinked&&!privateConversation(message)&&principal===raw)return;
    let scopeAlive=true;
    const generation=db.generation(message,raw),current=()=>scopeAlive&&!closed&&!signal.aborted&&!blocked(message,principal)&&db.resolve(message,raw)===principal&&db.generation(message,raw)===generation;
    const owner=`qqbot_${principal}`,dataRoot=join(resolve(options.directory),principal);
    const store=await storeAt(options.directory,principal,current);
    if(!current())return;
    // Concurrent messages may have completed the same scope while this call checked storage.
    const ready=cached.get(cacheKey);if(ready?.current()&&scopePolicies.get(ready)===policy){touchScope(ready);return ready;}
    ready?.abort();
    const realmKey=createHash("sha256").update(JSON.stringify([message.scope.adapter,message.scope.instance,message.scope.platform??null,message.scope.account])).digest("hex");
    const scope=issueScopedBusinessIdentity({realmKey,principal,conversationKey,authRevision:generation,protocolActor:message.actor,store,dataRoot,storageOwnerKey:owner,current,signal,permissions});
    scopeOrigins.set(scope,message);scopePolicies.set(scope,policy);cached.set(cacheKey,scope);touchScope(scope);
    scope.signal.addEventListener("abort",()=>{scopeAlive=false;scopes.delete(scope);if(cached.get(cacheKey)===scope)cached.delete(cacheKey);},{once:true});
    // Bound the combined live cache as well as each runtime signal's reachable entries.
    while(scopes.size>512)scopes.values().next().value!.abort();
    return scope;
  };
  const confirmedAliases=async(cap:ScopedBusinessIdentity,signal:AbortSignal,requirements:{includePrivate?:boolean}={}):Promise<readonly QqBotConfirmedProfileAlias[]>=>{
    const origin=scopeOrigins.get(cap);if(!origin||!scopes.has(cap)||!cap.current()||signal.aborted)return[];
    await recoverRevocations();await cap.verify();const db=await openLinks();
    const rows=db.confirmedContexts(origin.scope,cap.principal,requirements.includePrivate),result:QqBotConfirmedProfileAlias[]=[];
    for(const row of rows){
      const descriptor=Object.freeze({scope:Object.freeze({...row.context.scope}),conversation:Object.freeze({...row.context.conversation}),actor:row.context.actor,messageId:"",parts:[] as const});
      const current=()=>{try{return!signal.aborted&&cap.current()&&!blocked(descriptor,cap.principal)&&db.resolve(descriptor,row.alias)===cap.principal&&db.generation(descriptor,row.alias)===row.generation;}catch{return false;}};
      const verify=async()=>{if(!current())throw new DOMException("qqbot-confirmed-alias-revoked","AbortError");};
      if(current())result.push(Object.freeze({scope:descriptor.scope,conversation:descriptor.conversation,actor:descriptor.actor,conversationKey:protocolConversationKey(descriptor),authRevision:row.generation,current,verify,
        async resolveIdentity(runtimeSignal:AbortSignal){await verify();const identity=await resolveProfileScope(descriptor,runtimeSignal,{requireLinked:true});await verify();return identity;}}));
    }
    await cap.verify();return result;
  };
  const lifecycleText=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=1024&&!/[\p{Cc}\p{Cf}]/u.test(value);
  const validateLifecycle=(scope:ProtocolScope,conversation?:ProtocolConversation,actor?:string,eventId?:string)=>{
    if(scope.adapter!=="qqbot"||!lifecycleText(scope.instance)||!lifecycleText(scope.account)||scope.platform!==undefined&&!lifecycleText(scope.platform)||
      actor!==undefined&&!lifecycleText(actor)||eventId!==undefined&&!lifecycleText(eventId)||conversation&&(!["private","group","channel","temporary"].includes(conversation.kind)||!lifecycleText(conversation.id)||conversation.parentId!==undefined&&!lifecycleText(conversation.parentId)||conversation.transportKind!==undefined&&!lifecycleText(conversation.transportKind)))throw new Error("qqbot-lifecycle-scope");
  };
  const revocationKey=(target:Revocation)=>createHash("sha256").update(JSON.stringify(target)).digest("hex");
  async function recoverRevocations(){
    if(!recovery){const pending=(async()=>{
      const directory=await prepareProfileRoot(join(options.directory,".revocations"));
      try{
      const filenames=await readdir(directory);if(filenames.length>1024)throw Error("qqbot-lifecycle-journal-limit");
      for(const filename of filenames){
        if(!/^[a-f0-9]{64}\.json$/u.test(filename))continue;
        const info=await lstat(join(directory,filename));if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||hasPublicMode(info)||info.size>16384)throw Error("qqbot-lifecycle-journal-file");
        const target=JSON.parse(await readFile(join(directory,filename),"utf8")) as Revocation;
        validateLifecycle(target.scope,target.conversation,target.actor,target.eventId);
        if(!target.conversation&&!lifecycleText(target.guildId)||target.channelId!==undefined&&!lifecycleText(target.channelId)||revocationKey(target)+".json"!==filename)throw Error("qqbot-lifecycle-journal");
        pendingRevocations.set(filename.slice(0,-5),target);
      }
      }catch(error){lifecycleBroken=true;throw error;}
    })();recovery=pending;void pending.catch(()=>{if(!lifecycleBroken&&recovery===pending)recovery=undefined;});}
    await recovery;
    for(const target of [...pendingRevocations.values()])if(!persistingRevocations.has(revocationKey(target)))await persistRevocation(target).catch(()=>{});
  }
  async function persistRevocation(target:Revocation):Promise<boolean>{
    const key=revocationKey(target),previous=persistingRevocations.get(key);if(previous)return previous;
    const promise=(async()=>{
      let db:Awaited<ReturnType<typeof createQqBotProfileLinks>>|undefined;
      try{db=await openLinks();if(db.wasRevoked(target.scope,target.eventId)&&!pendingRevocations.has(key))return false;}catch{}
      pendingRevocations.set(key,target);
      for(const cap of scopes){const origin=scopeOrigins.get(cap);if(origin&&matchesRevocation(target,origin,cap.principal))cap.abort();}
      if(target.privateOwner)for(const [runningKey,cancel]of running)if(runningKey.startsWith(target.privateOwner+":"))cancel.abort();
      const directory=await prepareProfileRoot(join(options.directory,".revocations")),path=join(directory,key+".json"),staged=join(directory,key+"."+crypto.randomUUID()+".tmp");
      try{await writeFile(staged,JSON.stringify(target),{mode:0o600,flag:"wx"});await rename(staged,path);}finally{await rm(staged,{force:true});}
      db??=await openLinks();const changed=db.revoke(target);
      await rm(path,{force:true});pendingRevocations.delete(key);for(const cap of scopes)cap.current();return changed;
    })();persistingRevocations.set(key,promise);void promise.finally(()=>{if(persistingRevocations.get(key)===promise)persistingRevocations.delete(key);}).catch(()=>{});return promise;
  }
  const revokeProtocolScope=async(scope:ProtocolScope,conversation:ProtocolConversation,actor?:string,notice:{eventId?:string}={})=>{
    validateLifecycle(scope,conversation,actor,notice.eventId);if(closed)return false;
    const message:ProtocolIncomingMessage={scope,conversation,actor:actor??"",messageId:"",parts:[]};
    const principal=actor===undefined?undefined:qqBotProfilePrincipal(message),privateOwner=principal&&privateConversation(message)?principal:undefined;
    await recoverRevocations();return persistRevocation({scope,conversation,actor,principal,privateOwner,eventId:notice.eventId});
  };
  const revokeProtocolGuild=async(scope:ProtocolScope,guildId:string,actor?:string,notice:{eventId?:string}={})=>{
    validateLifecycle(scope,undefined,actor,notice.eventId);if(!lifecycleText(guildId))throw new Error("qqbot-lifecycle-scope");if(closed)return false;
    await recoverRevocations();return persistRevocation({scope,guildId,actor,eventId:notice.eventId});
  };
  const revokeProtocolChannel=async(scope:ProtocolScope,guildId:string,channelId:string,notice:{eventId?:string}={})=>{
    validateLifecycle(scope,undefined,undefined,notice.eventId);if(!lifecycleText(guildId)||!lifecycleText(channelId))throw new Error("qqbot-lifecycle-scope");if(closed)return false;
    await recoverRevocations();return persistRevocation({scope,guildId,channelId,eventId:notice.eventId});
  };
  const login=options.login??(async(slot,send,signal,verify)=>{
    const created=await qr.create(slot.device,{signal});
    const card=await (options.renderQRCode??renderQqBotLoginQr)(created.url,slot.profileId);
    await verify();
    const receipt=await send([{type:"image",bytes:card.png,name:"login.png"}]);
    if(receipt.status!=="accepted")throw new Error("qqbot-profile-qr-delivery");
    try {
    const deadline=Math.min(Date.now()+120_000,created.expiresAt??Infinity);
    while(Date.now()<deadline){
      await new Promise<void>((resolve,reject)=>{const timer=setTimeout(done,1500);function done(){signal.removeEventListener("abort",abort);resolve();}function abort(){clearTimeout(timer);reject(new DOMException("Aborted","AbortError"));}signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();});
      signal.throwIfAborted();await verify();const result=await qr.poll(created,{signal});
      if(result.status==="cancelled" || result.status==="expired")break;
      if(result.status!=="confirmed")continue;
      const {stuid,stoken,mid=""}=result.credentials;
      const context:ProfileAccountContext={qq:slot.qq,profileId:slot.profileId,device:slot.device,revision:slot.revision??"",account:{stuid,ltuid:stuid,stoken,mid,cookie:"",stokenCookie:"",ltoken:""}};
      const credentials=await exchange(context,{signal,verifyProfile:verify});
      const roles=await catalog.fetchRoleCatalog({...context,account:{...context.account,cookie:credentials.cookie}},signal).catch(()=>undefined);
      await verify();return {stuid,stoken,mid,credentials,roles};
    }
    throw new Error("qqbot-profile-login-expired");
    } finally { if(receipt.messageId) await send.recall?.(receipt.messageId).catch(()=>undefined); }
  });
  const handle=async(message:ProtocolIncomingMessage,input:string,signal:AbortSignal,send:Send):Promise<boolean>=>{
    if(closed||signal.aborted)return true;
    input=input.trim().replace(/^[*＊]/u,"#星铁").replace(/^[%％]/u,"#绝区零");
    if(/^(?:#?全部)?体力[1-9\d]*$/u.test(input))input="#"+input.replace(/^#?全部/u,"");
    input=input.replace(/^#全部体力/u,"#体力").replace(/^#(原神|星铁|绝区零)绑定\s+/u,"#绑定$1 ");
    const command=/^#(?:(扫码登录|登录|取消登录|档案|角色列表|刷新角色|删除登录)([1-9]\d{0,2})?|绑定(原神|星铁|绝区零|星布谷地|谷地)\s+(\d{6,12})(?:\s+([1-9]\d{0,2}))?|((?:原神|星铁|绝区零)?体力)([1-9]\d{0,2})?)$/u.exec(input.trim());
    if(!command && !/^#(?:关联档案|确认关联|取消关联|关联列表|解除关联)(?:\s|$)/u.test(input))return false;
    if(signal.aborted)return true;
    let linkStore: Awaited<ReturnType<typeof createQqBotProfileLinks>>;
    const rawPrincipal=qqBotProfilePrincipal(message);
    try {
      await recoverRevocations();linkStore=await openLinks();
      if(blocked(message,linkStore.resolve(message,rawPrincipal))){await send([{type:"text",text:text("qqbot-profile.missing")}]);return true;}
    } catch { if(!signal.aborted)await send([{type:"text",text:text("qqbot-profile.missing")}]);return true; }
    if(closed||signal.aborted)return true;
    const pairing=linkStore.handle(message,input,rawPrincipal);
    for(const scope of scopes)scope.current();
    if(pairing!==undefined){if(!signal.aborted)await send([{type:"text",text:pairing}]);return true;}
    if(!command)return false;
    const key=linkStore.resolve(message,rawPrincipal),generation=linkStore.generation(message,rawPrincipal),owner=`qqbot_${key}`;
    const current=()=>!closed&&!signal.aborted&&!blocked(message,key)&&linkStore.resolve(message,rawPrincipal)===key&&linkStore.generation(message,rawPrincipal)===generation;
    const scopedSend:Send=Object.assign(async(parts:readonly ProtocolReplyPart[]):Promise<ProtocolReceipt>=>current()?send(parts):{status:"rejected"},
      {recall:send.recall?.bind(send)});
    const say=async(text:string)=>{if(current())await scopedSend([{type:"text",text}]);};
    if(signal.aborted)return true;
    const mutation=["扫码登录","登录","取消登录","删除登录","刷新角色"].includes(command[1]??"") || !!command[3];
    if(mutation&&!privateConversation(message)){await say(text("qqbot-profile.private-required"));return true;}
    const id=Number(command[2]??command[5]??command[7]??1);if(id>MAX_PROFILE_ID){await say(text("qqbot-profile.invalid-profile"));return true;}
    const sessionKey=`${key}:${id}`;
    try{
      const profiles=await storeAt(options.directory,key,current);
      if(command[1]==="取消登录"){running.get(sessionKey)?.abort();await say(text("qqbot-profile.cancelled"));return true;}
      if(command[1]==="登录" || command[1]==="扫码登录"){
        if(running.has(sessionKey)){await say(text("qqbot-profile.busy"));return true;}
        const cancel=new AbortController();running.set(sessionKey,cancel);
        const active=AbortSignal.any([signal,cancel.signal]);
        try{
          const slot=await profiles.openLoginSlot(owner,id);
          const verify=async()=>{active.throwIfAborted();await profiles.verifyLoginSlot(slot);active.throwIfAborted();};
          await verify();const result=await login(slot,scopedSend,active,verify);await verify();
          await profiles.saveLogin(slot,result,active);await say(text("qqbot-profile.login-success",{id}));
        }catch{if(!active.aborted)await say(text("qqbot-profile.login-failed"));}
        finally{running.delete(sessionKey);}return true;
      }
      if(command[1]==="删除登录"){running.get(sessionKey)?.abort();await profiles.clearLogin(owner,id);await say(text("qqbot-profile.deleted",{id}));return true;}
      if(command[1]==="刷新角色"){
        const source=await profiles.checkinAccountContext(owner,id);
        const roles=await catalog.fetchRoleCatalog(source,signal);signal.throwIfAborted();
        if(!current())return true;
        await profiles.saveRoles(owner,id,source.revision,roles);await say(text("qqbot-profile.roles-refreshed"));return true;
      }
      if(command[3]==="星布谷地"||command[3]==="谷地"){
        const catalog=await profiles.planetRoleCatalog(owner,id);
        await profiles.selectPlanetRole(owner,id,command[4]!,catalog.revision,signal,current);
        await say(text("qqbot-profile.role-selected",{id,game:"星布谷地"}));return true;
      }
      if(command[3]){
        const game=gameNames[command[3] as keyof typeof gameNames],uid=command[4]!;
        const roles=await profiles.roleCatalog(owner,id);
        await profiles.selectCatalogRole(owner,id,game,uid,roles.revision,signal,current);
        await say(text("qqbot-profile.role-selected",{id,game:command[3]}));return true;
      }
      if(command[6]){
        if(options.notes){await say(await options.notes(profiles,id,signal,owner));return true;}
        const prefix=command[6].replace("体力","") as keyof typeof gameNames;
        const games:Game[]=prefix?[gameNames[prefix]]:["gs","sr","zzz"];
        const {sources,verifyReadOnly}=await profiles.requestContextsForRead(owner,id,games);
        const notes=await createProfileHoyoClient(profiles,transport).fetchDailyNotes(sources,{signal,verifyReadOnly});
        await verifyReadOnly?.();
        await say(notes.map((r,i)=>r.status==="fulfilled"?text("qqbot-profile.note",{game:gameLabels[sources[i]!.game](),current:r.value.stamina.current,max:r.value.stamina.max,recovery:r.value.recoveryText?" · "+r.value.recoveryText:""}):text("qqbot-profile.note-failed",{game:gameLabels[sources[i]!.game]()})).join("\n")||text("qqbot-profile.no-roles"));return true;
      }
      const info=await profiles.describe(owner,id);
      const planet=await profiles.planetRoleCatalog(owner,id);
      const rows=Object.entries(info.roles).flatMap(([game,roles])=>roles.map(r=>text("qqbot-profile.role",{game:gameLabels[game as Game](),nickname:r.nickname??"",uid:r.uid,current:info.activeRoles[game as Game]===r.uid?text("qqbot-profile.current"):""})));
      rows.push(...planet.roles.map(r=>text("qqbot-profile.role",{game:gameLabels.planet(),nickname:r.nickname,uid:r.uid,current:planet.selected===r.uid?text("qqbot-profile.current"):""})));
      await say([text("qqbot-profile.title",{id}),info.loggedIn?text("qqbot-profile.logged-in"):text("qqbot-profile.logged-out"),...rows].join("\n"));
    }catch{if(!signal.aborted)await say(text("qqbot-profile.missing"));}
    return true;
  };
  // withProfileScope borrows the cached runtime capability; only abort/eviction/close disposes it.
  return Object.assign(handle,{resolveProfileScope,confirmedAliases,revokeProtocolScope,revokeProtocolGuild,revokeProtocolChannel,async withProfileScope<T>(message:ProtocolIncomingMessage,signal:AbortSignal,run:(scope:ScopedBusinessIdentity)=>Promise<T>){const scope=await resolveProfileScope(message,signal);if(!scope)return;await scope.verify();const result=await run(scope);await scope.verify();return result;},async close(){closed=true;for(const scope of scopes)scope.abort();scopes.clear();scopeCache=new WeakMap();for(const c of running.values())c.abort();running.clear();if(links)await links.then(db=>db.close(),()=>{});}});
}
