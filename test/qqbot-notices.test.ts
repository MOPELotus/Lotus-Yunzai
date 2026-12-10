import{expect,test}from"bun:test";
import{mkdtemp,readFile,stat,rm,writeFile}from"node:fs/promises";
import{join}from"node:path";
import{tmpdir}from"node:os";
import{createQqBotNotices}from"../lib/adapters/qqbot-notices.ts";
import{issueScopedBusinessIdentity}from"../lib/scoped-business-identity.ts";
import{protocolConversationKey,type ProtocolIncomingMessage,type ProtocolProactiveTarget,type ProtocolReplyPart,type ProtocolSend}from"../lib/adapters/optional-protocol.ts";
import{qqBotProfilePrincipal}from"../lib/adapters/qqbot-profiles.ts";
import type{QqBotNotice}from"../adapters/qqbot/index.ts";
async function fixture(file?:string){
 const root=file?undefined:await mkdtemp(join(tmpdir(),"qqbot-notices-")),path=file??join(root!,"private","notices.json"),life=new AbortController();let operator=true,role="admin",receipt:"accepted"|"unknown"="accepted",now=Date.now(),seq=0,support=true;let onlyCategories:Set<string>|undefined;let roleGate:Promise<void>|undefined;let roleStarted:(()=>void)|undefined;
 const scope={adapter:"qqbot",platform:"qq",instance:"official",account:"application"}as const;const sent:{target:ProtocolProactiveTarget;parts:readonly ProtocolReplyPart[];source:ProtocolIncomingMessage}[]=[],reads:string[]=[];
 const host=createQqBotNotices({file:path,signal:life.signal,clock:()=>now,supports:(_source,category)=>support&&(!onlyCategories||onlyCategories.has(category)),isOperator:source=>operator&&source.actor==="operator/openid",deliver:async(target,parts,_active,source)=>{sent.push({target,parts,source});return receipt==="accepted"?{status:"accepted",messageId:"receipt"}:{status:"unknown"};},readMember:async(target,member)=>{reads.push(member);if(roleGate){roleStarted?.();await roleGate;}return{status:"ok",data:target.conversation.transportKind==="group"?{member_openid:member,member_role:role}:{user:{id:member},roles:role==="admin"?["2"]:["1"]}};}});
 const source=(scene:"c2c"|"dm"|"group"|"guild"="c2c"):ProtocolIncomingMessage=>({scope,actor:"operator/openid",messageId:"message/"+(++seq),parts:[],conversation:scene==="c2c"?{kind:"private",transportKind:scene,id:"operator/openid"}:scene==="dm"?{kind:"private",transportKind:scene,id:"direct/guild-id",parentId:"source/guild-id"}:scene==="group"?{kind:"group",transportKind:scene,id:"group/openid"}:{kind:"channel",transportKind:scene,id:"channel/id",parentId:"guild/id"}});
 async function configure(command:string,scene:"c2c"|"dm"|"group"|"guild"="c2c"){
  const message=source(scene),principal=qqBotProfilePrincipal(message),cap=issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal,conversationKey:protocolConversationKey(message),protocolActor:message.actor,authRevision:"unlinked",storageOwnerKey:"qqbot_"+principal,dataRoot:"/var/tmp/notice-operator",store:{}as never,signal:life.signal,current:()=>operator&&!life.signal.aborted,permissions:["host-maintenance"]});
  const send=Object.assign(async()=>({status:"accepted"as const,messageId:"receipt"}),{createProactiveTarget:()=>({scope:structuredClone(message.scope),conversation:structuredClone(message.conversation),token:"synthetic-signed-target"})})as ProtocolSend;
  return host.dispatch(command,{protocolMessage:message,profileOwner:cap},send);
 }
 const notice=(type:string,extra:Partial<QqBotNotice>={}):QqBotNotice=>({type,scope,eventId:"event/"+(++seq),conversation:{kind:"group",transportKind:"group",id:"group/openid"},subjectId:"member/openid",timestamp:Math.floor(now/1000),...extra})as QqBotNotice;
 await host.ready;
 return{root,path,life,scope,sent,reads,host,source,configure,notice,blockRole:()=>{let release!:()=>void;roleGate=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{roleStarted=resolve;});return{started,release:()=>{roleGate=undefined;roleStarted=undefined;release();}};},supports:(value:boolean)=>{support=value;},supportsOnly:(values:readonly string[])=>{onlyCategories=new Set(values);},setRole:(value:string)=>{role=value;},operator:(value:boolean)=>{operator=value;},unknown:()=>{receipt="unknown";},advance:(value:number)=>{now+=value;},async close(){await host.close();life.abort();if(root)await rm(root,{recursive:true,force:true});}};
}
test("notice targets require explicit issued operator capability and private atomic persistence",async()=>{
 const f=await fixture();try{
  expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);expect(f.sent).toHaveLength(0);
  expect(await f.configure("#通知设置群成员变动开启")).toContain("已开启");expect((await stat(f.path)).mode&0o777).toBe(0o600);
  const state=JSON.parse(await readFile(f.path,"utf8"));expect(state.subscriptions).toHaveLength(1);expect(state.subscriptions[0].source.parts).toEqual([]);expect(state.subscriptions[0].source).not.toHaveProperty("user_id");
  expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(1);expect(f.sent[0]!.target.conversation.transportKind).toBe("c2c");expect(f.sent[0]!.source.parts).toEqual([]);expect(f.sent[0]!.source.conversation.id).toBe("operator/openid");expect(f.sent[0]!.source).not.toHaveProperty("token");
  const message=f.source();expect(await f.host.dispatch("#通知设置群成员变动开启",{protocolMessage:message},{createProactiveTarget:()=>undefined}as never)).toContain("没有明确");
 }finally{await f.close();}
});
test("welcome and departure are scoped, member roles are freshly verified and no QQ avatar or kicked status is invented",async()=>{
 const f=await fixture();try{
  expect(await f.configure("#开启进群欢迎","group")).toContain("已开启");expect(await f.configure("#开启退群提醒","group")).toContain("已开启");
  const event=f.notice("GROUP_MEMBER_ADD");expect((await f.host.onNotice(event)).delivered).toBe(1);expect(f.sent[0]!.parts).toContainEqual({type:"mention",id:"member/openid"});
  expect((await f.host.onNotice(event)).status).toBe("duplicate");expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);
  const leave=f.notice("GROUP_MEMBER_REMOVE");expect((await f.host.onNotice(leave)).delivered).toBe(1);const body=JSON.stringify(f.sent.at(-1)!.parts);expect(body).toContain("退出");expect(body).not.toContain("被踢");expect(body).not.toContain("qlogo");
  f.advance(31000);f.setRole("member");expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);expect(f.reads.length).toBeGreaterThan(2);
  expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD",{conversation:{kind:"group",transportKind:"group",id:"different/group"}}))).delivered).toBe(0);
 }finally{await f.close();}
});
test("unknown delivery is recorded before sending and is not replayed after restart",async()=>{
 const f=await fixture();let restored:Awaited<ReturnType<typeof fixture>>|undefined;try{
  await f.configure("#通知设置群成员变动开启");f.unknown();const notice=f.notice("GROUP_MEMBER_ADD");expect((await f.host.onNotice(notice)).status).toBe("unknown");expect(f.sent).toHaveLength(1);await f.host.close();
  restored=await fixture(f.path);expect((await restored.host.onNotice(notice)).status).toBe("duplicate");expect(restored.sent).toHaveLength(0);
 }finally{await restored?.close();await f.close();}
});
test("platform reject blocks existing targets and receive only resumes subscriptions that were already enabled",async()=>{
 const f=await fixture();try{
  await f.configure("#开启退群提醒","group");await f.host.onNotice(f.notice("GROUP_MSG_REJECT"));expect((await f.host.onNotice(f.notice("GROUP_MEMBER_REMOVE"))).delivered).toBe(0);
  await f.host.onNotice(f.notice("GROUP_MSG_RECEIVE"));expect((await f.host.onNotice(f.notice("GROUP_MEMBER_REMOVE"))).delivered).toBe(1);
  await f.configure("#关闭退群提醒","group");await f.host.onNotice(f.notice("GROUP_MSG_RECEIVE"));expect((await f.host.onNotice(f.notice("GROUP_MEMBER_REMOVE"))).delivered).toBe(0);
 }finally{await f.close();}
});
test("removal revokes group targets while unrelated owner subscriptions retain accurate lifecycle notices",async()=>{
 const f=await fixture();try{
  await f.configure("#开启进群欢迎","group");await f.configure("#通知设置群聊列表变动开启");const result=await f.host.onNotice(f.notice("GROUP_DEL_ROBOT",{subjectId:undefined,operatorId:"operator/native"}));expect(result.delivered).toBe(1);
  const body=JSON.stringify(f.sent[0]!.parts);expect(body).toContain("退出群聊");expect(body).not.toContain("解散");
  await f.host.onNotice(f.notice("GROUP_ADD_ROBOT"));f.advance(31000);expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);
  const state=JSON.parse(await readFile(f.path,"utf8"));expect(state.subscriptions.every((row:Record<string,unknown>)=>row.category!=="welcome")).toBe(true);
 }finally{await f.close();}
});
test("join verification stays private and auto-approved requests are never labelled pending or automatically approved",async()=>{
 const f=await fixture();try{
  expect(await f.configure("#通知设置加群申请开启","group")).toContain("私聊");await f.configure("#通知设置加群申请开启");
  const notice=f.notice("GROUP_JOIN_REQUEST",{eventId:undefined,timestamp:undefined,request:{id:"native/request",username:"申请人",source:"self_apply",verification:{message:"验证内容"},autoApproved:{strategyId:"native/strategy"}}});
  expect((await f.host.onNotice(notice)).delivered).toBe(1);expect(f.sent[0]!.target.conversation.kind).toBe("private");const body=JSON.stringify(f.sent[0]!.parts);expect(body).toContain("已自动批准");expect(body).not.toContain("待审核");expect(body).toContain("不会重复审批");
 }finally{await f.close();}
});
test("guild updates notify admin changes only after an actual observed roles baseline",async()=>{
 const f=await fixture();try{
  await f.configure("#通知设置群管理变动开启");const info={guildId:"guild/id",conversation:undefined,subjectId:"member/id",timestamp:undefined};
  expect((await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...info,roles:["2"]}))).delivered).toBe(0);
  expect((await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...info,roles:["1"]}))).delivered).toBe(1);expect(JSON.stringify(f.sent.at(-1)!.parts)).toContain("权限移除");
  expect((await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...info,roles:["1"]}))).delivered).toBe(0);
 }finally{await f.close();}
});
test("cross-app events, missing id/time, revoked local operators and closed bridge cannot deliver",async()=>{
 const f=await fixture();try{
  await f.configure("#通知设置全部通知开启");expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD",{scope:{...f.scope,account:"other/app"}}))).delivered).toBe(0);
  expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD",{eventId:undefined,timestamp:undefined}))).status).toBe("unidentified");
  f.operator(false);expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);f.operator(true);await f.host.close();expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).status).toBe("cancelled");expect(f.sent).toHaveLength(0);
 }finally{await f.close();}
});
test("private store rejects insecure modes instead of silently replacing settings",async()=>{
 const f=await fixture();try{await f.host.close();await writeFile(f.path,'{"version":1}',{mode:0o644});const{chmod}=await import("node:fs/promises");await chmod(f.path,0o644);const restored=createQqBotNotices({file:f.path,signal:f.life.signal,isOperator:()=>true,deliver:async()=>({status:"accepted"}),readMember:async()=>({status:"unsupported"})});await expect(restored.ready).rejects.toThrow("private-file");await restored.close();}finally{await f.close();}
});
test("disabling during native role verification cancels the pending logical delivery",async()=>{
 const f=await fixture();try{
  await f.configure("#开启进群欢迎","group");const before=f.reads.length,gate=f.blockRole(),pending=f.host.onNotice(f.notice("GROUP_MEMBER_ADD"));
  await gate.started;expect(f.reads.length).toBeGreaterThan(before);
  expect(await f.configure("#关闭进群欢迎","group")).toContain("已关闭");gate.release();expect((await pending).delivered).toBe(0);expect(f.sent).toHaveLength(0);
 }finally{await f.close();}
});
test("duplicate role events cannot roll back the observed baseline and concurrent updates serialize changes",async()=>{
 const f=await fixture();try{
  await f.configure("#通知设置群管理变动开启");const fields={guildId:"guild/id",conversation:undefined,subjectId:"member/id",timestamp:undefined};
  const first=f.notice("GUILD_MEMBER_UPDATE",{...fields,roles:["2"]});await f.host.onNotice(first);await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...fields,roles:["1"]}));
  expect((await f.host.onNotice(first)).status).toBe("duplicate");await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...fields,roles:["2"]}));expect(f.sent).toHaveLength(2);expect(JSON.stringify(f.sent.at(-1)!.parts)).toContain("权限增加");
  const other={...fields,subjectId:"other/member"};const results=await Promise.all([f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...other,roles:["1"]})),f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...other,roles:["2"]}))]);expect(results.reduce((sum,row)=>sum+row.delivered,0)).toBe(1);
 }finally{await f.close();}
});
test("signed native notice flows through the real QQBot callback and a previously consented proactive target without invented event replies",async()=>{
 const{createQqBotGateway,parseQqBotConfig}=await import("../adapters/qqbot/index.ts"),{startOptionalProtocols}=await import("../lib/adapters/optional-protocol-runtime.ts"),{sign}=await import("node:crypto"),{webhookKeys}=await import("../adapters/qqbot/webhook.ts");
 const directory=await mkdtemp(join(tmpdir(),"qqbot-notice-native-")),life=new AbortController(),posts:Record<string,unknown>[]=[],results:Awaited<ReturnType<ReturnType<typeof createQqBotNotices>["onNotice"]>>[]=[];
 const config=parseQqBotConfig({instance:"notices",appId:"123",appSecret:"synthetic-notice-key",transport:"webhook",proactive:["c2c"],noticeGroups:["group-members"]});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const url=new URL(String(input));if(url.pathname.includes("getAppAccessToken"))return Response.json({access_token:"synthetic-access-token",expires_in:7200});expect(url.pathname).toBe("/v2/users/owner%2Fopaque/messages");posts.push(JSON.parse(String(init?.body)));return Response.json({id:"receipt/"+posts.length});})as typeof fetch;
 let runtime!:ReturnType<typeof startOptionalProtocols>;const notices=createQqBotNotices({file:join(directory,"store","state.json"),signal:life.signal,supports:()=>true,isOperator:source=>source.actor==="owner/opaque",deliver:(target,parts,signal)=>runtime.proactive(target,parts,signal),readMember:(target,actor,signal)=>runtime.readMemberFromTarget(target,actor,signal)});
 const lifecycleResults:unknown[]=[];const gateway=createQqBotGateway(config,{request,onNotice:async(notice,signal)=>{results.push(await notices.onNotice(notice,signal));},onLifecycle:async(notice,signal)=>{lifecycleResults.push(await notices.onLifecycle(notice,signal));}});
 runtime=startOptionalProtocols([{adapter:"qqbot",instance:config.instance,gateway}],{signal:life.signal,dispatch:async(message,_signal,send)=>{
  const principal=qqBotProfilePrincipal(message),cap=issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal,conversationKey:protocolConversationKey(message),protocolActor:message.actor,authRevision:"unlinked",storageOwnerKey:"qqbot_"+principal,dataRoot:"/var/tmp/no-game-login",store:{}as never,signal:life.signal,current:()=>!life.signal.aborted,permissions:["host-maintenance"]});
  const reply=await notices.dispatch(message.parts.filter(part=>part.type==="text").map(part=>part.text).join(""),{protocolMessage:message,profileOwner:cap},send);return reply?[{type:"text",text:reply}]:undefined;
 }});
 const feed=async(type:string,body:Record<string,unknown>,eventId:string)=>{const raw=JSON.stringify({op:0,t:type,id:eventId,d:body}),timestamp=String(Math.floor(Date.now()/1000)),signature=sign(null,Buffer.from(timestamp+raw),webhookKeys(config.appSecret).privateKey).toString("hex");expect((await runtime.handleWebhook(new Request("http://localhost/adapters/qqbot/notices/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":config.appId,"x-signature-timestamp":timestamp,"x-signature-ed25519":signature}})))?.status).toBe(200);};
 try{
  await notices.ready;await feed("C2C_MESSAGE_CREATE",{id:"source/message",timestamp:new Date().toISOString(),author:{user_openid:"owner/opaque"},content:"#通知设置群成员变动开启"},"event/command");
  for(let i=0;i<100&&posts.length===0;i++)await Bun.sleep(5);expect(posts).toHaveLength(1);expect(posts[0]!.content).toContain("已开启");
  const body={timestamp:Math.floor(Date.now()/1000),group_openid:"group/opaque",member_openid:"member/opaque"};await feed("GROUP_MEMBER_ADD",body,"event/member");
  for(let i=0;i<150&&results.length===0;i++)await Bun.sleep(5);expect(results[0]?.delivered).toBe(1);expect(posts).toHaveLength(2);expect(posts[1]!.content).toContain("群成员加入");expect(posts[1]).not.toHaveProperty("event_id");expect(posts[1]).not.toHaveProperty("msg_id");
  await feed("GROUP_MEMBER_ADD",body,"event/member");await Bun.sleep(5);expect(posts).toHaveLength(2);
  const target=JSON.parse(await readFile(join(directory,"store","state.json"),"utf8")).subscriptions[0].target as ProtocolProactiveTarget;
  await feed("C2C_MSG_REJECT",{timestamp:Math.floor(Date.now()/1000),openid:"owner/opaque"},"event/reject");for(let i=0;i<100&&lifecycleResults.length===0;i++)await Bun.sleep(5);expect(await notices.canDeliver(target)).toBe(false);expect(posts).toHaveLength(2);
  await feed("C2C_MSG_RECEIVE",{timestamp:Math.floor(Date.now()/1000),openid:"owner/opaque"},"event/receive");for(let i=0;i<100&&lifecycleResults.length<2;i++)await Bun.sleep(5);expect(await notices.canDeliver(target)).toBe(true);expect(posts).toHaveLength(2);
 }finally{await notices.close();life.abort();await runtime.done;await rm(directory,{recursive:true,force:true});}
});
test("one notice has a total deadline and at most three concurrent deliveries, with late receipts kept unknown",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"qqbot-notice-budget-")),life=new AbortController(),releases:(()=>void)[]=[],started:string[]=[];
 const scope={adapter:"qqbot",platform:"qq",instance:"official",account:"application"}as const;
 const host=createQqBotNotices({file:join(directory,"state","notices.json"),signal:life.signal,deadlineMs:1000,supports:()=>true,isOperator:source=>source.actor.startsWith("owner/"),readMember:async()=>({status:"unsupported"}),deliver:async(target)=>{started.push(target.conversation.id);return new Promise(resolve=>{releases.push(()=>resolve({status:"accepted",messageId:"late"}));});}});
 try{
  await host.ready;for(let index=0;index<5;index++){
   const actor="owner/"+index,message:ProtocolIncomingMessage={scope,actor,conversation:{kind:"private",transportKind:"c2c",id:actor},messageId:"source/"+index,parts:[]},principal=qqBotProfilePrincipal(message);
   const cap=issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal,conversationKey:protocolConversationKey(message),protocolActor:actor,authRevision:"unlinked",storageOwnerKey:"qqbot_"+principal,dataRoot:"/var/tmp/no-game",store:{}as never,signal:life.signal,current:()=>true,permissions:["host-maintenance"]});
   const send=Object.assign(async()=>({status:"accepted"as const}),{createProactiveTarget:()=>({scope,conversation:message.conversation,token:"synthetic-target"})})as ProtocolSend;
   expect(await host.dispatch("#通知设置群成员变动开启",{protocolMessage:message,profileOwner:cap},send)).toContain("已开启");
  }
  const event:QqBotNotice={type:"GROUP_MEMBER_ADD",scope,eventId:"bounded-event",conversation:{kind:"group",transportKind:"group",id:"group/opaque"},subjectId:"member/opaque"},begin=Date.now();const result=await host.onNotice(event);
  expect(Date.now()-begin).toBeLessThan(2500);expect(started).toHaveLength(3);expect(result).toMatchObject({status:"unknown",delivered:0,unknown:3,unattempted:2,rejected:0});
  for(const release of releases)release();await Bun.sleep(5);expect(result.delivered).toBe(0);expect(started).toHaveLength(3);expect((await host.onNotice(event)).status).toBe("duplicate");
 }finally{for(const release of releases)release();await host.close();life.abort();await rm(directory,{recursive:true,force:true});}
},10_000);
test("internal lifecycle persistence does not publish disabled categories or consume the separate notice identity",async()=>{
 const f=await fixture();let restored:Awaited<ReturnType<typeof fixture>>|undefined;try{
  await f.configure("#通知设置群聊列表变动开启");await f.configure("#开启进群欢迎","group");
  const removed=f.notice("GROUP_DEL_ROBOT");expect((await f.host.onLifecycle(removed)).delivered).toBe(0);expect(f.sent).toHaveLength(0);
  expect((await f.host.onNotice(removed)).delivered).toBe(1);expect(f.sent).toHaveLength(1);
  await f.host.close();restored=await fixture(f.path);expect((await restored.host.onNotice(restored.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);
 }finally{await restored?.close();await f.close();}
});
test("bot re-add cannot clear a persistent platform reject and channel deletion revokes only that real channel",async()=>{
 const f=await fixture();try{
  await f.configure("#开启进群欢迎","group");await f.host.onLifecycle(f.notice("GROUP_MSG_REJECT"));await f.host.onNotice(f.notice("GROUP_ADD_ROBOT"));expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);
  await f.host.onLifecycle(f.notice("GROUP_MSG_RECEIVE"));expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(1);
  await f.configure("#开启退群提醒","guild");await f.host.onLifecycle(f.notice("CHANNEL_DELETE",{conversation:undefined,guildId:"guild/id",subjectId:"channel/id"}));expect((await f.host.onNotice(f.notice("GUILD_MEMBER_REMOVE",{conversation:undefined,guildId:"guild/id"}))).delivered).toBe(0);
 }finally{await f.close();}
});
test("persisted platform gates protect other durable targets after restart and accept long native conversation IDs",async()=>{
 const f=await fixture();let restored:Awaited<ReturnType<typeof fixture>>|undefined;try{
  const conversation={kind:"group"as const,transportKind:"group"as const,id:"g".repeat(512)},target={scope:f.scope,conversation,token:"synthetic-target"};
  expect(await f.host.canDeliver(target)).toBe(true);const reject=f.notice("GROUP_MSG_REJECT",{conversation});await f.host.onLifecycle(reject);expect(await f.host.canDeliver(target)).toBe(false);
  const state=JSON.parse(await readFile(f.path,"utf8"));expect(state.blocked[0].length).toBeGreaterThan(512);await f.host.close();restored=await fixture(f.path);expect(await restored.host.canDeliver(target)).toBe(false);
  expect(await restored.host.canDeliver({...target,scope:{...f.scope,account:"different/app"}})).toBe(true);await restored.host.onLifecycle(restored.notice("GROUP_MSG_RECEIVE",{conversation}));expect(await restored.host.canDeliver(target)).toBe(true);
 }finally{await restored?.close();await f.close();}
});
test("state-only admin updates preserve the old roles for the opted-in visible callback",async()=>{
 const f=await fixture();try{
  await f.configure("#通知设置群管理变动开启");const fields={guildId:"guild/id",conversation:undefined,subjectId:"member/id",timestamp:undefined};await f.host.onNotice(f.notice("GUILD_MEMBER_UPDATE",{...fields,roles:["1"]}));
  const changed=f.notice("GUILD_MEMBER_UPDATE",{...fields,roles:["2"]});await f.host.onLifecycle(changed);expect(f.sent).toHaveLength(0);expect((await f.host.onNotice(changed)).delivered).toBe(1);expect(JSON.stringify(f.sent[0]!.parts)).toContain("权限增加");
 }finally{await f.close();}
});
test("disabled event subscriptions reject registration and configuration changes stop old deliveries without blocking explicit removal",async()=>{
 const f=await fixture();try{
  f.supports(false);const denied=await f.configure("#开启进群欢迎","group");expect(denied).toContain("未订阅");expect(denied).toContain("noticeGroups");expect(denied).toContain("重新连接");expect(denied).not.toContain("已开启");
  expect(await Bun.file(f.path).exists()).toBe(false);expect(f.reads).toHaveLength(0);
  f.supports(true);expect(await f.configure("#通知设置群成员变动开启")).toContain("已开启");f.supports(false);
  expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(0);expect(f.sent).toHaveLength(0);expect(await f.configure("#通知设置群成员变动关闭")).toContain("已关闭");
 }finally{await f.close();}
});
test("authorized guild DM owner targets retain their actual private transport and survive private store restart",async()=>{
 const f=await fixture();let restored:Awaited<ReturnType<typeof fixture>>|undefined;try{
  expect(await f.configure("#通知设置群成员变动开启","dm")).toContain("已开启");expect(f.reads).toHaveLength(0);expect((await f.host.onNotice(f.notice("GROUP_MEMBER_ADD"))).delivered).toBe(1);
  const target=f.sent[0]!.target;expect(target.conversation).toEqual({kind:"private",transportKind:"dm",id:"direct/guild-id",parentId:"source/guild-id"});expect(target.conversation.id).not.toBe("operator/openid");expect(await f.host.canDeliver(target)).toBe(true);
  expect(await f.configure("#开启进群欢迎","dm")).toContain("当前群／子频道");await f.host.close();restored=await fixture(f.path);expect(await restored.host.canDeliver(target)).toBe(true);expect((await restored.host.onNotice(restored.notice("GROUP_MEMBER_ADD"))).delivered).toBe(1);expect(restored.sent[0]!.target.conversation.transportKind).toBe("dm");
 }finally{await restored?.close();await f.close();}
});
test("real QQBot DM message registration and proactive HTTP delivery keep the native DM guild id",async()=>{
 const{createQqBotGateway,parseQqBotConfig}=await import("../adapters/qqbot/index.ts"),{startOptionalProtocols}=await import("../lib/adapters/optional-protocol-runtime.ts"),{sign}=await import("node:crypto"),{webhookKeys}=await import("../adapters/qqbot/webhook.ts");
 const directory=await mkdtemp(join(tmpdir(),"qqbot-dm-notice-")),life=new AbortController(),posts:Record<string,unknown>[]=[],results:unknown[]=[];
 const config=parseQqBotConfig({instance:"dm-notice",appId:"123",appSecret:"synthetic-dm-key",transport:"webhook",guild:"public",guildDirect:true,proactive:["dm"],noticeGroups:["group-members"]});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const url=new URL(String(input));if(url.pathname.includes("getAppAccessToken"))return Response.json({access_token:"synthetic-access",expires_in:7200});expect(url.pathname).toBe("/dms/direct%2Fguild-id/messages");posts.push(JSON.parse(String(init?.body)));return Response.json({id:"receipt/"+posts.length});})as typeof fetch;
 let runtime!:ReturnType<typeof startOptionalProtocols>;const notices=createQqBotNotices({file:join(directory,"private","state.json"),signal:life.signal,isOperator:source=>source.actor==="guild/user",supports:(source,category)=>source.conversation.transportKind==="dm"&&category==="member",deliver:(target,parts,signal)=>runtime.proactive(target,parts,signal),readMember:async()=>{throw Error("DM owner notifications must not invent a C2C or group member lookup");}});
 const gateway=createQqBotGateway(config,{request,onNotice:async(notice,signal)=>{results.push(await notices.onNotice(notice,signal));}});
 runtime=startOptionalProtocols([{adapter:"qqbot",instance:config.instance,gateway}],{signal:life.signal,dispatch:async(message,_active,send)=>{const principal=qqBotProfilePrincipal(message),cap=issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal,conversationKey:protocolConversationKey(message),protocolActor:message.actor,authRevision:"unlinked",storageOwnerKey:"qqbot_"+principal,dataRoot:"/var/tmp/no-game",store:{}as never,signal:life.signal,current:()=>!life.signal.aborted,permissions:["host-maintenance"]});const reply=await notices.dispatch(message.parts.filter(part=>part.type==="text").map(part=>part.text).join(""),{protocolMessage:message,profileOwner:cap},send);return reply?[{type:"text",text:reply}]:undefined;}});
 const feed=async(type:string,d:Record<string,unknown>,id:string)=>{const raw=JSON.stringify({op:0,t:type,id,d}),timestamp=String(Math.floor(Date.now()/1000)),signature=sign(null,Buffer.from(timestamp+raw),webhookKeys(config.appSecret).privateKey).toString("hex");expect((await runtime.handleWebhook(new Request("http://localhost/adapters/qqbot/dm-notice/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":config.appId,"x-signature-timestamp":timestamp,"x-signature-ed25519":signature}})))?.status).toBe(200);};
 try{
  await notices.ready;await feed("DIRECT_MESSAGE_CREATE",{id:"source/dm-message",timestamp:new Date().toISOString(),author:{id:"guild/user"},guild_id:"direct/guild-id",src_guild_id:"source/guild-id",content:"#通知设置群成员变动开启"},"event/register");for(let i=0;i<100&&posts.length===0;i++)await Bun.sleep(5);expect(posts[0]!.content).toContain("已开启");
  await feed("GROUP_MEMBER_ADD",{timestamp:Math.floor(Date.now()/1000),group_openid:"group/opaque",member_openid:"member/opaque"},"event/group-member");for(let i=0;i<150&&results.length===0;i++)await Bun.sleep(5);expect(results[0]).toMatchObject({delivered:1});expect(posts).toHaveLength(2);expect(posts[1]!.content).toContain("群成员加入");expect(posts[1]).not.toHaveProperty("msg_id");expect(posts[1]).not.toHaveProperty("event_id");
  const entry=JSON.parse(await readFile(join(directory,"private","state.json"),"utf8")).subscriptions[0];expect(entry.source.conversation.transportKind).toBe("dm");expect(entry.target.conversation.id).toBe("direct/guild-id");expect(entry.target.conversation.parentId).toBe("source/guild-id");
 }finally{await notices.close();life.abort();await runtime.done;await rm(directory,{recursive:true,force:true});}
});
test("all-notices enable selects only the QQ-only supported subset and names omitted categories",async()=>{
 const f=await fixture();try{
  const qq=["member","bot","friend","request","permission"];f.supportsOnly(qq);
  const reply=await f.configure("#通知设置全部通知开启");expect(reply).toContain("已开启当前支持的通知");expect(reply).toContain("未开启：管理员变化、频道变动");expect(reply).toContain("noticeGroups");expect(reply).not.toContain("已开启全部通知");
  const rows=JSON.parse(await readFile(f.path,"utf8")).subscriptions;expect(rows.map((row:{category:string})=>row.category).sort()).toEqual([...qq].sort());expect(await f.configure("#通知设置群管理变动开启")).toContain("未订阅");
 }finally{await f.close();}
});
test("all-notices enable rejects an entirely unsupported connection without storing false subscriptions",async()=>{
 const f=await fixture();try{f.supportsOnly([]);const reply=await f.configure("#通知设置全部通知开启");expect(reply).toContain("未订阅");expect(reply).toContain("本次未开启");expect(await Bun.file(f.path).exists()).toBe(false);}finally{await f.close();}
});
test("all-notices disable removes previously supported owner categories regardless of current support",async()=>{
 const f=await fixture();try{
  await f.configure("#通知设置全部通知开启");await f.configure("#开启进群欢迎","group");expect(JSON.parse(await readFile(f.path,"utf8")).subscriptions).toHaveLength(8);
  f.supportsOnly([]);expect(await f.configure("#通知设置全部通知关闭")).toContain("已关闭全部通知");const rows=JSON.parse(await readFile(f.path,"utf8")).subscriptions;expect(rows).toHaveLength(1);expect(rows[0].category).toBe("welcome");
 }finally{await f.close();}
});
test("all-notices re-enable replaces previously stored unsupported owner categories with the supported subset",async()=>{
 const f=await fixture();try{await f.configure("#通知设置全部通知开启");f.supportsOnly(["friend"]);expect(await f.configure("#通知设置全部通知开启")).toContain("未开启");const rows=JSON.parse(await readFile(f.path,"utf8")).subscriptions;expect(rows.map((row:{category:string})=>row.category)).toEqual(["friend"]);}finally{await f.close();}
});
