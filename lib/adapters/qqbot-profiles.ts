import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
const text = createTranslator("core", catalog.messages);
import { createQqBotProfileLinks } from "./qqbot-profile-links.ts";
import { createHash } from "node:crypto";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { join, resolve, parse, relative, sep } from "node:path";
import { createProfileStore, MAX_PROFILE_ID, type ProfileLoginResult, type ProfileLoginSlot, type ProfileAccountContext, type Game } from "../../packages/account/index.ts";
import { createPassportQr, createCredentialExchange, createHoyoClient, createProfileHoyoClient } from "../../packages/hoyo-client/index.ts";
import type { ProtocolIncomingMessage, ProtocolReplyPart, ProtocolReceipt, ProtocolSend } from "./optional-protocol.ts";

type Store = ReturnType<typeof createProfileStore>;
type Send = ProtocolSend;
export interface QqBotProfileOptions {
  readonly directory: string;
  readonly transport?: Parameters<typeof createProfileHoyoClient>[1];
  readonly renderQRCode?: (url: string, profileId: number) => Promise<{ png: Uint8Array }>;
  readonly login?: (slot: ProfileLoginSlot, send: Send, signal: AbortSignal, verify: () => Promise<void>) => Promise<ProfileLoginResult>;
  readonly notes?: (profiles: Store, profile: number, signal: AbortSignal) => Promise<string>;
}
/** This digest is a namespace key, never a replacement QQ number or an authority alias. */
export function qqBotProfilePrincipal(message: ProtocolIncomingMessage): string {
  const {scope,actor}=message;
  if(scope.adapter!=="qqbot" || !scope.instance || !scope.account || !actor || [scope.instance,scope.account,actor].some(v=>typeof v!=="string" || !v.length || v.length>512 || /[\p{Cc}\p{Cf}]/u.test(v)))throw new Error("qqbot-profile-identity");
  return createHash("sha256").update(JSON.stringify([scope.adapter,scope.instance,scope.platform??null,scope.account,message.conversation.transportKind??message.conversation.kind,message.conversation.transportKind==="dm"?(message.conversation.parentId??message.conversation.id):null,message.conversation.kind==="group"||message.conversation.kind==="channel"?message.conversation.id:null,actor])).digest("hex");
}
async function storeAt(root: string, principal: string) {
  if(!/^[a-f0-9]{64}$/u.test(principal))throw new Error("qqbot-profile-principal");
  const base=resolve(root); let current=parse(base).root;
  for(const component of relative(current,base).split(sep).filter(Boolean)){
    current=join(current,component);let info=await lstat(current).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;});
    if(!info){await mkdir(current,{mode:0o700}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="EEXIST")throw e;});info=await lstat(current);}
    if(!info.isDirectory() || info.isSymbolicLink() || await realpath(current)!==current)throw new Error("qqbot-profile-path");
  }
  if(await realpath(base)!==base || !(await lstat(base)).isDirectory() || ((await lstat(base)).mode&0o077))throw new Error("qqbot-profile-path");
  const path=join(base,principal);await mkdir(path,{mode:0o700}).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="EEXIST")throw e;});
  const stat=await lstat(path);
  if(!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode&0o077) || await realpath(path)!==path)throw new Error("qqbot-profile-path");
  return createProfileStore(path);
}
export async function renderQqBotLoginQr(url:string,profileId:number,generatedAt=new Date().toLocaleString("sv-SE",{hour12:false})) {
  const QRCode=await import("qrcode");
  const qrPng=await QRCode.default.toBuffer(url,{margin:1,scale:10,errorCorrectionLevel:"M"});
  const { renderPassportQrCard }=await import("@lotus-yunzai/skia/passport-qr");
  return renderPassportQrCard({profileId,qrPng,generatedAt},{mode:"gpu"});
}
const privateConversation=(m:ProtocolIncomingMessage)=>m.conversation.kind==="private" && ["c2c","dm"].includes(m.conversation.transportKind??"");
const gameLabels={gs:()=>text("qqbot-profile.game-gs"),sr:()=>text("qqbot-profile.game-sr"),zzz:()=>text("qqbot-profile.game-zzz"),planet:()=>text("qqbot-profile.game-planet")} as const;
const gameNames={原神:"gs",星铁:"sr",绝区零:"zzz"} as const;
export function createQqBotProfileCommands(options: QqBotProfileOptions) {
  const running=new Map<string,AbortController>();
  let closed=false;
  let links: Promise<Awaited<ReturnType<typeof createQqBotProfileLinks>>> | undefined;
  const transport=options.transport??fetch;
  const qr=createPassportQr(transport), exchange=createCredentialExchange(transport), catalog=createHoyoClient(transport);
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
      const context:ProfileAccountContext={qq:"1",profileId:slot.profileId,device:slot.device,revision:slot.revision??"",account:{stuid,ltuid:stuid,stoken,mid,cookie:"",stokenCookie:"",ltoken:""}};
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
      if(!links){
        const pending=storeAt(options.directory,rawPrincipal).then(()=>createQqBotProfileLinks(resolve(options.directory)));
        links=pending;void pending.catch(()=>{if(links===pending)links=undefined;});
      }
      linkStore=await links;
    } catch { if(!signal.aborted)await send([{type:"text",text:text("qqbot-profile.missing")}]);return true; }
    if(closed||signal.aborted)return true;
    const pairing=linkStore.handle(message,input,rawPrincipal);
    if(pairing!==undefined){if(!signal.aborted)await send([{type:"text",text:pairing}]);return true;}
    if(!command)return false;
    const key=linkStore.resolve(message,rawPrincipal);
    const current=()=>!closed&&!signal.aborted&&linkStore.resolve(message,rawPrincipal)===key;
    const scopedSend:Send=Object.assign(async(parts:readonly ProtocolReplyPart[]):Promise<ProtocolReceipt>=>current()?send(parts):{status:"rejected"},
      {recall:send.recall?.bind(send)});
    const say=async(text:string)=>{if(current())await scopedSend([{type:"text",text}]);};
    if(signal.aborted)return true;
    const mutation=["扫码登录","登录","取消登录","删除登录","刷新角色"].includes(command[1]??"") || !!command[3];
    if(mutation&&!privateConversation(message)){await say(text("qqbot-profile.private-required"));return true;}
    const id=Number(command[2]??command[5]??command[7]??1);if(id>MAX_PROFILE_ID){await say(text("qqbot-profile.invalid-profile"));return true;}
    const sessionKey=`${key}:${id}`;
    try{
      const profiles=await storeAt(options.directory,key);
      if(command[1]==="取消登录"){running.get(sessionKey)?.abort();await say(text("qqbot-profile.cancelled"));return true;}
      if(command[1]==="登录" || command[1]==="扫码登录"){
        if(running.has(sessionKey)){await say(text("qqbot-profile.busy"));return true;}
        const cancel=new AbortController();running.set(sessionKey,cancel);
        const active=AbortSignal.any([signal,cancel.signal]);
        try{
          const slot=await profiles.openLoginSlot("1",id);
          const verify=async()=>{active.throwIfAborted();await profiles.verifyLoginSlot(slot);active.throwIfAborted();};
          await verify();const result=await login(slot,scopedSend,active,verify);await verify();
          await profiles.saveLogin(slot,result,active);await say(text("qqbot-profile.login-success",{id}));
        }catch{if(!active.aborted)await say(text("qqbot-profile.login-failed"));}
        finally{running.delete(sessionKey);}return true;
      }
      if(command[1]==="删除登录"){running.get(sessionKey)?.abort();await profiles.clearLogin("1",id);await say(text("qqbot-profile.deleted",{id}));return true;}
      if(command[1]==="刷新角色"){
        const source=await profiles.checkinAccountContext("1",id);
        const roles=await catalog.fetchRoleCatalog(source,signal);signal.throwIfAborted();
        if(!current())return true;
        await profiles.saveRoles("1",id,source.revision,roles);await say(text("qqbot-profile.roles-refreshed"));return true;
      }
      if(command[3]==="星布谷地"||command[3]==="谷地"){
        const catalog=await profiles.planetRoleCatalog("1",id);
        await profiles.selectPlanetRole("1",id,command[4]!,catalog.revision,signal,current);
        await say(text("qqbot-profile.role-selected",{id,game:"星布谷地"}));return true;
      }
      if(command[3]){
        const game=gameNames[command[3] as keyof typeof gameNames],uid=command[4]!;
        const roles=await profiles.roleCatalog("1",id);
        await profiles.selectCatalogRole("1",id,game,uid,roles.revision,signal,current);
        await say(text("qqbot-profile.role-selected",{id,game:command[3]}));return true;
      }
      if(command[6]){
        if(options.notes){await say(await options.notes(profiles,id,signal));return true;}
        const prefix=command[6].replace("体力","") as keyof typeof gameNames;
        const games:Game[]=prefix?[gameNames[prefix]]:["gs","sr","zzz"];
        const {sources,verifyReadOnly}=await profiles.requestContextsForRead("1",id,games);
        const notes=await createProfileHoyoClient(profiles,transport).fetchDailyNotes(sources,{signal,verifyReadOnly});
        await verifyReadOnly?.();
        await say(notes.map((r,i)=>r.status==="fulfilled"?text("qqbot-profile.note",{game:gameLabels[sources[i]!.game](),current:r.value.stamina.current,max:r.value.stamina.max,recovery:r.value.recoveryText?" · "+r.value.recoveryText:""}):text("qqbot-profile.note-failed",{game:gameLabels[sources[i]!.game]()})).join("\n")||text("qqbot-profile.no-roles"));return true;
      }
      const info=await profiles.describe("1",id);
      const planet=await profiles.planetRoleCatalog("1",id);
      const rows=Object.entries(info.roles).flatMap(([game,roles])=>roles.map(r=>text("qqbot-profile.role",{game:gameLabels[game as Game](),nickname:r.nickname??"",uid:r.uid,current:info.activeRoles[game as Game]===r.uid?text("qqbot-profile.current"):""})));
      rows.push(...planet.roles.map(r=>text("qqbot-profile.role",{game:gameLabels.planet(),nickname:r.nickname,uid:r.uid,current:planet.selected===r.uid?text("qqbot-profile.current"):""})));
      await say([text("qqbot-profile.title",{id}),info.loggedIn?text("qqbot-profile.logged-in"):text("qqbot-profile.logged-out"),...rows].join("\n"));
    }catch{if(!signal.aborted)await say(text("qqbot-profile.missing"));}
    return true;
  };
  return Object.assign(handle,{async close(){closed=true;for(const c of running.values())c.abort();running.clear();if(links)await links.then(db=>db.close(),()=>{});}});
}
