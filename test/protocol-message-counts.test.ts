import {expect,test} from "bun:test";
import {createMessageCounts} from "../lib/message-counts.ts";
import {createMessageStatistics} from "../lib/message-statistics.ts";
import {protocolCountScopes} from "../lib/protocol-message-counts.ts";
import {issueScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {protocolConversationKey,type ProtocolIncomingMessage} from "../lib/adapters/optional-protocol.ts";
const message:ProtocolIncomingMessage={scope:{adapter:"qqbot",instance:"endpoint",account:"app"},conversation:{kind:"group",id:"room",transportKind:"group"},actor:"openid",messageId:"message",parts:[{type:"text",text:"query"}]};
function fixture(){
 const store=new Map<string,string>(),reads:string[]=[];
 const redis={isReady:true,multi(){const writes:[string,number][]=[];return{incrBy(key:string,n:number){writes.push([key,n]);},async exec(){for(const[key,n]of writes)store.set(key,String(BigInt(store.get(key)??"0")+BigInt(n)));}};},async mGet(keys:string[]){reads.push(...keys);return keys.map(key=>store.get(key)??null);},async scan(_cursor:number,options:{MATCH:string}){const[prefix,suffix]=options.MATCH.split("*");return{cursor:0,keys:[...store.keys()].filter(key=>key.startsWith(prefix!)&&key.endsWith(suffix!))};}};
 const counts=createMessageCounts(()=>redis as never,true,()=>new Date("2026-12-10T08:00:00Z"));return{store,reads,counts};
}
test("protocol counters persist in a separate namespace and isolate actual endpoint actor and room",async()=>{
 const{store,counts}=fixture();await counts.protocol.record("receive",message,message.parts);await counts.protocol.record("send",message,[{type:"image",bytes:Buffer.from("fixture")}]);
 const scopes=protocolCountScopes(message)!;expect(await counts.protocol.read("msg",scopes.user,"total")).toEqual({receive:"1",send:"1"});
 expect(await counts.protocol.read("image",scopes.group!,"2026:12:10")).toEqual({receive:"0",send:"1"});
 for(const other of [{...message,actor:"other"},{...message,conversation:{...message.conversation,id:"other"}},{...message,scope:{...message.scope,account:"other"}}])expect(await counts.protocol.read("msg",protocolCountScopes(other)!.user,"total")).toEqual({receive:"0",send:"0"});
 expect([...store.keys()].every(key=>key.startsWith("Lotus:protocol-count:")&&!key.includes("openid")&&!key.includes("room"))).toBe(true);
 expect(await counts.protocol.read("msg",scopes.users,"total")).toEqual({receive:"1",send:"1"});
 await expect(counts.protocol.read("msg","user:42" as never,"total")).rejects.toThrow();
});
test("QQBot statistics read current protocol identity only, ignore numeric master flags and never read QQ aggregates",async()=>{
 const{store,counts,reads}=fixture();await counts.protocol.record("receive",message,message.parts);store.set("Yz:count:receive:msg:total:total","999999");
 const query=createMessageStatistics(counts,()=>new Date("2026-12-10T08:00:00Z"));
 const context={protocolMessage:message,message_type:"group" as const,isMaster:true,user_id:42,self_id:99,group_id:77};
 const result=await query("",context);expect(result).toContain("总计 收 1 发 0");expect(result).not.toContain("999999");expect(result).not.toContain("机器人 99");
 expect(await query("用户 other",context)).toContain("主人可以指定");expect(reads.every(key=>key.startsWith("Lotus:protocol-count:"))).toBe(true);
 let current=true;const cap=issueScopedBusinessIdentity({protocolActor:message.actor,realmKey:"a".repeat(64),principal:"b".repeat(64),authRevision:"test",conversationKey:protocolConversationKey(message),storageOwnerKey:"qqbot_"+"b".repeat(64),dataRoot:"/var/tmp/stats-fixture",store:{} as never,current:()=>current,signal:new AbortController().signal,permissions:["host-maintenance"]});
 expect(await query("用户 openid",{...context,profileOwner:cap})).toContain("总计 收 1 发 0");current=false;
 const before=reads.length;expect(await query("",{...context,protocolMessage:undefined,profileOwner:cap})).toContain("不可用");expect(await query("",{...context,profileOwner:cap})).toContain("不可用");expect(reads).toHaveLength(before);
});

test("real QQBot dispatcher receive and accepted send hooks feed the native system statistics query",async()=>{
 const{counts,store}=fixture();const {CommandRegistry}=await import("../lib/commands.ts");
 const {createOptionalProtocolDispatcher}=await import("../lib/adapters/optional-protocol-dispatch.ts");
 const {createModule}=await import("../plugins/system/index.ts");
 const registry=new CommandRegistry();const system=createModule({messageStatistics:createMessageStatistics(counts,()=>new Date("2026-12-10T08:00:00Z"))});
 registry.registerModule({name:"@lotus-yunzai/system",commands:{"#统计":system.commands["#统计"]}});
 const life=new AbortController(),output:string[]=[];
 const dispatch=createOptionalProtocolDispatcher(registry,()=>true,{count:(direction,origin,parts)=>counts.protocol.record(direction,origin,parts)});
 const send=async(parts:readonly import("../lib/adapters/optional-protocol.ts").ProtocolReplyPart[])=>{output.push(parts.map(part=>part.type==="text"?part.text:"").join(""));return{status:"accepted"as const,messageId:"confirmed"};};
 const input={...message,messageId:"stats-1",parts:[{type:"text"as const,text:"#统计"}]};
 await dispatch(input,life.signal,send);expect(output[0]).toContain("总计 收 1 发 0");
 await dispatch({...input,messageId:"stats-2"},life.signal,send);expect(output[1]).toContain("总计 收 2 发 1");
 expect([...store.keys()].every(key=>key.startsWith("Lotus:protocol-count:"))).toBe(true);life.abort();
});

test("accepted destination sends count their actual approved route without fabricating an incoming message",async()=>{
 const {counts}=fixture();const destination={scope:message.scope,conversation:{kind:"channel" as const,id:"approved-channel",parentId:"guild",transportKind:"guild"},actor:"approved-destination-actor"};
 await counts.protocol.record("send",destination,[{type:"image"}]);const scopes=protocolCountScopes(destination)!;
 expect(await counts.protocol.read("msg",scopes.group!,"total")).toEqual({send:"1",receive:"0"});
 expect(await counts.protocol.read("msg",protocolCountScopes(message)!.group!,"total")).toEqual({send:"0",receive:"0"});
 expect(protocolCountScopes({...destination,actor:""})).toBeUndefined();
});
