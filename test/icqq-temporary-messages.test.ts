import {test,expect} from "bun:test";
import {createIcqqNativeBridge} from "../lib/adapters/icqq-native-bridge.ts";
import {createOneBotLocalSession} from "../lib/adapters/onebot.ts";
import {OneBotGroups} from "../lib/adapters/onebot-groups.ts";
import type {MessageEvent} from "../lib/messages.ts";
function fixture(){
 const sends:{group:number;peer:number;parts:unknown[];quote?:unknown}[]=[];let friends=0;let prepared=0,released=0;
 const native={uin:20001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),
  pickFriend:()=>{friends++;throw Error("not a friend");},pickGroup:()=>{throw Error("not a group send");},
  pickMember:(group:number,peer:number,strict?:boolean)=>{expect(strict).toBe(false);return{
   sendMsg:async(parts:unknown[],quote?:unknown)=>{sends.push({group,peer,parts,quote});return{message_id:`sent-${sends.length}`};},
   makeForwardMsg:async(nodes:unknown[])=>({type:"json",data:{nodes}}),
  };}};
 const bridge=createIcqqNativeBridge(20001,native,()=>true,undefined,{resolvePreparedFile:async()=>{prepared++;return{path:"/tmp/synthetic-temp-media",size:3,release:async()=>{released++;}};}});
 const observe=(group:number,provider=`incoming-${group}`)=>bridge.incoming({message_type:"private",sub_type:"group",user_id:20002,
  message_id:provider,seq:group,rand:1,time:1,message:[{type:"text",text:"hello"}],sender:{user_id:20002,group_id:group}})!;
 return{bridge,native,sends,observe,get friends(){return friends;},get prepared(){return prepared;},get released(){return released;}};
}
test("temporary private replies keep per-event group context for same peer concurrently; normal local sessions never acquire hints",async()=>{
 const f=fixture();const c=new AbortController();const events:MessageEvent[]=[];
 const session=createOneBotLocalSession(20001,async e=>{if(e.post_type==="message")events.push(e);},{signal:c.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],localCapabilities:{temporaryMessages:true},execute:f.bridge.execute});
 try{
  await session.receive(f.observe(30001));await session.receive(f.observe(30002));expect(events).toHaveLength(2);
  await Promise.all(events.map((e,i)=>e.reply(`reply-${i}`)));await Bun.sleep(0);expect(f.sends.map(s=>s.group).sort()).toEqual([30001,30002]);expect(f.friends).toBe(0);
  expect(await events[0]!.forward!(["forward-body"])).toBe(true);
  expect(f.sends.at(-1)!.group).toBe(30001);
  expect(f.sends.every(s=>s.peer===20002)).toBe(true);
 }finally{session.close();c.abort();}
 const wire:Record<string,unknown>[]=[];const other=new AbortController();
 const plain=createOneBotLocalSession(20001,async e=>{if(e.post_type==="message")await e.reply("ordinary",false,{onDelivered:()=>{}});},{signal:other.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],execute:async(_a,p)=>{wire.push(p);return{status:"ok",data:{message_id:1}};}});
 try{await plain.receive({...f.observe(30003),localCapabilities:{temporaryMessages:true}});expect(wire.at(-1)).not.toHaveProperty("temp_group_id");}finally{plain.close();other.abort();}
});
test("temporary observed-message proofs reject mismatches, scope quoted replies and preserve forwards/inline/prepared media",async()=>{
 const f=fixture(),signal=new AbortController().signal;const frame=f.observe(30001),other=f.observe(30002);
 const hint={user_id:20002,temp_group_id:30001,temp_source_message_id:frame.message_id};
 const message=[{type:"text",data:{text:"reply"}}];
 for(const invalid of [{...hint,user_id:20003},{...hint,temp_group_id:30002},{...hint,temp_source_message_id:999999},{...hint,temp_source_message_id:undefined},{...hint,group_id:30001}])
  expect((await f.bridge.execute("send_msg",{...invalid,message_type:"private",message},signal)).status).toBe("failed");
 expect((await f.bridge.execute("send_msg",{...hint,message_type:"private",message:[{type:"reply",data:{id:String(other.message_id)}} ,...message]},signal)).status).toBe("failed");
 expect((await f.bridge.execute("send_msg",{...hint,message_type:"private",message:[{type:"reply",data:{id:String(frame.message_id)}},...message]},signal)).status).toBe("ok");
 for(const type of ["image","record","video"]){
  expect((await f.bridge.execute("send_msg",{...hint,message_type:"private",message:[{type,data:{file:"base64://AQID"}}]},signal)).status).toBe("ok");
  expect((await f.bridge.execute("send_msg",{...hint,message_type:"private",message:[{type,data:{file:"https://prepared.invalid/token",name:"fixture.bin"}}]},signal)).status).toBe("ok");
 }
 expect((await f.bridge.execute("send_private_forward_msg",{...hint,messages:[{type:"node",data:{user_id:20002,nickname:"fixture",content:message}}]},signal)).status).toBe("ok");
 expect(f.prepared).toBe(3);expect(f.released).toBe(3);expect(f.sends.every(s=>s.group===30001)).toBe(true);expect(f.friends).toBe(0);
 expect((await f.bridge.execute("upload_private_file",{...hint,file:"base64://AQID",name:"file.bin"},signal)).status).toBe("failed");
 const c=new AbortController();c.abort();const count=f.sends.length;expect((await f.bridge.execute("send_msg",{...hint,message_type:"private",message},c.signal)).status).toBe("failed");expect(f.sends).toHaveLength(count);
});
test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST!=="1")("actual SDK inherited Member.sendMsg uses temporary gid routing without friend cache",async()=>{
 const root="../adapters/icqq/node_modules/@icqqjs/icqq/lib/";
 const {Member}=await import(root+"group/member.mjs");const {DmProtocol}=await import(root+"friend/messaging.mjs");
 const captured:unknown[]=[];
 const client={uin:20001,sessionGeneration:1,useQQNT:false,fl:new Map(),gml:new Map()};
 const member=Object.create(Member.prototype);Object.assign(member,{c:client,uin:20002,gid:30001,
  _preprocess:async()=>({rich:{},brief:"fixture"}),dmProtocol:{sendProto:async(_p:unknown,_b:unknown,_f:unknown,_nt:unknown,uid:string,route:unknown)=>{captured.push(route);const wire=DmProtocol.prototype.routing.call({uin:20002},uid,false,route);expect(wire[3][2]).toBe(20002);return{message_id:"fixture"};}}});
 await member.sendMsg([{type:"text",text:"fixture"}]);expect(captured).toEqual([{gid:30001,temp:true}]);expect(client.fl.size).toBe(0);
});

test("temporary music refuses SDK share before any ordinary-DM or group write",async()=>{
 const {createIcqqNativeMusic}=await import("../lib/adapters/icqq-native-music.ts");let writes=0;
 const target={share:async()=>{writes++;}};const music=createIcqqNativeMusic(20001,{uin:20001,pickFriend:()=>target,pickGroup:()=>target},()=>true);
 const card={type:"qq" as const,url:"https://music.qq.com/page",audio:"https://music.qq.com/audio.mp3",image:"https://music.qq.com/cover.jpg",title:"fixture",singer:"fixture",content:"fixture"};
 expect(await music.send({user_id:20002,temp_group_id:30001,temp_source_message_id:1},card,new AbortController().signal)).toBe("rejected");expect(writes).toBe(0);
});

test("temporary outbound receipts never fall back to ordinary friend history",async()=>{
 const f=fixture();let historyReads=0;
 const native={...f.native,getChatHistory:async()=>{historyReads++;return[];}};
 const bridge=createIcqqNativeBridge(20001,native,()=>true),signal=new AbortController().signal;
 const frame=bridge.incoming({message_type:"private",sub_type:"group",user_id:20002,message_id:"temp-history",message:[{type:"text",text:"fixture"}],sender:{group_id:30001}})!;
 const hint={user_id:20002,temp_group_id:30001,temp_source_message_id:frame.message_id};
 for(const [action,payload]of [["send_msg",{message_type:"private",message:"fixture"}],["send_private_forward_msg",{messages:[{type:"node",data:{user_id:20002,content:[{type:"text",data:{text:"fixture"}}]}}]}]]as const){
  const result=await bridge.execute(action,{...hint,...payload},signal);expect(result.status).toBe("ok");
  if(result.status!=="ok")throw Error("missing receipt");
  expect((await bridge.execute("get_msg",{message_id:(result.data as {message_id:number}).message_id},signal)).status).toBe("failed");
 }
 expect(historyReads).toBe(0);expect((await bridge.execute("get_msg",{message_id:frame.message_id},signal)).status).toBe("ok");
});

test("inbound temporary media callbacks use their observed source group for a nonfriend in two groups",async()=>{
 const selected:{group:number;peer:number;type:string}[]=[];let friends=0;const c=new AbortController();
 const target=(group:number,peer:number)=>({sendMsg:async()=>({message_id:"unused"}),
  ...Object.fromEntries([["getPicUrl","image"],["getPttUrl","record"],["getVideoUrl","video"]].map(([method,type])=>[method,async()=>{selected.push({group,peer,type:type!});return`https://multimedia.nt.qq.com.cn/download?group=${group}&type=${type}`;}]))});
 const native={uin:20001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),
  pickFriend:()=>{friends++;throw Error("not a friend");},pickGroup:()=>{throw Error("not a group");},pickMember:(group:number,peer:number,strict?:boolean)=>{expect(strict).toBe(false);return target(group,peer);}};
 const bridge=createIcqqNativeBridge(20001,native,()=>true);const callbacks:(()=>Promise<unknown>)[]=[];
 const session=createOneBotLocalSession(20001,async e=>{if(e.post_type!=="message")return;for(const part of e.message){if(typeof part!=="string")callbacks.push(part.getDownloadUrl as ()=>Promise<unknown>);}},
 {signal:c.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],localCapabilities:{temporaryMessages:true},execute:bridge.execute,
  resolveMedia:(recipient,type,handle,signal)=>bridge.resolveMedia("group_id"in recipient?"group":"private","group_id"in recipient?recipient.group_id:recipient.user_id,handle,signal,type)});
 try{
  for(const group of [30001,30002]){
   const frame=bridge.incoming({message_type:"private",sub_type:"group",user_id:20002,message_id:`media-${group}`,sender:{group_id:group},
    message:["image","record","video"].map(type=>({type,fid:`${group}-${type}`,file:"protobuf://AQID"}))})!;
   expect(JSON.stringify(frame)).not.toContain("protobuf://");await session.receive(frame);
  }
  expect(callbacks).toHaveLength(6);expect(selected).toHaveLength(0);
  await Promise.all(callbacks.map(callback=>callback()));expect(selected.map(x=>x.group)).toEqual([30001,30001,30001,30002,30002,30002]);
  expect(selected.map(x=>x.type)).toEqual(["image","record","video","image","record","video"]);expect(friends).toBe(0);
  session.close();expect(await callbacks[0]!()).toBeUndefined();expect(selected).toHaveLength(6);
 }finally{session.close();c.abort();}
});

test("temporary media entries retain TTL/type/peer/account guards and never fall back when member API is absent",async()=>{
 const {createIcqqMediaResolver}=await import("../lib/adapters/icqq-media-resolver.ts");let now=0,reads=0,friends=0;
 const native={uin:20001,pickFriend:()=>{friends++;return{};},pickGroup:()=>({}),pickMember:()=>({getPicUrl:async()=>{reads++;return"https://multimedia.nt.qq.com.cn/download";}})};
 const resolver=createIcqqMediaResolver(20001,native,()=>true,()=>now),signal=new AbortController().signal;
 const handle=resolver.observe("image","private",20002,{fid:"fixture"},30001)!;
 expect(await resolver.resolve("private",20003,handle,signal,"image")).toBeUndefined();expect(await resolver.resolve("group",20002,handle,signal,"image")).toBeUndefined();
 expect(await resolver.resolve("private",20002,handle,signal,"video")).toBeUndefined();expect(reads).toBe(0);
 expect(await resolver.resolve("private",20002,handle,signal,"image")).toContain("multimedia.nt.qq.com.cn");
 native.uin=20003;expect(await resolver.resolve("private",20002,handle,signal)).toBeUndefined();native.uin=20001;
 now=3600000;expect(await resolver.resolve("private",20002,handle,signal)).toBeUndefined();expect(reads).toBe(1);expect(friends).toBe(0);
 const missing=createIcqqMediaResolver(20001,{uin:20001,pickFriend:()=>{friends++;return{};},pickGroup:()=>({})},()=>true);
 const unavailable=missing.observe("image","private",20002,{fid:"fixture"},30001)!;
 expect(await missing.resolve("private",20002,unavailable,signal)).toBeUndefined();expect(friends).toBe(0);
});
