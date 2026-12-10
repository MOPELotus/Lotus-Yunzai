import {expect,test} from "bun:test";
import {createQqBotGroupActions} from "../lib/adapters/qqbot-group-actions.ts";
import {issueScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {protocolConversationKey,type ProtocolIncomingMessage} from "../lib/adapters/optional-protocol.ts";
import {qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import type {QqBotScopeOperation,QqBotScopeOperationResult} from "../adapters/qqbot/index.ts";
function fixture(guild=false){
 const life=new AbortController();let valid=true,privileged=true,actorRole="admin",targetRole="member",botRole="admin",clock=Date.now(),requestExists=true;
 const base:ProtocolIncomingMessage={scope:{adapter:"qqbot",instance:"official",account:"application",platform:"qq"},conversation:guild?{kind:"channel",transportKind:"guild",id:"channel/opaque",parentId:"guild/opaque"}:{kind:"group",transportKind:"group",id:"group/opaque"},actor:"actor/opaque",messageId:"first",parts:[]};
 const identity=(message=base)=>issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal:qqBotProfilePrincipal(message),conversationKey:protocolConversationKey(message),protocolActor:message.actor,authRevision:"fixture",storageOwnerKey:"qqbot_"+qqBotProfilePrincipal(message),dataRoot:"/var/tmp/qqbot-group-fixture",store:{} as never,current:()=>valid,signal:life.signal,permissions:privileged?["host-maintenance"]:[]});
 const owner=identity();const calls:{message:ProtocolIncomingMessage;operation:QqBotScopeOperation}[]=[];
 let override:((operation:QqBotScopeOperation)=>QqBotScopeOperationResult|undefined)|undefined;
 const bridge=createQqBotGroupActions({signal:life.signal,clock:()=>clock,operation:async(message,operation)=>{
  calls.push({message,operation});const custom=override?.(operation);if(custom)return custom;
  switch(operation.type){
   case "group.info":return{status:"ok",data:{group_openid:base.conversation.id,group_name:"真实群",group_member_num:7}};
   case "group.member":return{status:"ok",data:{member_openid:operation.memberId,username:"成员",member_role:operation.memberId===message.actor?actorRole:targetRole}};
   case "group.bot-state":return{status:"ok",data:{member_openid:"bot/opaque",member_role:botRole,allow_proactive_msg:false}};
   case "group.mute-status":return{status:"ok",data:{global_rule:{mode:"none"},members:[{member_openid:"muted/opaque",mute_expire_at:new Date(clock+60000).toISOString()}]}};
   case "group.join-requests":return{status:"ok",data:{next_cursor:operation.cursor?"":"page/2",list:requestExists?[{member_openid:operation.cursor?"applicant/2":"applicant/1",username:"申请人",join_request_id:operation.cursor?"request/2":"request/1"}]:[]}};
   case "group.blacklist":return{status:"ok",data:{next_cursor:"",users:[{member_openid:"blocked/opaque",username:"拉黑成员"}]}};
   case "guild.info":return{status:"ok",data:{id:base.conversation.parentId,name:"频道",member_count:8}};
   case "guild.member":return{status:"ok",data:{user:{id:operation.memberId,username:"频道成员"},roles:operation.memberId==="bot/opaque"?(botRole==="admin"?["2"]:["1"]):operation.memberId===message.actor?(actorRole==="admin"?["2"]:["1"]):["1"]}};
   case "guild.self":return{status:"ok",data:{id:"bot/opaque",username:"机器人",bot:true}};
   case "guild.channel-info":return{status:"ok",data:{id:base.conversation.id,guild_id:base.conversation.parentId,name:"子频道"}};
   case "guild.roles":return{status:"ok",data:{roles:[{id:"2",name:"管理员"}]}};
   case "guild.channels":return{status:"ok",data:[{id:base.conversation.id,name:"子频道"}]};
   case "guild.pins":return{status:"ok",data:{message_ids:["message/opaque"]}};
   default:return{status:"ok",data:null};
  }
 }});
 let seq=0;const dispatch=async(input:string,patch:Partial<ProtocolIncomingMessage>={},profileOwner=owner)=>bridge.dispatch(input,{protocolMessage:{...base,messageId:`message/${++seq}`,...patch},profileOwner});
 const token=(value:string|undefined)=>{const result=/#确认群操作 ([a-f0-9]{12})/u.exec(value??"");expect(result).not.toBeNull();return result![1]!;};
 return{life,base,owner,identity,calls,dispatch,token,bridge,role:(value:string)=>{actorRole=value;},targetRole:(value:string)=>{targetRole=value;},botRole:(value:string)=>{botRole=value;},revoke:()=>{valid=false;},advance:(value:number)=>{clock+=value;},requests:(exists:boolean)=>{requestExists=exists;},override:(value:typeof override)=>{override=value;},close:()=>{bridge.close();life.abort();}};
}
const mention=(id:string)=>({type:"mention" as const,id});
const writes=(f:ReturnType<typeof fixture>)=>f.calls.filter(row=>["group.mute-members","group.remove-members","group.set-blacklist","group.approve-join","guild.mute-member","guild.mute-members","guild.mute-all","guild.remove-member","guild.set-member-role","guild.pin","guild.unpin","guild.announce","guild.remove-announce","guild.rename-channel"].includes(row.operation.type));
test("opaque group info/member queries preserve original route and never treat numeric text as a QQ target",async()=>{
 const f=fixture();try{
  expect(await f.dispatch("#群信息")).toContain("真实群");expect(f.calls[0]!.message.conversation.id).toBe("group/opaque");
  expect(await f.dispatch("#成员信息",{parts:[mention("member/opaque")]})).toContain("member/opaque");
  const row=f.calls.find(row=>row.operation.type==="group.member")!;expect(row.operation).toEqual({type:"group.member",memberId:"member/opaque"});
  expect(await f.dispatch("#踢")).toContain("真实提及");expect(await f.dispatch("#踢 123456")).toBeUndefined();expect(writes(f)).toHaveLength(0);
 }finally{f.close();}
});
test("all moderation requires current issued capability and real actor and bot roles, never isMaster aliases",async()=>{
 const f=fixture();try{
  const message={...f.base,parts:[mention("target/opaque")]};
  expect(await f.bridge.dispatch("#踢",{protocolMessage:message,profileOwner:{...f.owner}})).toBeUndefined();
  expect(await f.bridge.dispatch("#踢",{protocolMessage:{...message,messageId:"without"}})).toContain("明确管理授权");
  f.role("member");expect(await f.dispatch("#踢",{parts:message.parts})).toContain("群主或管理员");
  f.role("admin");f.botRole("member");expect(await f.dispatch("#踢",{parts:message.parts})).toContain("Bot 当前不是");
  f.botRole("admin");f.revoke();expect(await f.dispatch("#踢",{parts:message.parts})).toBeUndefined();expect(writes(f)).toHaveLength(0);
 }finally{f.close();}
});
test("confirmation is actor/conversation bound, one-use and checked again after role changes",async()=>{
 const f=fixture();try{
  const text=await f.dispatch("#踢",{parts:[mention("target/opaque")]});const token=f.token(text);expect(writes(f)).toHaveLength(0);
  const other={...f.base,actor:"other/actor",messageId:"other"};expect(await f.bridge.dispatch("#确认群操作 "+token,{protocolMessage:other,profileOwner:f.identity(other)})).toContain("不属于");
  f.role("member");expect(await f.dispatch("#确认群操作 "+token)).toContain("群主或管理员");f.role("admin");expect(await f.dispatch("#确认群操作 "+token)).toContain("失效");expect(writes(f)).toHaveLength(0);
  const second=f.token(await f.dispatch("#踢",{parts:[mention("target/opaque")]}));
  const results=await Promise.all([f.dispatch("#确认群操作 "+second),f.dispatch("#确认群操作 "+second)]);expect(results.some(row=>row?.includes("平台已确认"))).toBe(true);expect(writes(f)).toHaveLength(1);expect(writes(f)[0]!.operation).toEqual({type:"group.remove-members",members:["target/opaque"]});
 }finally{f.close();}
});
test("mute checks current ordinary member and switches add/update without automatic writes",async()=>{
 const f=fixture();try{
  const token=f.token(await f.dispatch("#禁言 5分钟",{parts:[mention("muted/opaque")]}));expect(writes(f)).toHaveLength(0);
  expect(await f.dispatch("#确认群操作 "+token)).toContain("平台已确认");const op=writes(f)[0]!.operation;expect(op.type).toBe("group.mute-members");if(op.type==="group.mute-members"){expect(op.members[0]!.op).toBe("update");expect(op.members[0]!.memberId).toBe("muted/opaque");expect(Date.parse(op.members[0]!.expiresAt!)-Date.now()).toBeWithin(299000,301000);}
  f.targetRole("owner");expect(await f.dispatch("#禁言 60",{parts:[mention("owner/opaque")]})).toContain("仅允许对普通成员");expect(writes(f)).toHaveLength(1);
  expect(await f.dispatch("#全体禁言")).toContain("没有全员禁言写入接口");
 }finally{f.close();}
});
test("unknown write results consume confirmation and duplicate messages never resend mutations",async()=>{
 const f=fixture();try{
  f.override(op=>op.type==="group.remove-members"?{status:"unknown",failure:{stage:"operation",reason:"network"}}:undefined);
  const token=f.token(await f.dispatch("#踢",{parts:[mention("target/opaque")]})),message={...f.base,messageId:"confirm-repeat"};
  const context={protocolMessage:message,profileOwner:f.owner};const first=await f.bridge.dispatch("#确认群操作 "+token,context);expect(first).toContain("未确认");expect(await f.bridge.dispatch("#确认群操作 "+token,context)).toBe(first);
  expect(await f.dispatch("#确认群操作 "+token)).toContain("失效");expect(writes(f)).toHaveLength(1);
 }finally{f.close();}
});
test("join approval uses current paginated observed request and verifies it again before explicit confirmation",async()=>{
 const f=fixture();try{
  expect(await f.dispatch("#同意入群 1")).toContain("先查询");expect(await f.dispatch("#入群申请")).toContain("applicant/1");expect(await f.dispatch("#入群申请 下一页")).toContain("applicant/2");
  const token=f.token(await f.dispatch("#拒绝入群 1 不符合条件"));expect(writes(f)).toHaveLength(0);
  f.requests(false);expect(await f.dispatch("#确认群操作 "+token)).toContain("申请已变化");expect(writes(f)).toHaveLength(0);
  f.requests(true);await f.dispatch("#入群申请");const second=f.token(await f.dispatch("#同意入群 1"));expect(await f.dispatch("#确认群操作 "+second)).toContain("平台已确认");expect(writes(f)[0]!.operation).toEqual({type:"group.approve-join",memberId:"applicant/1",requestId:"request/1",action:"approve"});
 }finally{f.close();}
});
test("blacklist removal uses observed opaque rows and cancellation/expiry never write",async()=>{
 const f=fixture();try{
  expect(await f.dispatch("#平台群管删黑 1")).toContain("先查询");expect(await f.dispatch("#平台群管黑名单")).toContain("blocked/opaque");
  let token=f.token(await f.dispatch("#平台群管删黑 1"));expect(await f.dispatch("#取消群操作 "+token)).toContain("已取消");expect(await f.dispatch("#确认群操作 "+token)).toContain("失效");
  token=f.token(await f.dispatch("#平台群管删黑 1"));f.advance(120001);expect(await f.dispatch("#确认群操作 "+token)).toContain("失效");expect(writes(f)).toHaveLength(0);
  await f.dispatch("#平台群管黑名单");token=f.token(await f.dispatch("#平台群管删黑 1"));await f.dispatch("#确认群操作 "+token);expect(writes(f)[0]!.operation).toEqual({type:"group.set-blacklist",action:"del",members:["blocked/opaque"]});
 }finally{f.close();}
});
test("guild operations use native roles and current channel quote; no guild setter is substituted for QQ groups",async()=>{
 const f=fixture(true);try{
  expect(await f.dispatch("#频道列表")).toContain("channel/opaque");expect(await f.dispatch("#频道角色列表")).toContain("管理员");
  const whole=f.token(await f.dispatch("#全体禁言"));await f.dispatch("#确认群操作 "+whole);expect(writes(f)[0]!.operation).toEqual({type:"guild.mute-all",seconds:86400});
  const pin=f.token(await f.dispatch("#加精",{replyTo:"quoted/opaque"}));await f.dispatch("#确认群操作 "+pin);expect(writes(f)[1]!.operation).toEqual({type:"guild.pin",messageId:"quoted/opaque"});
  expect(await f.dispatch("#加精")).toContain("引用当前频道");
  const admin=f.token(await f.dispatch("#设置管理",{parts:[mention("member/opaque")]}));await f.dispatch("#确认群操作 "+admin);expect(writes(f)[2]!.operation).toEqual({type:"guild.set-member-role",memberId:"member/opaque",roleId:"2",enabled:true});
 }finally{f.close();}
});
test("signed webhook, real optional runtime and QQBot fixed HTTP contract perform only the explicitly confirmed group write",async()=>{
 const {createQqBotGateway,parseQqBotConfig}=await import("../adapters/qqbot/index.ts");const {startOptionalProtocols}=await import("../lib/adapters/optional-protocol-runtime.ts");
 const {sign}=await import("node:crypto"),{webhookKeys}=await import("../adapters/qqbot/webhook.ts");
 const life=new AbortController(),replies:string[]=[],http:{path:string;method:string;body?:unknown}[]=[];let seq=0;
 const config=parseQqBotConfig({instance:"host-group",appId:"123",appSecret:"synthetic-group-key",transport:"webhook",scopeOperations:["group.member","group.bot-state","group.remove-members"]});
 const request=(async(input:URL|RequestInfo,init?:RequestInit)=>{const url=new URL(String(input)),method=init?.method??"GET";
  if(url.pathname.includes("getAppAccessToken"))return Response.json({access_token:"synthetic-token",expires_in:7200});
  const body=init?.body?JSON.parse(String(init.body)):undefined;http.push({path:url.pathname,method,body});
  if(url.pathname.endsWith("/bot_state"))return Response.json({member_openid:"bot/opaque",member_role:"admin",allow_proactive_msg:false});
  if(url.pathname.includes("/members/")){const member=decodeURIComponent(url.pathname.split("/members/")[1]!);return Response.json({member_openid:member,username:"平台成员",member_role:member==="actor/opaque"?"admin":"member"});}
  if(url.pathname.endsWith("/batch_remove_members"))return Response.json({remove_members_result:"success",fail_openids:[]});
  if(url.pathname.endsWith("/messages"))return Response.json({id:"receipt/"+(++seq)});
  throw new Error("unexpected fixed HTTP path");
 })as typeof fetch;
 const gateway=createQqBotGateway(config,{request});let runtime!:ReturnType<typeof startOptionalProtocols>;
 const bridge=createQqBotGroupActions({signal:life.signal,operation:(message,operation,signal)=>runtime.scopeOperation({...message,replyTo:message.messageId},operation,signal)});
 runtime=startOptionalProtocols([{adapter:"qqbot",instance:config.instance,gateway}],{signal:life.signal,dispatch:async(message)=>{
  const principal=qqBotProfilePrincipal(message),cap=issueScopedBusinessIdentity({realmKey:"a".repeat(64),principal,conversationKey:protocolConversationKey(message),protocolActor:message.actor,authRevision:"unlinked",storageOwnerKey:"qqbot_"+principal,dataRoot:"/var/tmp/operator-without-game-account",store:{} as never,current:()=>!life.signal.aborted,signal:life.signal,permissions:["host-maintenance"]});
  const reply=await bridge.dispatch(message.parts.filter(part=>part.type==="text").map(part=>part.text).join(""),{protocolMessage:message,profileOwner:cap});if(reply)replies.push(reply);return reply?[{type:"text",text:reply}]:undefined;
 }});
 let messageId=0;const feed=async(content:string,mentions:unknown[]=[])=>{
  const id="native/"+(++messageId),raw=JSON.stringify({op:0,t:"GROUP_AT_MESSAGE_CREATE",d:{id,timestamp:new Date().toISOString(),group_openid:"group/opaque",author:{member_openid:"actor/opaque"},content,mentions}});
  const timestamp=String(Math.floor(Date.now()/1000)),signature=sign(null,Buffer.from(timestamp+raw),webhookKeys(config.appSecret).privateKey).toString("hex"),before=replies.length;
  expect((await runtime.handleWebhook(new Request("http://localhost/adapters/qqbot/host-group/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":"123","x-signature-timestamp":timestamp,"x-signature-ed25519":signature}})))?.status).toBe(200);
  for(let i=0;i<80&&replies.length===before;i++)await Bun.sleep(2);expect(replies.length).toBeGreaterThan(before);return id;
 };
 try{
  await feed("#踢",[{member_openid:"target/opaque"}]);const token=/#确认群操作 ([a-f0-9]{12})/u.exec(replies.at(-1)!)![1]!;
  expect(http.filter(call=>call.path.endsWith("/batch_remove_members"))).toHaveLength(0);
  const trigger=await feed("#确认群操作 "+token);expect(replies.at(-1)).toContain("平台已确认");
  const writes=http.filter(call=>call.path.endsWith("/batch_remove_members"));expect(writes).toEqual([{path:"/v2/groups/group%2Fopaque/batch_remove_members",method:"POST",body:{member_openids:["target/opaque"]}}]);
  const cross=await runtime.scopeOperation({scope:{adapter:"qqbot",instance:config.instance,account:config.appId,platform:"qq"},conversation:{kind:"group",transportKind:"group",id:"wrong/group"},replyTo:trigger},{type:"group.remove-members",members:["target/opaque"]});expect(cross.status).toBe("rejected");
  await feed("#确认群操作 "+token);expect(replies.at(-1)).toContain("失效");expect(http.filter(call=>call.path.endsWith("/batch_remove_members"))).toHaveLength(1);
 }finally{bridge.close();life.abort();await runtime.done;}
});
test("partial target receipts and platform white-list failures stay explicit and do not claim completion",async()=>{
 const f=fixture();try{
  f.override(op=>op.type==="group.remove-members"?{status:"partial",data:{fail_openids:["target/failed"]}}:undefined);
  let token=f.token(await f.dispatch("#踢",{parts:[mention("target/failed"),mention("target/success")]}));
  const reply=await f.dispatch("#确认群操作 "+token);expect(reply).toContain("部分目标");expect(reply).toContain("target/failed");expect(reply).not.toContain("平台已确认");expect(writes(f)).toHaveLength(1);
  f.override(op=>op.type==="group.member"?{status:"rejected",failure:{stage:"operation",reason:"permission",code:11253}}:undefined);
  expect(await f.dispatch("#踢",{parts:[mention("other/target")]})).toContain("11253");expect(writes(f)).toHaveLength(1);
 }finally{f.close();}
});
test("revoked, cross-actor, cross-conversation and cross-account authority cannot authorize a write",async()=>{
 const f=fixture();try{
  for(const patch of [{actor:"other/actor"},{conversation:{...f.base.conversation,id:"other/group"}},{scope:{...f.base.scope,account:"other/app"}}])expect(await f.bridge.dispatch("#踢",{protocolMessage:{...f.base,...patch,parts:[mention("target")]},profileOwner:f.owner})).toBeUndefined();
  const token=f.token(await f.dispatch("#踢",{parts:[mention("target")]}));f.revoke();expect(await f.dispatch("#确认群操作 "+token)).toBeUndefined();expect(writes(f)).toHaveLength(0);
 }finally{f.close();}
});
test("compound remove-and-blacklist stops on unknown without resending a confirmed remove",async()=>{
 const f=fixture();try{
  f.override(op=>op.type==="group.set-blacklist"?{status:"unknown",failure:{stage:"operation",reason:"network"}}:undefined);
  const token=f.token(await f.dispatch("#踢黑",{parts:[mention("target/opaque")]}));const reply=await f.dispatch("#确认群操作 "+token);expect(reply).toContain("1/2");expect(reply).toContain("未确认");expect(writes(f).map(row=>row.operation.type)).toEqual(["group.remove-members","group.set-blacklist"]);
  await f.dispatch("#确认群操作 "+token);expect(writes(f)).toHaveLength(2);
 }finally{f.close();}
});
test("guild bot identity and rename use real user/channel contracts rather than app ID or guild-wide names",async()=>{
 const f=fixture(true);try{
  expect(await f.dispatch("#子频道信息")).toContain("channel/opaque");expect(await f.dispatch("#机器人频道身份")).toContain("bot/opaque");
  const token=f.token(await f.dispatch("#改子频道名 新名称"));expect(writes(f)).toHaveLength(0);expect(await f.dispatch("#确认群操作 "+token)).toContain("平台已确认");expect(writes(f)[0]!.operation).toEqual({type:"guild.rename-channel",name:"新名称"});
  const botCalls=f.calls.filter(row=>row.operation.type==="guild.member"&&row.operation.memberId==="bot/opaque");expect(botCalls.length).toBeGreaterThan(0);expect(f.calls.some(row=>row.operation.type==="guild.member"&&row.operation.memberId===f.base.scope.account)).toBe(false);
  f.botRole("member");expect(await f.dispatch("#全体禁言")).toContain("Bot 当前不是频道管理员");expect(writes(f)).toHaveLength(1);
 }finally{f.close();}
 const group=fixture();try{expect(await group.dispatch("#改群名 新群名")).toContain("不能代替群改名");expect(writes(group)).toHaveLength(0);}finally{group.close();}
});
test("remaining guild mutation branches bind quotes and explicit flags without deleting history by default",async()=>{
 const f=fixture(true);try{
  const cases=[
   ["#禁言 60",{parts:[mention("target/opaque")]},{type:"guild.mute-member",memberId:"target/opaque",seconds:60}],
   ["#解禁",{parts:[mention("target/opaque"),mention("second/opaque")]},{type:"guild.mute-members",memberIds:["target/opaque","second/opaque"],seconds:0}],
   ["#踢黑",{parts:[mention("target/opaque")]},{type:"guild.remove-member",memberId:"target/opaque",blacklist:true}],
   ["#取消管理",{parts:[mention("target/opaque")]},{type:"guild.set-member-role",memberId:"target/opaque",roleId:"2",enabled:false}],
   ["#移精",{replyTo:"quote/opaque"},{type:"guild.unpin",messageId:"quote/opaque"}],
   ["#清空精华",{},{type:"guild.unpin",all:true}],
   ["#设公告",{replyTo:"quote/opaque"},{type:"guild.announce",messageId:"quote/opaque"}],
   ["#撤公告",{replyTo:"quote/opaque"},{type:"guild.remove-announce",messageId:"quote/opaque"}],
   ["#清空群公告",{},{type:"guild.remove-announce",all:true}],
  ]as const;
  for(const[input,patch,expected]of cases){const token=f.token(await f.dispatch(input,patch));await f.dispatch("#确认群操作 "+token);expect(writes(f).at(-1)!.operation).toEqual(expected);}
 }finally{f.close();}
});
test("release all consumes an observed mute snapshot and submits bounded explicit batches",async()=>{
 const f=fixture();try{
  const members=Array.from({length:25},(_,index)=>({member_openid:`muted/${index}`,mute_expire_at:new Date(Date.now()+60000).toISOString()}));
  f.override(op=>op.type==="group.mute-status"?{status:"ok",data:{global_rule:{mode:"always"},members}}:undefined);
  expect(await f.dispatch("#禁言列表")).toContain("muted/0");expect(await f.dispatch("#禁言列表 下一页")).toContain("muted/10");
  const token=f.token(await f.dispatch("#解除全部禁言"));expect(writes(f)).toHaveLength(0);expect(await f.dispatch("#确认群操作 "+token)).toContain("平台已确认");
  const calls=writes(f).map(row=>row.operation);expect(calls).toHaveLength(2);expect(calls.every(op=>op.type==="group.mute-members"&&op.members.length<=20&&op.members.every(member=>member.op==="del"))).toBe(true);
  if(calls[0]!.type==="group.mute-members"&&calls[1]!.type==="group.mute-members")expect([...calls[0]!.members,...calls[1]!.members].map(member=>member.memberId)).toEqual(members.map(member=>member.member_openid));
 }finally{f.close();}
});
test("explicit bridge close invalidates pending confirmations without relying on global shutdown",async()=>{
 const f=fixture();try{const token=f.token(await f.dispatch("#踢",{parts:[mention("target/opaque")]}));f.bridge.close();expect(await f.dispatch("#确认群操作 "+token)).toBeUndefined();expect(await f.dispatch("#群信息")).toBeUndefined();expect(writes(f)).toHaveLength(0);}finally{f.close();}
});
test("real host dispatcher preserves game role-list precedence while explicit guild role aliases reach management",async()=>{
 const {createOptionalProtocolDispatcher}=await import("../lib/adapters/optional-protocol-dispatch.ts"),{CommandRegistry}=await import("../lib/commands.ts");
 const {createQqBotProfileCommands}=await import("../lib/adapters/qqbot-profiles.ts"),{mkdtemp,rm}=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const f=fixture(true),directory=await mkdtemp(join(tmpdir(),"qqbot-group-host-order-"));const sent:string[]=[];
 const profiles=createQqBotProfileCommands({directory,permissions:()=>["host-maintenance"]});
 const dispatcher=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{privateCommands:profiles,
  context:async(message)=>{const cap=await profiles.resolveProfileScope(message,f.life.signal);return cap?{profileOwner:cap}:undefined;},
  business:async(_message,event)=>{const reply=await f.bridge.dispatch(event.msg,event);if(reply===undefined)return false;await event.reply(reply);return true;}});
 const send=async(parts:readonly {readonly type:string;readonly text?:string}[])=>{sent.push(parts.map(part=>part.text??"").join(""));return{status:"accepted"as const,messageId:"receipt"};};
 try{
  const message=(text:string,id:string)=>({...f.base,messageId:id,parts:[{type:"text"as const,text}]});
  await dispatcher(message("#角色列表","game-role-list"),f.life.signal,send);expect(sent).toHaveLength(1);expect(f.calls).toHaveLength(0);expect(sent[0]).not.toContain("频道管理员");
  await dispatcher(message("#频道角色列表","guild-roles"),f.life.signal,send);expect(sent.at(-1)).toContain("管理员");expect(f.calls.some(row=>row.operation.type==="guild.roles")).toBe(true);
  const count=f.calls.length;await dispatcher(message("#群角色列表","guild-roles-alias"),f.life.signal,send);expect(f.calls.length).toBeGreaterThan(count);expect(sent.at(-1)).toContain("管理员");
 }finally{await profiles.close();f.close();await rm(directory,{recursive:true,force:true});}
});

test("a replacement identity cannot confirm a draft issued before revocation",async()=>{
 const f=fixture();try{const token=f.token(await f.dispatch("#踢",{parts:[mention("target/opaque")]}));f.owner.abort();const replacement=f.identity();
 expect(await f.dispatch("#确认群操作 "+token,{},replacement)).toContain("失效");expect(writes(f)).toHaveLength(0);
 }finally{f.close();}
});
