import { hasPublicMode, samePath } from "../private-path.ts";
import {createHash,randomBytes} from "node:crypto";
import {mkdir,lstat,realpath,readFile,open,rename,rm} from "node:fs/promises";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {matchesScopedBusinessIdentity} from "../scoped-business-identity.ts";
import {protocolBusinessSession,type ProtocolBusinessContext} from "../protocol-business-session.ts";
import {protocolConversationKey,type ProtocolIncomingMessage,type ProtocolProactiveTarget,type ProtocolReplyPart,type ProtocolReceipt,type ProtocolSend,type ProtocolScopeOperationResult} from "./optional-protocol.ts";
import type {QqBotNotice} from "../../adapters/qqbot/index.ts";

export type QqBotNoticeCategory="member"|"bot"|"friend"|"request"|"admin"|"guild"|"permission"|"welcome"|"departure";
type Category=QqBotNoticeCategory;
interface Subscription {readonly key:string;readonly revision:string;readonly category:Category;readonly source:ProtocolIncomingMessage;readonly target:ProtocolProactiveTarget}
interface State {version:1;subscriptions:Subscription[];blocked:string[];seen:Record<string,number>;roles:Record<string,boolean>}
const categories=new Set<Category>(["member","bot","friend","request","admin","guild","permission","welcome","departure"]);
const categoryNames:Readonly<Record<Category,string>>={member:"成员变动",bot:"机器人进退群",friend:"好友关系",request:"入群申请",admin:"管理员变化",guild:"频道变动",permission:"消息接收变动",welcome:"进群欢迎",departure:"离群提醒"};
const labels:Readonly<Record<string,Category>>={群成员变动:"member",群聊列表变动:"bot",好友列表变动:"friend",加群申请:"request",群管理变动:"admin",频道变动:"guild",消息接收变动:"permission"};
const empty=():State=>({version:1,subscriptions:[],blocked:[],seen:{},roles:{}});
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const object=(value:unknown):Record<string,unknown>|undefined=>!!value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
const id=(value:unknown):value is string=>typeof value==="string"&&!!value.length&&value.length<=8192&&!/[\p{Cc}\p{Cf}]/u.test(value)&&value.trim()===value;
const conversationKey=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=16384&&!/[\p{Cc}\p{Cf}]/u.test(value);
const text=(value:unknown,limit=180)=>typeof value==="string"?[...value.replace(/[\p{Cc}\p{Cf}]/gu," ")].slice(0,limit).join(""):"";
const realm=(scope:ProtocolIncomingMessage["scope"])=>JSON.stringify([scope.adapter,scope.instance,scope.platform,scope.account]);
const subscriptionKey=(source:ProtocolIncomingMessage,category:Category)=>hash([targetKey(source),category==="welcome"||category==="departure"?"conversation-singleton":source.actor,category]);
const targetKey=(target:Pick<ProtocolProactiveTarget,"scope"|"conversation">)=>protocolConversationKey(target);
function validSource(input:unknown):input is ProtocolIncomingMessage {
 const row=object(input),scope=object(row?.scope),conversation=object(row?.conversation);
 return !!scope&&scope.adapter==="qqbot"&&scope.platform==="qq"&&[scope.instance,scope.account,row?.actor,row?.messageId,conversation?.id].every(id)&&
  ["c2c","dm","group","guild"].includes(String(conversation?.transportKind))&&
  (conversation?.transportKind==="c2c"?conversation.kind==="private"&&conversation.id===row?.actor&&conversation.parentId===undefined:conversation?.transportKind==="dm"?conversation.kind==="private"&&(conversation.parentId===undefined||id(conversation.parentId)):conversation?.transportKind==="group"?conversation.kind==="group":conversation?.kind==="channel"&&id(conversation.parentId))&&Array.isArray(row?.parts)&&row.parts.length===0;
}
function validSubscription(input:unknown):input is Subscription {
 const row=object(input),target=object(row?.target);
 return !!row&&typeof row.revision==="string"&&/^[a-f0-9]{32}$/u.test(row.revision)&&typeof row.key==="string"&&/^[a-f0-9]{64}$/u.test(row.key)&&categories.has(row.category as Category)&&validSource(row.source)&&!!target&&id(target.token)&&
  !!object(target.scope)&&!!object(target.conversation)&&realm(target.scope as ProtocolIncomingMessage["scope"])===realm(row.source.scope)&&targetKey(target as unknown as ProtocolProactiveTarget)===targetKey(row.source)&&row.key===subscriptionKey(row.source,row.category as Category);
}
export interface QqBotNoticeOptions {
 readonly file:URL|string;readonly signal:AbortSignal;
 /** Re-evaluate trusted local operator configuration, never privileges in the persisted JSON. */
 readonly isOperator:(source:ProtocolIncomingMessage)=>boolean;
 readonly supports?:(source:ProtocolIncomingMessage,category:QqBotNoticeCategory)=>boolean;
 readonly deliver:(target:ProtocolProactiveTarget,parts:readonly ProtocolReplyPart[],signal:AbortSignal,source:ProtocolIncomingMessage)=>Promise<ProtocolReceipt>;
 readonly readMember:(target:ProtocolProactiveTarget,memberId:string,signal:AbortSignal)=>Promise<ProtocolScopeOperationResult>;
 readonly clock?:()=>number;readonly deadlineMs?:number;
}
/** Event-driven private subscriptions. This does not create a scheduler or infer numeric QQ identities. */
export function createQqBotNotices(options:QqBotNoticeOptions){
 const duration=options.deadlineMs??20_000;if(!Number.isSafeInteger(duration)||duration<1||duration>20_000)throw Error("qqbot-notice-deadline");
 const file=resolve(typeof options.file==="string"?options.file:fileURLToPath(options.file)),directory=dirname(file),clock=options.clock??Date.now;
 const local=new AbortController(),signal=AbortSignal.any([local.signal,options.signal]);let state=empty(),closed=false,queue=Promise.resolve();
 const ready=(async()=>{await mkdir(directory,{recursive:true,mode:0o700});const folder=await lstat(directory);if(!folder.isDirectory()||folder.isSymbolicLink()||hasPublicMode(folder)||!samePath(await realpath(directory), directory))throw Error("qqbot-notice-private-path");
  const info=await lstat(file).catch(error=>{if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw error;});if(!info)return;
  if(!info.isFile()||info.isSymbolicLink()||hasPublicMode(info)||info.size>1024*1024)throw Error("qqbot-notice-private-file");
  const value=object(JSON.parse(await readFile(file,"utf8")));
  if(!value||value.version!==1||!Array.isArray(value.subscriptions)||value.subscriptions.length>256||!value.subscriptions.every(validSubscription)||new Set(value.subscriptions.map(row=>row.key)).size!==value.subscriptions.length||!Array.isArray(value.blocked)||value.blocked.length>512||!value.blocked.every(conversationKey)||!object(value.seen)||Object.keys(value.seen as object).length>2048||!Object.entries(value.seen as object).every(([key,value])=>/^[a-f0-9]{64}$/u.test(key)&&Number.isSafeInteger(value))||!object(value.roles)||Object.keys(value.roles as object).length>512||!Object.entries(value.roles as object).every(([key,value])=>/^[a-f0-9]{64}$/u.test(key)&&typeof value==="boolean"))throw Error("qqbot-notice-state");
  state=value as unknown as State;
 })();void ready.catch(()=>{});
 const active=()=>!closed&&!signal.aborted;
 const operator=(source:ProtocolIncomingMessage)=>{try{return options.isOperator(source)===true;}catch{return false;}};
 const supported=(source:ProtocolIncomingMessage,category:Category)=>{try{return options.supports?.(source,category)===true;}catch{return false;}};
 async function transaction(change:(draft:State)=>void,verify:()=>boolean=active){
  let result=false;const run=queue.catch(()=>{}).then(async()=>{await ready;if(!active()||!verify())return;
   const draft=structuredClone(state);change(draft);if(draft.subscriptions.length>256)throw Error("qqbot-notice-limit");
   draft.blocked=draft.blocked.slice(-512);draft.seen=Object.fromEntries(Object.entries(draft.seen).slice(-2048));draft.roles=Object.fromEntries(Object.entries(draft.roles).slice(-512));
   const body=JSON.stringify(draft);if(Buffer.byteLength(body)>1024*1024)throw Error("qqbot-notice-limit");
   const temporary=file+"."+randomBytes(8).toString("hex")+".tmp";let handle;
   try{handle=await open(temporary,"wx",0o600);await handle.writeFile(body);await handle.sync();await handle.close();handle=undefined;if(!active()||!verify())return;await rename(temporary,file);state=draft;result=active()&&verify();}
   finally{await handle?.close();await rm(temporary,{force:true});}
  });queue=run.then(()=>{},()=>{});await run;return result;
 }
 async function allowed(subscription:Subscription,currentSignal:AbortSignal=signal):Promise<boolean>{
  if(!active()||currentSignal.aborted||!operator(subscription.source)||!supported(subscription.source,subscription.category))return false;
  const scene=subscription.source.conversation.transportKind;if(scene==="c2c"||scene==="dm")return true;
  const member=await bounded(()=>options.readMember(subscription.target,subscription.source.actor,currentSignal),currentSignal);if(!active()||currentSignal.aborted||!operator(subscription.source)||member?.status!=="ok")return false;
  const data=object(member.data);return scene==="group"?(data?.member_openid===subscription.source.actor&&(data.member_role==="admin"||data.member_role==="owner")):
   object(data?.user)?.id===subscription.source.actor&&Array.isArray(data?.roles)&&data.roles.some(role=>role==="2"||role==="4");
 }
 async function dispatch(input:string,context:ProtocolBusinessContext&{readonly isDelegated?:boolean},send:ProtocolSend):Promise<string|undefined>{
  const configured=/^#通知设置(群成员变动|群聊列表变动|好友列表变动|加群申请|群管理变动|频道变动|消息接收变动|全部通知)(开启|关闭)$/u.exec(input.trim());
  const welcome=/^#(开启|关闭)(进群欢迎|退群提醒)$/u.exec(input.trim());if(!configured&&!welcome)return;
  const message=context.protocolMessage,cap=context.profileOwner,session=protocolBusinessSession(context);
  if(!active()||context.isDelegated||!message||!session||!cap||!matchesScopedBusinessIdentity(cap,message)||!cap.allows("host-maintenance")||!operator(message))return "当前会话没有明确的通知管理授权。";
  const isWelcome=!!welcome,enabled=(welcome?.[1]??configured?.[2])==="开启",scene=message.conversation.transportKind;
  if(isWelcome?!["group","guild"].includes(scene??""):!["c2c","dm"].includes(scene??""))return isWelcome?"请在需要欢迎或离群提醒的当前群／子频道中设置。":"请在已授权操作员的私聊中设置主人通知目标。";
  const allMode=configured?.[1]==="全部通知";
  const requested:Category[]=isWelcome?[welcome?.[2]==="进群欢迎"?"welcome":"departure"]:allMode?["member","bot","friend","request","admin","guild","permission"]:[labels[configured![1]!]!];
  const unavailable=enabled?requested.filter(category=>!supported(message,category)):[];
  const chosen=enabled&&allMode?requested.filter(category=>supported(message,category)):requested;
  if(enabled&&(!chosen.length||!allMode&&unavailable.length))return `当前连接未订阅所需事件类别（${unavailable.map(category=>categoryNames[category]).join("、")}）。请在连接配置启用对应 noticeGroups 并重新连接；本次未开启。`;
  const source:ProtocolIncomingMessage={scope:structuredClone(message.scope),conversation:structuredClone(message.conversation),actor:message.actor,messageId:message.messageId,parts:[]};
  let target:ProtocolProactiveTarget|undefined;
  if(enabled){target=send.createProactiveTarget?.();if(!target||targetKey(target)!==targetKey(source)||realm(target.scope)!==realm(source.scope))return "当前连接无法建立可验证的主动通知目标，未开启。";}
  const removalKeys=new Set(requested.map(category=>subscriptionKey(source,category)));
  const rows=chosen.map(category=>({revision:randomBytes(16).toString("hex"),key:subscriptionKey(source,category),category,source,target:target!}));
  try{
   await ready;
   if(enabled&&isWelcome&&!await allowed(rows[0]!))return "需核实当前操作者仍是群／频道管理员，未开启提醒。";
   const verify=()=>active()&&cap.current()&&cap.allows("host-maintenance")&&matchesScopedBusinessIdentity(cap,message)&&operator(source)&&session.current();
   const changed=await transaction(draft=>{draft.subscriptions=draft.subscriptions.filter(row=>!removalKeys.has(row.key));if(enabled)draft.subscriptions.push(...rows);},verify);
   if(changed&&allMode&&enabled)return `已开启当前支持的通知：${chosen.map(category=>categoryNames[category]).join("、")}，目标为当前操作员私聊。${unavailable.length?`\n未开启：${unavailable.map(category=>categoryNames[category]).join("、")}；如需使用，请在连接配置启用对应 noticeGroups 并重新连接。`:""}`;
   return changed?`${enabled?"已开启":"已关闭"}${isWelcome?welcome![2]:configured![1]}，目标为当前${isWelcome?"群／子频道":"操作员私聊"}。`:"当前会话已失效，未更改通知设置。";
  }catch{return "通知设置保存失败，未确认更改。";}
 }
 async function onNotice(notice:QqBotNotice,requestSignal:AbortSignal=signal,stateOnly=false){
  const currentSignal=AbortSignal.any([signal,requestSignal,AbortSignal.timeout(duration)]);if(!active()||currentSignal.aborted)return report("cancelled");
  if(notice.scope.adapter!=="qqbot"||notice.scope.platform!=="qq"||!id(notice.scope.instance)||!id(notice.scope.account))return report("unavailable");
  if(!await bounded(()=>ready.then(()=>true),currentSignal))return report(currentSignal.aborted?"cancelled":"unavailable");
  const category=noticeCategory(notice),identity=noticeIdentity(notice),key=identity?(stateOnly?hash(["lifecycle",identity]):identity):undefined,sameRealm=(entry:Subscription)=>realm(entry.target.scope)===realm(notice.scope);
  const roleKey=notice.guildId&&notice.subjectId?hash([realm(notice.scope),notice.guildId,notice.subjectId]):undefined;
  const newRole=notice.roles?.some(role=>role==="2"||role==="4");
  let duplicate=false,changedRole=false;
  try{const changed=await bounded(()=>transaction(draft=>{
    if(key&&draft.seen[key]!==undefined){duplicate=true;return;}
    const previousRole=roleKey?draft.roles[roleKey]:undefined;
    changedRole=notice.type==="GUILD_MEMBER_UPDATE"&&previousRole!==undefined&&newRole!==undefined&&previousRole!==newRole;
    if(notice.type==="GUILD_DELETE")draft.roles={};
    if(roleKey&&notice.type==="GUILD_MEMBER_REMOVE")delete draft.roles[roleKey];
    else if(!stateOnly&&roleKey&&newRole!==undefined)draft.roles[roleKey]=newRole;
    if(key)draft.seen[key]=clock();
    if(notice.type==="GROUP_MEMBER_REMOVE"||notice.type==="GUILD_MEMBER_REMOVE"||notice.type==="GUILD_MEMBER_UPDATE"&&notice.roles!==undefined&&!notice.roles.some(role=>role==="2"||role==="4")){
      draft.subscriptions=draft.subscriptions.filter(entry=>!sameRealm(entry)||entry.source.actor!==notice.subjectId||(notice.conversation?targetKey(entry.target)!==targetKey({scope:notice.scope,conversation:notice.conversation}):entry.target.conversation.parentId!==notice.guildId));
    }
    const remove=notice.type==="GROUP_DEL_ROBOT"||notice.type==="GUILD_DELETE"||notice.type==="CHANNEL_DELETE"||notice.type==="FRIEND_DEL";
    const reject=notice.type==="GROUP_MSG_REJECT"||notice.type==="C2C_MSG_REJECT";
    const receive=notice.type==="GROUP_MSG_RECEIVE"||notice.type==="C2C_MSG_RECEIVE";
    const matches=(entry:Subscription)=>sameRealm(entry)&&(notice.conversation?targetKey(entry.target)===targetKey(notice as {scope:ProtocolIncomingMessage["scope"];conversation:NonNullable<QqBotNotice["conversation"]>}):notice.type==="GUILD_DELETE"&&notice.guildId?entry.target.conversation.parentId===notice.guildId:notice.type==="CHANNEL_DELETE"&&notice.guildId&&notice.subjectId?entry.target.conversation.parentId===notice.guildId&&entry.target.conversation.id===notice.subjectId:false);
    if(remove)draft.subscriptions=draft.subscriptions.filter(entry=>!matches(entry));
    if(reject&&notice.conversation){const blocked=targetKey({scope:notice.scope,conversation:notice.conversation});if(!draft.blocked.includes(blocked))draft.blocked.push(blocked);}
    if(receive&&notice.conversation)draft.blocked=draft.blocked.filter(value=>value!==targetKey({scope:notice.scope,conversation:notice.conversation!}));
    for(const[id,time]of Object.entries(draft.seen))if(time<clock()-24*60*60_000)delete draft.seen[id];
   },()=>active()&&!currentSignal.aborted),currentSignal);if(!changed)return report(currentSignal.aborted?"cancelled":"unavailable");}
  catch{return report("unavailable");}
  if(duplicate)return report("duplicate");
  if(stateOnly)return report("processed");
  if(!key)return report("unidentified");
  let delivered=0,unknown=0,rejected=0,unattempted=0,skipped=0,next=0;
  const candidates=state.subscriptions.filter(entry=>{
   if(!sameRealm(entry))return false;
   const inGroup=notice.conversation?.transportKind==="group"&&entry.target.conversation.transportKind==="group"&&entry.target.conversation.id===notice.conversation.id;
   const inGuild=!!notice.guildId&&entry.target.conversation.transportKind==="guild"&&entry.target.conversation.parentId===notice.guildId;
   return entry.category==="welcome"&&(notice.type==="GROUP_MEMBER_ADD"||notice.type==="GUILD_MEMBER_ADD")&&(inGroup||inGuild)||entry.category==="departure"&&(notice.type==="GROUP_MEMBER_REMOVE"||notice.type==="GUILD_MEMBER_REMOVE")&&(inGroup||inGuild)||["c2c","dm"].includes(entry.source.conversation.transportKind??"")&&entry.category===(changedRole?"admin":category);
  });
  const live=(entry:Subscription)=>active()&&!currentSignal.aborted&&operator(entry.source)&&state.subscriptions.some(row=>row.key===entry.key&&row.revision===entry.revision)&&!state.blocked.includes(targetKey(entry.target));
  async function worker(){for(;;){
   const entry=candidates[next++];if(!entry)return;
   if(!active()||currentSignal.aborted){unattempted++;continue;}
   if(!live(entry)){rejected++;continue;}
   if(!await allowed(entry,currentSignal)||!live(entry)){if(currentSignal.aborted)unattempted++;else rejected++;continue;}
   const welcome=entry.category==="welcome";
   if(welcome){const key=targetKey(entry.target),last=welcomed.get(key);if(last!==undefined&&last>clock()-30_000){skipped++;continue;}welcomed.set(key,clock());if(welcomed.size>512)welcomed.delete(welcomed.keys().next().value!);}
   const parts:ProtocolReplyPart[]=welcome?[{type:"text",text:"欢迎 "},...(notice.subjectId?[{type:"mention"as const,id:notice.subjectId}]:[]),{type:"text",text:" 加入，聊得愉快！"}]:[{type:"text",text:formatNotice(notice,changedRole,newRole)}];
   let attempted=false;
   const receipt=await bounded(()=>{if(!live(entry))return Promise.resolve(undefined);attempted=true;return options.deliver(entry.target,parts,currentSignal,entry.source);},currentSignal);
   if(!attempted){unattempted++;continue;}
   if(!live(entry)||!receipt||receipt.status==="unknown")unknown++;else if(receipt.status==="accepted")delivered++;else rejected++;
  }}
  await Promise.all(Array.from({length:Math.min(3,candidates.length)},()=>worker()));
  return report(unknown?"unknown":unattempted||rejected&&delivered?"partial":rejected?"rejected":"processed",{delivered,unknown,rejected,unattempted,skipped});
 }
 async function canDeliver(target:ProtocolProactiveTarget):Promise<boolean>{
  try{await ready;if(!active()||target.scope.adapter!=="qqbot"||target.scope.platform!=="qq"||!id(target.scope.instance)||!id(target.scope.account)||!id(target.conversation.id))return false;
   const scene=target.conversation.transportKind;if(scene==="c2c"?target.conversation.kind!=="private"||target.conversation.parentId!==undefined:scene==="dm"?target.conversation.kind!=="private"||target.conversation.parentId!==undefined&&!id(target.conversation.parentId):scene==="group"?target.conversation.kind!=="group"||target.conversation.parentId!==undefined:scene==="guild"?target.conversation.kind!=="channel"||!id(target.conversation.parentId):true)return false;
   return !state.blocked.includes(targetKey(target));
  }catch{return false;}
 }
 const welcomed=new Map<string,number>();
 const close=async()=>{if(closed)return;closed=true;local.abort();options.signal.removeEventListener("abort",abort);welcomed.clear();await queue;};
 const abort=()=>{void close();};options.signal.addEventListener("abort",abort,{once:true});
 return{ready,dispatch,canDeliver,onNotice:(notice:QqBotNotice,active?:AbortSignal)=>onNotice(notice,active),onLifecycle:(notice:QqBotNotice,active?:AbortSignal)=>["GROUP_DEL_ROBOT","FRIEND_DEL","GUILD_DELETE","CHANNEL_DELETE","GROUP_MSG_REJECT","C2C_MSG_REJECT","GROUP_MSG_RECEIVE","C2C_MSG_RECEIVE","GROUP_MEMBER_REMOVE","GUILD_MEMBER_REMOVE","GUILD_MEMBER_UPDATE"].includes(notice.type)?onNotice(notice,active,true):Promise.resolve(report("unavailable")),close};
}
function noticeIdentity(notice:QqBotNotice):string|undefined{
 if(id(notice.eventId))return hash([realm(notice.scope),notice.type,notice.eventId]);
 if(notice.request?.id)return hash([realm(notice.scope),notice.type,notice.conversation,notice.subjectId,notice.request.id,notice.request.autoApproved??null]);
 if(notice.timestamp===undefined)return;
 return hash([realm(notice.scope),notice.type,notice.conversation,notice.guildId,notice.subjectId,notice.operatorId,notice.timestamp,notice.request?.id,notice.roles]);
}
function noticeCategory(notice:QqBotNotice):Category|undefined{
 if(["GROUP_MEMBER_ADD","GROUP_MEMBER_REMOVE","GUILD_MEMBER_ADD","GUILD_MEMBER_REMOVE"].includes(notice.type))return"member";
 if(["GROUP_ADD_ROBOT","GROUP_DEL_ROBOT","GUILD_CREATE","GUILD_DELETE"].includes(notice.type))return"bot";
 if(["FRIEND_ADD","FRIEND_DEL"].includes(notice.type))return"friend";
 if(notice.type==="GROUP_JOIN_REQUEST")return"request";
 if(["GUILD_UPDATE","CHANNEL_CREATE","CHANNEL_UPDATE","CHANNEL_DELETE"].includes(notice.type))return"guild";
 if(["GROUP_MSG_RECEIVE","GROUP_MSG_REJECT","C2C_MSG_RECEIVE","C2C_MSG_REJECT"].includes(notice.type))return"permission";
}
function formatNotice(notice:QqBotNotice,changedRole:boolean,admin:boolean|undefined):string{
 const titles:Readonly<Record<string,string>>={GROUP_MEMBER_ADD:"群成员加入",GROUP_MEMBER_REMOVE:"群成员退出",GUILD_MEMBER_ADD:"频道成员加入",GUILD_MEMBER_REMOVE:"频道成员退出",GROUP_ADD_ROBOT:"机器人加入群聊",GROUP_DEL_ROBOT:"机器人退出群聊",GUILD_CREATE:"机器人加入频道",GUILD_DELETE:"频道已不可用（被移除或解散）",FRIEND_ADD:"用户添加机器人好友",FRIEND_DEL:"用户删除机器人好友",GROUP_JOIN_REQUEST:notice.request?.autoApproved?"入群申请已自动批准":"收到入群申请",GUILD_UPDATE:"频道资料更新",CHANNEL_CREATE:"子频道创建",CHANNEL_UPDATE:"子频道更新",CHANNEL_DELETE:"子频道删除",GROUP_MSG_RECEIVE:"群主动消息接收开启",GROUP_MSG_REJECT:"群主动消息接收关闭",C2C_MSG_RECEIVE:"用户主动消息接收开启",C2C_MSG_REJECT:"用户主动消息接收关闭"};
 const lines=[`【${changedRole?admin?"频道管理员权限增加":"频道管理员权限移除":titles[notice.type]??"平台通知"}】`];
 if(notice.name)lines.push(`名称：${text(notice.name)}`);
 if(notice.conversation)lines.push(`会话 ID：${text(notice.conversation.id,512)}`);else if(notice.guildId)lines.push(`频道 ID：${text(notice.guildId,512)}`);
 if(notice.subjectId)lines.push(`成员／用户 ID：${text(notice.subjectId,512)}`);if(notice.operatorId)lines.push(`操作人 ID：${text(notice.operatorId,512)}`);
 if(notice.request){const request=notice.request;if(request.username)lines.push(`申请人：${text(request.username)}`);if(request.source)lines.push(`来源：${text(request.source)}`);if(request.riskTips)lines.push(`平台风险提示：${text(request.riskTips)}`);
  if(request.verification?.message)lines.push(`验证信息：${text(request.verification.message,300)}`);for(const item of request.verification?.questions?.slice(0,3)??[])lines.push(`问：${text(item.question,100)}\n答：${text(item.answer,150)}`);
  lines.push(request.autoApproved?"平台已自动审批，本通知不会重复审批。":"请在目标群使用 #入群申请 查询当前申请，再按序号发起审核确认。");}
 if(notice.timestamp!==undefined)lines.push(`平台时间：${text(String(notice.timestamp),80)}`);
 return lines.join("\n").slice(0,1900);
}

async function bounded<T>(run:()=>Promise<T>,signal:AbortSignal):Promise<T|undefined>{
 if(signal.aborted)return;let abort:(()=>void)|undefined;
 try{return await Promise.race([Promise.resolve().then(()=>signal.aborted?undefined:run()).catch(()=>undefined),new Promise<undefined>(resolve=>{abort=()=>resolve(undefined);signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();})]);}
 finally{if(abort)signal.removeEventListener("abort",abort);}
}

type NoticeStatus="processed"|"partial"|"unknown"|"rejected"|"duplicate"|"unidentified"|"cancelled"|"unavailable";
function report(status:NoticeStatus,counts:Partial<{delivered:number;unknown:number;rejected:number;unattempted:number;skipped:number}>={}){
 return {status,delivered:0,unknown:0,rejected:0,unattempted:0,skipped:0,...counts};
}
