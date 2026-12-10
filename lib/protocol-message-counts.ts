import {createHash} from "node:crypto";
import type {connectStorage} from "@lotus-yunzai/storage";
import {protocolConversationKey} from "./adapters/optional-protocol.ts";
import type {ProtocolIncomingMessage} from "./adapters/optional-protocol.ts";
import {formatShanghaiDate} from "./shanghai-date.ts";
type Redis=Awaited<ReturnType<typeof connectStorage>>;
export type ProtocolCountSource=Pick<ProtocolIncomingMessage,"scope"|"conversation"|"actor">;
export type ProtocolCountDirection="receive"|"send";
export type ProtocolCountScope=`qqbot:${string}`;
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kindPattern=/^[A-Za-z0-9_-]{1,32}$/u;
const scopePattern=/^qqbot:[a-f0-9]{64}:(?:total|bot|(?:user|group):(?:[a-f0-9]{64}|\*))$/u;
const bucketPattern=/^(?:total|\d{4}(?::\d{2}(?::\d{2})?)?)$/u;
export function protocolCountScopes(message:ProtocolCountSource){
 const valid=(v:unknown)=>typeof v==="string"&&v.length>0&&v.length<=16384&&!/[\p{Cc}\p{Cf}]/u.test(v);
 if(message.scope.adapter!=="qqbot"||!valid(message.scope.instance)||!valid(message.scope.account)||!valid(message.actor)||!valid(message.conversation.id)||!["private","group","channel","temporary"].includes(message.conversation.kind))return;
 const conversationKey=protocolConversationKey(message);
 const realm=hash([message.scope.adapter,message.scope.instance,message.scope.platform??null,message.scope.account]);
 const base=`qqbot:${realm}` as const;
 return {total:`${base}:total` as ProtocolCountScope,bot:`${base}:bot` as ProtocolCountScope,
  users:`${base}:user:*` as ProtocolCountScope,groups:`${base}:group:*` as ProtocolCountScope,
  user:`${base}:user:${hash([conversationKey,message.actor])}` as ProtocolCountScope,
  ...(message.conversation.kind==="group"||message.conversation.kind==="channel"?{group:`${base}:group:${hash(conversationKey)}` as ProtocolCountScope}:{})};
}
function key(direction:ProtocolCountDirection,kind:string,scope:string,bucket:string){return `Lotus:protocol-count:${direction}:${kind}:${scope}:${bucket}`;}
export function createProtocolMessageCounts(client:()=>Redis|undefined,countSegments:boolean,now=()=>new Date()){
 const available=()=>client()?.isReady===true;
 return {available,
  async record(direction:ProtocolCountDirection,message:ProtocolCountSource,parts?:unknown){
   const redis=client(),scopes=protocolCountScopes(message);if(!redis?.isReady||!scopes)return;
   const date=now();if(!Number.isFinite(date.getTime()))throw new TypeError("invalid-protocol-count-date");
   const day=formatShanghaiDate(date).replaceAll("-",":"),buckets=[day,day.slice(0,7),day.slice(0,4),"total"];
   const kinds=new Map([["msg",1]]);
   if(countSegments)for(const part of Array.isArray(parts)?parts:[parts]){
    const kind=part&&typeof part==="object"&&"type"in part&&typeof part.type==="string"?part.type:"text";
    if(kind!=="msg"&&kindPattern.test(kind))kinds.set(kind,(kinds.get(kind)??0)+1);
   }
   const transaction=redis.multi();
   for(const[kind,count]of kinds)for(const scope of [scopes.total,scopes.bot,scopes.user,...(scopes.group?[scopes.group]:[])])for(const bucket of buckets)transaction.incrBy(key(direction,kind,scope,bucket),count);
   await transaction.exec();
  },
  async read(kind:string,scope:ProtocolCountScope,bucket:string):Promise<{receive:string;send:string}>{
   const redis=client();if(!redis?.isReady||!kindPattern.test(kind)||!scopePattern.test(scope)||!bucketPattern.test(bucket))throw new TypeError("invalid-protocol-count-query");
   if(scope.endsWith(":*")){
    const result=await Promise.all((["receive","send"]as const).map(async direction=>{
     const prefix=key(direction,kind,scope.slice(0,-1),""),head=prefix.slice(0,-1),tail=":"+bucket;const seen=new Set<string>();let cursor=0;
     do{const page=await redis.scan(cursor,{MATCH:head+"*"+tail,COUNT:1000});for(const name of page.keys){if(!name.startsWith(head)||!name.endsWith(tail))continue;const id=name.slice(head.length,-tail.length);if(/^[a-f0-9]{64}$/u.test(id))seen.add(id);}cursor=page.cursor;}while(cursor!==0);
     return String(seen.size);
    }));return {receive:result[0]!,send:result[1]!};
   }
   const [receive,send]=await redis.mGet([key("receive",kind,scope,bucket),key("send",kind,scope,bucket)]);
   const value=(v:unknown)=>typeof v==="string"&&/^\d+$/u.test(v)?v:"0";
   return {receive:value(receive),send:value(send)};
  }};
}
