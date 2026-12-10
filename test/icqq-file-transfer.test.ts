import { expect, test } from "bun:test";
import { createIcqqNativeBridge } from "../lib/adapters/icqq-native-bridge.ts";
import { createIcqqFileTransfer, icqqFileDownloadUrl } from "../lib/adapters/icqq-file-transfer.ts";
import { OneBotCalls, type Send } from "../lib/adapters/onebot-calls.ts";
import { maxChatFileBytes } from "../lib/chat-files.ts";

function fixture() {
  const sends: {kind:string;peer:number;bytes:Buffer;name?:string;folder?:string}[]=[];
  let fail=false, fid:unknown="private-native-fid";
  const native={uin:10001, getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),
    pickFriend:(peer:number)=>({sendMsg:async()=>({message_id:"msg"}),getFileUrl:async(id:string)=>`http://gzc-download.ftn.qq.com/ftn/${id}`,
      sendFile:async(bytes:Buffer,name?:string)=>{sends.push({kind:"private",peer,bytes,name});if(fail)throw new Error("ECONNRESET");return fid;}}),
    pickGroup:(peer:number)=>({sendMsg:async()=>({message_id:"msg"}),getFileUrl:async(id:string)=>`https://gzc-download.ftn.qq.com/ftn/${id}`,
      sendFile:async(bytes:Buffer,folder?:string,name?:string)=>{sends.push({kind:"group",peer,bytes,name,folder});if(fail)throw new Error("ECONNRESET");return {fid:"group-native-fid"};}})};
  return {native,sends,setFail:(value:boolean)=>fail=value,setFid:(value:unknown)=>fid=value};
}
function transport(bridge: ReturnType<typeof createIcqqNativeBridge>, calls: OneBotCalls, signal:AbortSignal):Send {
  return frame=>{void bridge.execute(frame.action,frame.params as Record<string,unknown>,signal).then(result=>{
    if(frame.echo!==undefined)calls.receive({...result,retcode:result.status==="ok"?0:result.retcode,echo:frame.echo});
  },()=>{if(frame.echo!==undefined)calls.receive({status:"unknown",retcode:1500,echo:frame.echo});});return true;};
}

test("native private and group bytes uploads report confirmed provider receipts through OneBotCalls",async()=>{
  const f=fixture(), c=new AbortController(), bridge=createIcqqNativeBridge(10001,f.native,()=>true),calls=new OneBotCalls();
  const send=transport(bridge,calls,c.signal), file={name:"sample.bin",bytes:new Uint8Array([0,127,255,1])};
  expect(await calls.uploadFile(send,{user_id:10002},file,c.signal)).toBe("confirmed");
  expect(await calls.uploadFile(send,{group_id:20001},file,c.signal)).toBe("confirmed");
  expect(f.sends.map(({kind,peer,name,folder})=>({kind,peer,name,folder}))).toEqual([
    {kind:"private",peer:10002,name:"sample.bin",folder:undefined},{kind:"group",peer:20001,name:"sample.bin",folder:"/"}]);
  expect([...f.sends[0]!.bytes]).toEqual([0,127,255,1]);
  calls.close();c.abort();
});

test("unsupported paths reject before native write and uncertain write is never replayed or reported rejected",async()=>{
  const f=fixture(),c=new AbortController(),bridge=createIcqqNativeBridge(10001,f.native,()=>true),calls=new OneBotCalls(),send=transport(bridge,calls,c.signal);
  for(const file of ["/home/private/token","file:///etc/passwd","https://example.test/file","base64://!!!"])
    expect((await bridge.execute("upload_private_file",{user_id:10002,name:"file.txt",file},c.signal)).status).toBe("failed");
  expect(f.sends).toHaveLength(0);
  f.setFail(true);
  expect(await calls.uploadFile(send,{user_id:10002},{name:"file.txt",bytes:new Uint8Array([1])},c.signal)).toBe("unknown");
  expect(f.sends).toHaveLength(1);
  f.setFail(false);f.setFid("");
  expect(await calls.uploadFile(send,{user_id:10002},{name:"file.txt",bytes:new Uint8Array([1])},c.signal)).toBe("unknown");
  expect(f.sends).toHaveLength(2);
  c.abort();calls.close();
});

test("observed scoped handles download bounded native URLs, refuse unknown peer/account and never expose SDK fid",async()=>{
  const f=fixture(),c=new AbortController();const requests:string[]=[];
  const request=(async(input:string|URL|Request,init?:RequestInit)=>{requests.push(String(input));expect(init?.redirect).toBe("error");expect(init?.credentials).toBe("omit");return new Response(new Uint8Array([1,2,3]));}) as typeof fetch;
  const bridge=createIcqqNativeBridge(10001,f.native,()=>true,undefined,{request});
  const frame=bridge.incoming({message_type:"private",user_id:10002,self_id:10001,message_id:"incoming-file",message:[{type:"file",fid:"provider/fid+123",name:"file.bin",size:3}]})!;
  const handle=(frame.message as {data:{file_id:string}}[])[0]!.data.file_id;
  expect(handle).toMatch(/^icqqfile_[a-f0-9]{32}$/u);expect(handle).not.toContain("provider");
  const url=await bridge.execute("get_private_file_url",{file_id:handle},c.signal);
  expect(url).toEqual({status:"ok",data:{url:"http://gzc-download.ftn.qq.com/ftn/provider/fid+123"}});
  expect((await bridge.execute("get_private_file_url",{file_id:handle,user_id:10003},c.signal)).status).toBe("failed");
  expect((await bridge.execute("get_group_file_url",{file_id:handle,group_id:20001},c.signal)).status).toBe("failed");
  expect((await bridge.execute("get_file",{file:handle},c.signal))).toEqual({status:"ok",data:{file_name:"file.bin",base64:"AQID"}});
  expect(requests).toHaveLength(1);
  const other=createIcqqNativeBridge(10001,f.native,()=>true,undefined,{request});
  expect((await other.execute("get_file",{file:handle},c.signal)).status).toBe("failed");expect(requests).toHaveLength(1);
  c.abort();expect((await bridge.execute("get_file",{file:handle},c.signal)).status).toBe("failed");
});

test("file URLs, limits, TTL and streamed bodies are validated before returning bytes",async()=>{
  for(const value of ["file:///etc/passwd","https://evil.test/file","https://qq.com.evil.test/file","http://127.0.0.1/file","https://user:pass@gzc-download.ftn.qq.com/file","https://gzc-download.ftn.qq.com:8443/file"])
    expect(icqqFileDownloadUrl(value)).toBeUndefined();
  const f=fixture();let clock=1000,network=0;
  const request=(async()=>{network++;return new Response(new Uint8Array([1,2,3,4]));}) as unknown as typeof fetch;
  const transfer=createIcqqFileTransfer(10001,f.native,()=>true,{request,clock:()=>clock}),c=new AbortController();
  const handle=transfer.observe("group",20001,"fid","test.bin",3)!;
  expect((await transfer.execute("get_file",{file:handle},c.signal))?.status).toBe("unknown");expect(network).toBe(1);
  const huge=transfer.observe("private",10002,"big","big.bin",maxChatFileBytes+1)!;
  expect((await transfer.execute("get_file",{file:huge},c.signal))?.status).toBe("unknown");expect(network).toBe(1);
  clock+=60*60_000;
  expect((await transfer.execute("get_file",{file:handle},c.signal))?.status).toBe("failed");expect(network).toBe(1);
});

test("native file attachment is readable through the actual QQ session and OneBotCalls fallback",async()=>{
  const {createOneBotLocalSession}=await import("../lib/adapters/onebot.ts");
  const {OneBotGroups}=await import("../lib/adapters/onebot-groups.ts");
  const f=fixture(),c=new AbortController();let actual:Uint8Array|undefined;
  const request=(async()=>new Response(new Uint8Array([6,7,8]))) as unknown as typeof fetch;
  const bridge=createIcqqNativeBridge(10001,f.native,()=>true,undefined,{request});
  const session=createOneBotLocalSession(10001,async event=>{
    if(event.post_type==="message"){
      expect(event.attachment?.name).toBe("attachment.bin");
      actual=await event.attachment?.read(c.signal);
    }
  },{signal:c.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],execute:bridge.execute});
  try{
    await session.receive(bridge.incoming({self_id:10001,message_type:"private",sub_type:"friend",user_id:10002,message_id:"filemessage",
      message:[{type:"file",name:"attachment.bin",fid:"native-fid",size:3}]}));
    expect(actual).toEqual(new Uint8Array([6,7,8]));
  }finally{c.abort();session.close();}
});

test("cancelled native upload remains unknown after submission and is not repeated",async()=>{
  const f=fixture(),c=new AbortController();let count=0;
  const native={...f.native,pickFriend:()=>({sendFile:async()=>{count++;return await new Promise<string>(()=>{});}})};
  const transfer=createIcqqFileTransfer(10001,native,()=>true);
  const pending=transfer.execute("upload_private_file",{user_id:10002,file:"base64://AQ==",name:"test.bin"},c.signal);
  expect(count).toBe(1);c.abort();
  expect((await pending)?.status).toBe("unknown");expect(count).toBe(1);
});
