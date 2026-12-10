import {test,expect,spyOn} from "bun:test";
import {createIcqqMediaResolver,icqqMediaUrl} from "../lib/adapters/icqq-media-resolver.ts";
import {createIcqqNativeBridge} from "../lib/adapters/icqq-native-bridge.ts";
import {createOneBotLocalSession} from "../lib/adapters/onebot.ts";
import {OneBotGroups} from "../lib/adapters/onebot-groups.ts";
import {readQqMessageSegmentMedia} from "../lib/chat-files.ts";

test("opaque media snapshots bind account, peer, type, TTL and hide raw SDK protocols",async()=>{
  let clock=0,calls=0;const seen:unknown[]=[];
  const target={getPicUrl:async(elem:unknown)=>{calls++;seen.push(elem);return "http://multimedia.nt.qq.com.cn/download?x=1";},getPttUrl:async()=>"https://grouptalk.c2c.qq.com/voice",getVideoUrl:async()=>"https://grouptalk.c2c.qq.com/video"};
  const native={uin:10001,pickFriend:()=>target,pickGroup:()=>target};
  const resolver=createIcqqMediaResolver(10001,native,()=>true,()=>clock),signal=new AbortController().signal;
  const source={type:"image",file:"protobuf://AQID",fid:"fid",nt:true,headers:{Authorization:"secret"},callback:()=>{throw Error();}};
  const handle=resolver.observe("image","private",10002,source)!;source.fid="mutated";
  expect(await resolver.resolve("group",10002,handle,signal)).toBeUndefined();
  expect(await resolver.resolve("private",10003,handle,signal)).toBeUndefined();
  expect(await resolver.resolve("private",10002,handle,signal,"video")).toBeUndefined();expect(calls).toBe(0);
  expect(await resolver.resolve("private",10002,handle,signal)).toBe("https://multimedia.nt.qq.com.cn/download?x=1");
  expect(seen).toEqual([{type:"image",file:"protobuf://AQID",fid:"fid",nt:true}]);
  expect(resolver.observe("image","private",10002,{file:"/etc/passwd",url:"https://evil.example/test"})).toBeUndefined();
  const other=createIcqqMediaResolver(10001,native,()=>true);expect(await other.resolve("private",10002,handle,signal)).toBeUndefined();
  native.uin=10003;expect(await resolver.resolve("private",10002,handle,signal)).toBeUndefined();native.uin=10001;
  clock=3600000;expect(await resolver.resolve("private",10002,handle,signal)).toBeUndefined();expect(calls).toBe(1);
  for(const bad of ["https://evil.qq.com.example/a","https://qq.com@evil.example/a","https://multimedia.nt.qq.com.cn:444/a","file:///etc/passwd","https://127.0.0.1/x"])
    expect(icqqMediaUrl(bad)).toBeUndefined();
});

test("SDK media read failures and cancellation remain unknown without retry",async()=>{
  let calls=0;const c=new AbortController();
  const target={getPttUrl:async()=>{calls++;throw Error("network");}};
  const resolver=createIcqqMediaResolver(10001,{uin:10001,pickFriend:()=>target,pickGroup:()=>target},()=>true);
  const file=resolver.observe("record","group",20001,{fid:"record",file:"protobuf://AQID"})!;
  expect(await resolver.execute("get_record",{file,message_type:"group",group_id:20001},c.signal)).toEqual({status:"unknown",retcode:1500});
  expect(calls).toBe(1);c.abort();
  expect(await resolver.execute("get_record",{file,message_type:"group",group_id:20001},c.signal)).toEqual({status:"failed",retcode:1404});expect(calls).toBe(1);
});

test("native local session lazily resolves media through bounded shared reader and quoted message",async()=>{
  const signal=new AbortController();let resolves=0,network=0;let quoted:any;let rawText="";
  const target={sendMsg:async()=>({message_id:"sent"}),getPicUrl:async()=>{resolves++;return "https://multimedia.nt.qq.com.cn/download?type=image";},
    getPttUrl:async()=>{resolves++;return "https://multimedia.nt.qq.com.cn/download?type=record";},getVideoUrl:async()=>{resolves++;return "https://multimedia.nt.qq.com.cn/download?type=video";}};
  const native={uin:10001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:()=>target,pickGroup:()=>target};
  const bridge=createIcqqNativeBridge(10001,native,()=>true);
  const fake=spyOn(globalThis,"fetch").mockImplementation((async()=>{network++;return new Response(Uint8Array.of(1,2,3));}) as unknown as typeof fetch);
  const callbacks:(()=>Promise<unknown>)[]=[];
  const session=createOneBotLocalSession(10001,async event=>{
    if(event.post_type!=="message")return;
    if(event.msg==="quoted") {quoted=await event.lookupMediaReply?.(signal.signal);return;}
    expect(resolves).toBe(0);expect(network).toBe(0);
    for(const part of event.message){if(typeof part==="string")continue;expect(typeof part.getDownloadUrl).toBe("function");callbacks.push(part.getDownloadUrl as ()=>Promise<unknown>);
      expect(await readQqMessageSegmentMedia(part,signal.signal)).toEqual(Uint8Array.of(1,2,3));}
  },{signal:signal.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],execute:bridge.execute,
    resolveMedia:(target,type,handle,active)=>bridge.resolveMedia("group_id"in target?"group":"private","group_id"in target?target.group_id:target.user_id,handle,active,type)});
  try{
    const first=bridge.incoming({self_id:10001,user_id:10002,message_type:"private",sub_type:"friend",message_id:"first",message:[{type:"image",file:"protobuf://AQID",fid:"img",nt:true},{type:"record",file:"protobuf://AQID",fid:"rec"},{type:"video",file:"protobuf://AQID",fid:"vid"}]})!;
    rawText=JSON.stringify(first);expect(rawText).not.toContain("protobuf://");expect(rawText).not.toContain('"fid"');
    await session.receive(first);expect(resolves).toBe(3);expect(network).toBe(3);
    await session.receive(bridge.incoming({self_id:10001,user_id:10002,message_type:"private",sub_type:"friend",message_id:"second",message:[{type:"reply",id:"first"},{type:"text",text:"quoted"}]}));
    expect(quoted?.message).toHaveLength(3);expect(typeof quoted.message[0].getDownloadUrl).toBe("function");
    expect(await readQqMessageSegmentMedia(quoted.message[0],signal.signal)).toEqual(Uint8Array.of(1,2,3));expect(resolves).toBe(4);
    session.close();expect(await callbacks[0]!()).toBeUndefined();expect(resolves).toBe(4);
  }finally{session.close();signal.abort();fake.mockRestore();}
});

test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("installed 1.13.8 contact objects delegate media URL methods without login or network",async()=>{
  const {createRequire}=await import("node:module"),{mkdtemp,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os"),{join}=await import("node:path");
  const localRequire=createRequire(import.meta.url);
  const sdk=localRequire("../adapters/icqq/node_modules/@icqqjs/icqq");
  const directory=await mkdtemp(join(tmpdir(),"lotus-icqq-media-sdk-"));
  const client=sdk.createClient({log_level:"off",data_dir:directory});
  try{
    for(const contact of [client.pickFriend(10002,false),client.pickGroup(20001,false)]){
      expect(typeof contact.getPicUrl).toBe("function");expect(typeof contact.getPttUrl).toBe("function");expect(typeof contact.getVideoUrl).toBe("function");
      expect(await contact.getPicUrl({type:"image",file:"",url:"https://multimedia.nt.qq.com.cn/download?i"})).toBe("https://multimedia.nt.qq.com.cn/download?i");
      expect(await contact.getPttUrl({type:"record",file:"",url:"https://grouptalk.c2c.qq.com/voice"})).toBe("https://grouptalk.c2c.qq.com/voice");
      let delegated=false;contact.getNTVideoUrl=async(element:unknown)=>{delegated=true;expect(element).toEqual({type:"video",file:"protobuf://AQID",nt:true});return "https://multimedia.nt.qq.com.cn/download?v";};
      expect(await contact.getVideoUrl({type:"video",file:"protobuf://AQID",nt:true})).toBe("https://multimedia.nt.qq.com.cn/download?v");expect(delegated).toBe(true);
    }
  }finally{client.terminate();await rm(directory,{recursive:true,force:true});}
});
