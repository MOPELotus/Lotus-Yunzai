import {test,expect} from "bun:test";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createProfileStore,gameCommandProfileId} from "../packages/account/index.ts";
import {issueScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {createQqBotBusinessRuntime,type QqBotBusinessRuntimeOptions} from "../lib/adapters/qqbot-business-runtime.ts";
import type {MessageEvent,MessageReply} from "../lib/messages.ts";
import {protocolConversationKey,type ProtocolIncomingMessage} from "../lib/adapters/optional-protocol.ts";
const origin:ProtocolIncomingMessage={scope:{adapter:"qqbot",instance:"main",account:"app"},actor:"opaque",conversation:{kind:"private",transportKind:"c2c",id:"private"},messageId:"1",parts:[]};
async function fixture(inputOrigin=origin){
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-business-runtime-")),controller=new AbortController(),principal="a".repeat(64),owner=`qqbot_${principal}`;
 const cap=issueScopedBusinessIdentity({principal,realmKey:"b".repeat(64),conversationKey:protocolConversationKey(inputOrigin),protocolActor:inputOrigin.actor,authRevision:"private",store:createProfileStore(root,{scopedOwner:owner}),dataRoot:root,storageOwnerKey:owner,current:()=>true,signal:controller.signal});
 const replies:MessageReply[]=[];
 const event:MessageEvent={msg:"",post_type:"message",message_type:"private",isGroup:false,isPrivate:true,isMaster:false,raw_message:"",message:"",protocolMessage:inputOrigin,reply:async reply=>{replies.push(reply);return true;}};
 return {root,controller,cap,replies,event,async close(){controller.abort();await rm(root,{recursive:true,force:true});}};
}
test("private runtime exposes all enabled games and common services with cached modules, scoped defaults and no numeric identity",async()=>{
 const f=await fixture();let created=0,disposed=0,commonClosed=0;const observed:unknown[]=[];
 const factories:NonNullable<QqBotBusinessRuntimeOptions["factories"]>={};
 for(const game of ["genshin","starrail","zzz","planet"]as const){factories[game]=args=>{
  created++;expect(args.profileScope).toBe(f.cap);expect(args.groupBusinessDirectory).toBe(join(f.root,"clean-group-business"));expect(args.roleQFace).toBe(false);
  return{name:`@lotus-yunzai/${game}`,commands:{},dispose(){disposed++;},fallback:async(message,context)=>{
   if(message!==`#${game}`)return;observed.push(context);expect(context.user_id).toBeUndefined();expect(context.self_id).toBeUndefined();expect(context.group_id).toBeUndefined();expect(context.isMaster).toBe(false);expect(context.isBotMaster(1)).toBe(false);
   return `${game}:${context.profileOwner!.owner}:${gameCommandProfileId("gs")}`;
  },protocolTasks:{[`${game}-task`]:async context=>{await context.notify(`task:${game}:${gameCommandProfileId("gs")}`);}}};
 };}
 const commonFactory:NonNullable<NonNullable<QqBotBusinessRuntimeOptions["factories"]>["common"]>=()=>({modules:[{name:"@lotus-yunzai/qqbot-common-mock",commands:{"#默认":()=>String(gameCommandProfileId("gs"))}}],defaults:{read:async()=>({gs:2})},close(){commonClosed++;}});
 const runtime=createQqBotBusinessRuntime({groupBusinessDirectory:join(f.root,"clean-group-business"),signal:f.controller.signal,resolveScope:async()=>f.cap,transport:async()=>{throw Error("real network forbidden");},lockFile:async()=>({close(){}}),factories:{...factories,common:commonFactory}});
 try{
  for(const game of ["genshin","starrail","zzz","planet"]){expect(await runtime.handle(`#${game}`,{...f.event,user_id:123,self_id:456,group_id:789,isMaster:true})).toBe(true);expect(f.replies.at(-1)).toBe(`${game}:${f.cap.owner}:2`);}
  expect(await runtime.dispatch("#默认",f.event)).toBe("2");expect(created).toBe(4);expect(observed).toHaveLength(4);
  expect(await runtime.handle("#unknown",f.event)).toBe(false);
  const task=await runtime.worker(f.cap,"planet-task");const notified:MessageReply[]=[];await task!({payload:{},signal:f.controller.signal,notify:async reply=>{notified.push(reply);return{status:"accepted"};}});expect(notified).toEqual(["task:planet:2"]);
  expect(await runtime.worker(f.cap,"missing-task")).toBeUndefined();
  f.cap.abort();await Bun.sleep(0);expect(disposed).toBe(4);expect(commonClosed).toBe(1);await expect(task!({payload:{},signal:f.controller.signal,notify:async()=>({status:"accepted"})})).rejects.toThrow();
 }finally{await runtime.close();await f.close();}
});
test("disabled modules stay unconstructed and revocation suppresses a pending business reply",async()=>{
 const f=await fixture();const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let closed=0;
 const runtime=createQqBotBusinessRuntime({signal:f.controller.signal,resolveScope:async()=>f.cap,transport:async()=>{throw Error("network forbidden");},lockFile:async()=>({close(){}}),enabled:{common:false,starrail:false,zzz:false,planet:false},factories:{genshin:()=>({name:"@lotus-yunzai/genshin",commands:{},dispose(){closed++;},fallback:async()=>{ready.resolve();await release.promise;return"private-result";}})}});
 try{
  const pending=runtime.handle("#query",f.event);await ready.promise;f.cap.abort();release.resolve();await expect(pending).rejects.toThrow();expect(f.replies).toEqual([]);await Bun.sleep(0);expect(closed).toBe(1);
 }finally{await runtime.close();await f.close();}
});

test("default factories construct the actual four scoped game modules and common business without authenticated traffic",async()=>{
 const f=await fixture();let network=0;
 const runtime=createQqBotBusinessRuntime({signal:f.controller.signal,resolveScope:async()=>f.cap,transport:async()=>{network++;throw Error("authenticated traffic forbidden");},lockFile:async()=>({close(){}})});
 try{
  expect(await runtime.worker(f.cap,"not-a-real-task")).toBeUndefined();
  for(const type of ["qqbot-common-checkin","qqbot-common-redeem","zzz-reminder","planet.community-reminder"])expect(typeof await runtime.worker(f.cap,type)).toBe("function");
  expect(network).toBe(0);
  expect(await runtime.dispatch("#不匹配实际业务",f.event)).toBeUndefined();expect(network).toBe(0);
 }finally{await runtime.close();await f.close();}
},20_000);

test("runtime shutdown aborts a pending module construction and disposes its result",async()=>{
 const f=await fixture(),ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let disposed=0;let moduleSignal:AbortSignal|undefined;
 const runtime=createQqBotBusinessRuntime({signal:f.controller.signal,resolveScope:async()=>f.cap,transport:async()=>{throw Error("network forbidden");},lockFile:async()=>({close(){}}),enabled:{common:false,starrail:false,zzz:false,planet:false},factories:{genshin:async options=>{
  moduleSignal=options.signal;ready.resolve();await release.promise;return{name:"@lotus-yunzai/genshin",commands:{},dispose(){disposed++;}};
 }}});
 try{
  const pending=runtime.dispatch("#noop",f.event);await ready.promise;const closed=runtime.close();expect(moduleSignal!.aborted).toBe(true);release.resolve();await expect(pending).rejects.toThrow();await closed;
  expect(disposed).toBe(1);expect(await runtime.handle("#noop",f.event)).toBe(false);
 }finally{await runtime.close();await f.close();}
});

test("appended scoped modules receive trusted image readers and the latest same-conversation group provider",async()=>{
 const group:ProtocolIncomingMessage={...origin,conversation:{kind:"group",transportKind:"group",id:"group"}};
 const f=await fixture(group);let constructed=0;const observed:string[]=[];
 const runtime=createQqBotBusinessRuntime({signal:f.controller.signal,resolveScope:async()=>f.cap,transport:async()=>{throw Error("network forbidden");},lockFile:async()=>({close(){}}),enabled:{common:false,genshin:false,starrail:false,zzz:false,planet:false},
  groupProfiles:(message,cap)=>{expect(cap).toBe(f.cap);observed.push(message.messageId);return{conversationKey:cap.conversationKey,stateKey:"group-state",membership:{kind:"group",id:"group"},complete:true,current:()=>cap.current(),verify:async()=>cap.verify(),list:async()=>[],isVisible:async()=>true,setVisibility:async()=>true,groupEnabled:async()=>true,setGroupEnabled:async()=>true};},
  moduleFactories:{extension:options=>{constructed++;return{name:"@lotus-yunzai/mock-extension",commands:{},fallback:async(message,context)=>{
   if(message==="#图片"){expect(context.characterGallerySignal).toBe(f.controller.signal);return String((await context.readCharacterGalleryImages!())![0]!.length);}
   if(message==="#群"){expect(context.message_type).toBe("group");await options.groupProfiles!.list("sr");return"group-ready";}
  }};}},
 });
 try{
  expect(await runtime.handle("#图片",{...f.event,characterGallerySignal:f.controller.signal,readCharacterGalleryImages:async()=>[Uint8Array.of(1,2,3)]})).toBe(true);expect(f.replies.at(-1)).toBe("3");
  expect(await runtime.handle("#群",f.event)).toBe(true);expect(await runtime.handle("#群",{...f.event,protocolMessage:{...group,messageId:"next"}})).toBe(true);
  expect(constructed).toBe(1);expect(observed).toEqual([group.messageId,"next"]);
 }finally{await runtime.close();await f.close();}
});

test("an unlinked group operator subscribes to the real public notice module without a game account",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-public-notice-")),controller=new AbortController();
 const {createQqBotProfileCommands}=await import("../lib/adapters/qqbot-profiles.ts"),{createScopedNoticeModule}=await import("../plugins/notice/scoped-module.ts");
 const profiles=createQqBotProfileCommands({directory:join(root,"profiles"),permissions:()=>["host-maintenance"]});
 const message:ProtocolIncomingMessage={...origin,actor:"public-operator",conversation:{kind:"group",transportKind:"group",id:"public-group"}};
 const subscriptions:unknown[]=[],replies:MessageReply[]=[];
 const runtime=createQqBotBusinessRuntime({signal:controller.signal,resolveScope:profiles.resolveProfileScope,transport:async()=>{throw Error("game network forbidden");},lockFile:async()=>({close(){}}),enabled:{common:false,genshin:false,starrail:false,zzz:false,planet:false},
  moduleFactories:{notice:options=>createScopedNoticeModule(options.profileScope,{signal:options.signal,lockFile:options.lockFile,source:async()=>[]})}});
 try{
  const cap=(await profiles.resolveProfileScope(message,controller.signal))!;expect(cap.authRevision).toBe("unlinked");await expect(cap.store.describe(cap.owner,1)).rejects.toThrow();
  const event:MessageEvent={msg:"#原神开启公告推送",post_type:"message",message_type:"group",isGroup:true,isPrivate:false,isMaster:false,raw_message:"",message:"",protocolMessage:message,
   protocolDelivery:{available:true,subscribe:async task=>{subscriptions.push(task);return true;},unsubscribe:async()=>true},reply:async reply=>{replies.push(reply);return true;}};
  expect(await runtime.handle(event.msg,event)).toBe(true);expect(subscriptions).toHaveLength(1);expect(subscriptions[0]).toMatchObject({type:"notice.official-feed",scope:"conversation"});expect(String(replies.at(-1))).toContain("开启");
 }finally{await runtime.close();await profiles.close();controller.abort();await rm(root,{recursive:true,force:true});}
});
