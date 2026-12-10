import {readQqBotAttachment} from './qqbot-attachments.ts';
import {randomBytes} from 'node:crypto';
import {protocolBusinessSession,type ProtocolBusinessContext} from '../protocol-business-session.ts';
import {isScopedBusinessIdentity,matchesScopedBusinessIdentity,type ScopedBusinessIdentity} from '../scoped-business-identity.ts';
import type {ProtocolIncomingMessage,ProtocolReceipt,ProtocolReplyPart,ProtocolScopeOperation,ProtocolScopeOperationResult} from './optional-protocol.ts';
export interface QqBotGuildNotifyContext extends ProtocolBusinessContext {readonly isDelegated?:boolean}
export interface QqBotGuildNotifyOptions {
 readonly signal:AbortSignal;
 readonly operation:(source:ProtocolIncomingMessage,operation:ProtocolScopeOperation,signal:AbortSignal)=>Promise<ProtocolScopeOperationResult>;
 /** Must use the supplied current confirmation's genuine account, channel and reply window. */
 readonly send:(source:ProtocolIncomingMessage,parts:readonly ProtocolReplyPart[],signal:AbortSignal)=>Promise<ProtocolReceipt>;
 /** Resolves only attachments from this observed source; no arbitrary file paths or network URLs. */
 readonly resolveBody?:(source:ProtocolIncomingMessage,signal:AbortSignal)=>Promise<readonly ProtocolReplyPart[]|undefined>;
 readonly clock?:()=>number;
}
const object=(v:unknown):Record<string,unknown>|undefined=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
export function createQqBotGuildNotify(options:QqBotGuildNotifyOptions){
 const controller=new AbortController(),now=options.clock??Date.now;
 const pending=new Map<string,{owner:ScopedBusinessIdentity;token:string;expires:number;parts:readonly ProtocolReplyPart[]}>(),seen=new Map<string,Promise<string|undefined>>();
 const close=()=>{controller.abort();pending.clear();seen.clear();};options.signal.addEventListener('abort',close,{once:true});
 async function dispatch(input:string,context:QqBotGuildNotifyContext):Promise<string|undefined>{
  for(const [key,row] of pending)if(row.expires<=now())pending.delete(key);
  const start=/^#发通知(?:\s|$)/u.test(input),confirm=/^#(确认|取消)频道通知 ([a-f0-9]{12})$/u.exec(input.trim());if(!start&&!confirm)return;
  const source=context.protocolMessage,session=protocolBusinessSession(context),owner=context.profileOwner;
  if(!source||!session||context.isDelegated||controller.signal.aborted||options.signal.aborted||!session.current())return;
  if(source.conversation.kind!=='channel'||source.conversation.transportKind!=='guild'||!source.conversation.parentId)return '此通知功能用于 QQ 频道；当前 QQ 群没有已核实的全员提及发送合同。';
  const key=JSON.stringify([session.key,source.messageId]);if(seen.has(key))return seen.get(key)!;
  const result=run().catch(()=>'当前会话或平台状态未核实，未自动重试通知发送。');seen.set(key,result);if(seen.size>2048)seen.delete(seen.keys().next().value!);return result;
  async function run():Promise<string>{
   const signal=AbortSignal.any([options.signal,controller.signal,session!.signal]);
   const active=()=>!signal.aborted&&session!.current()&&!!owner&&isScopedBusinessIdentity(owner)&&matchesScopedBusinessIdentity(owner,source!)&&owner.current()&&owner.allows('host-maintenance');
   const authorize=async()=>{
    if(!active())return false;await session!.verify();
    const member=await options.operation(source!,{type:'guild.member',memberId:source!.actor},signal),self=await options.operation(source!,{type:'guild.self'},signal);
    const actorRoles=member.status==='ok'?object(member.data)?.roles:undefined,botId=self.status==='ok'?object(self.data)?.id:undefined;
    if(member.status!=='ok'||self.status!=='ok'||!Array.isArray(actorRoles)||!actorRoles.some(r=>r==='2'||r==='4')||typeof botId!=='string'||!botId||!active())return false;
    const bot=await options.operation(source!,{type:'guild.member',memberId:botId},signal),roles=bot.status==='ok'?object(bot.data)?.roles:undefined;
    return bot.status==='ok'&&Array.isArray(roles)&&roles.some(r=>r==='2'||r==='4')&&active();
   };
   const row=pending.get(session!.key);
   if(confirm){
    if(!row||row.owner.authRevision!==owner?.authRevision||row.owner.owner!==owner?.owner||!row.owner.current()||row.token!==confirm[2]||row.expires<=now())return '确认已失效或不属于当前会话，请重新发送 #发通知。';
    pending.delete(session!.key); // Once-only claim precedes authorization and all writes.
    if(confirm[1]==='取消')return '已取消频道通知。';
    if(!await authorize())return '未核实当前操作员授权及操作者、Bot 的频道管理员身份，未发送。';
    let result:ProtocolReceipt;try{result=await options.send(source!,[{type:'mention',id:'all'},...row.parts],signal);}catch{return '发送结果未确认；不会自动重发，请先查看频道消息。';}
    return !active()?'发送结果未确认；不会自动重发，请先查看频道消息。':result.status==='accepted'?'平台已确认频道通知发送。':result.status==='unknown'?'发送结果未确认；不会自动重发，请先查看频道消息。':'平台拒绝或未开放频道通知发送，未重试。';
   }
   if(!await authorize())return '未核实当前操作员授权及操作者、Bot 的频道管理员身份，未发送。';
   let parts:readonly ProtocolReplyPart[]|undefined;
   if(options.resolveBody)parts=await options.resolveBody(source!,signal);
   else {const resolved:ProtocolReplyPart[]=[];for(const part of source!.parts){
    if(part.type==='text'||part.type==='mention'){resolved.push(part);continue;}
    if(part.type==='file')return '频道通知不支持此附件格式，未发送。';
    const bytes=await readQqBotAttachment(source!,part,signal);if(!bytes||!active())return '通知附件读取失败，未发送。';
    resolved.push({type:part.type,bytes,name:part.name??(part.type==='image'?'notice.png':part.type==='audio'?'notice.amr':'notice.mp4')});
   }parts=resolved;}
   if(!parts?.length||parts.length>16)return '通知正文为空或过多。';
   const prefix='#发通知';let left=prefix.length;const cleaned:ProtocolReplyPart[]=[];
   for(const part of parts){
    if(part.type==='mention'&&part.id==='all')continue;
    if(left){
     if(part.type!=='text')return '无法识别通知正文前缀，未发送。';
     const text=left===prefix.length?part.text.trimStart():part.text,amount=Math.min(left,text.length);
     if(text.slice(0,amount)!==prefix.slice(prefix.length-left,prefix.length-left+amount))return '无法识别通知正文前缀，未发送。';
     left-=amount;const body=text.slice(amount).trimStart();if(body)cleaned.push({type:'text',text:body});
    }else cleaned.push(part);
   }
   let mediaBytes=0;
   for(const part of cleaned){
    if(part.type==='text')continue;
    if(!['image','audio','video'].includes(part.type)||!('bytes' in part)||!(part.bytes instanceof Uint8Array)||!part.bytes.length||part.bytes.length>16*1024*1024||!('name' in part)||typeof part.name!=='string'||/[\\/\p{Cc}]/u.test(part.name))return '通知格式或附件不符合安全限制，未发送。';
    mediaBytes+=part.bytes.length;
   }
   if(mediaBytes>24*1024*1024)return '通知附件超过大小限制，未发送。';
   if(left||!cleaned.length||cleaned.some(p=>p.type==='mention')||cleaned.some(p=>p.type==='text'&&(p.text.length>16000||/[\u0000-\u0008]/u.test(p.text)))||!active())return '通知正文为空、包含额外提及或超过限制，未发送。';
   const token=randomBytes(6).toString('hex');pending.set(session!.key,{owner:owner!,token,expires:now()+120000,parts:structuredClone(cleaned)});
   const bytes=()=>[...pending.values()].reduce((sum,row)=>sum+row.parts.reduce((sum,part)=>sum+('bytes' in part?part.bytes.byteLength:part.type==='text'?Buffer.byteLength(part.text):0),0),0);
   while(pending.size>128||bytes()>64*1024*1024)pending.delete(pending.keys().next().value!);
   return `待确认向当前子频道发送全员通知，有效期 2 分钟。\n发送 #确认频道通知 ${token}，或 #取消频道通知 ${token}。`;
  }
 }
 return {dispatch,close(){options.signal.removeEventListener('abort',close);close();}};
}
