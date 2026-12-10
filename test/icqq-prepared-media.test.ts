import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMediaDelivery, type PreparedMediaScope } from "../lib/media-delivery.ts";
import { createIcqqFileTransfer } from "../lib/adapters/icqq-file-transfer.ts";

async function fixture(ttl=180_000) {
  const root=await mkdtemp(join(tmpdir(),"lotus-prepared-icqq-")),data=join(root,"data");
  await mkdir(join(data,"bilibili/tasks"),{recursive:true});
  const task=await mkdtemp(join(data,"bilibili/tasks/task-"));
  await writeFile(join(task,".lotus-media-task.json"),JSON.stringify({version:1,pid:process.pid}));
  const source=join(task,"source.bin");await writeFile(source,new Uint8Array([1,2,3]));
  const signal=new AbortController();const scope:PreparedMediaScope={account:10001,kind:"private",peer:10002,signal:signal.signal};
  const media=createMediaDelivery(data,()=>new URL("http://127.0.0.1:6789/"),ttl);
  return {root,data,source,signal,scope,media,async close(){signal.abort();await media.close();await rm(root,{recursive:true,force:true});}};
}

test("registered recipient-bound large media becomes a sealed SDK upload path and is released after sending",async()=>{
  const f=await fixture();let nativeSends=0,sealed="";
  try{
    const file=await open(f.source,"w");try{await file.truncate(17*1024*1024);await file.write(Uint8Array.of(42),0,1,0);await file.write(Uint8Array.of(73),0,1,17*1024*1024-1);}finally{await file.close();}
    const native={uin:10001,pickFriend:(peer:number)=>({sendFile:async(input:Buffer|string,name?:string)=>{
      nativeSends++;expect(peer).toBe(10002);expect(name).toBe("large.bin");expect(typeof input).toBe("string");sealed=input as string;
      const [stat,original]=await Promise.all([lstat(sealed),lstat(f.source)]);
      expect(stat.size).toBe(17*1024*1024);expect(stat.mode&0o777).toBe(0o400);expect(stat.ino).not.toBe(original.ino);
      const fd=await open(sealed,"r"),ends=Buffer.alloc(2);try{await fd.read(ends,0,1,0);await fd.read(ends,1,1,stat.size-1);}finally{await fd.close();}
      expect([...ends]).toEqual([42,73]);return "uploaded-fid";}}),pickGroup:()=>({})};
    const transfer=createIcqqFileTransfer(10001,native,()=>true,{resolvePreparedFile:f.media.resolvePreparedFile});
    expect(await f.media.deliver({path:f.source,name:"large.bin",type:"file"},async(uri,name)=>{
      const result=await transfer.execute("upload_private_file",{user_id:10002,file:uri,name},f.signal.signal);
      return result?.status==="ok"?"confirmed":result?.status==="unknown"?"unknown":"rejected";
    },f.scope)).toBe("confirmed");
    expect(nativeSends).toBe(1);expect(await Bun.file(sealed).exists()).toBe(false);
  }finally{await f.close();}
});

test("prepared capabilities reject fabricated URI, wrong account/conversation/name and unscoped legacy entries",async()=>{
  const f=await fixture();let uri="";
  try{
    await f.media.deliver({path:f.source,name:"sample.bin",type:"file"},async url=>{uri=url;return "confirmed";},f.scope);
    const request={account:10001,kind:"private" as const,peer:10002,uri,name:"sample.bin"};
    for(const wrong of [{...request,uri:"file://"+f.source},{...request,uri:uri+"?x"},{...request,account:10003},
      {...request,kind:"group" as const},{...request,peer:10004},{...request,name:"other.bin"}])
      expect(await f.media.resolvePreparedFile(wrong,f.signal.signal)).toBeUndefined();
    const lease=await f.media.resolvePreparedFile(request,f.signal.signal);expect(lease).toBeDefined();await lease?.release();
    let legacy="";await f.media.deliver({path:f.source,name:"sample.bin",type:"file"},async url=>{legacy=url;return "confirmed";});
    expect(await f.media.resolvePreparedFile({...request,uri:legacy},f.signal.signal)).toBeUndefined();
    expect(await f.media.handle(new Request(legacy))?.arrayBuffer()).toBeDefined();
  }finally{await f.close();}
});

test("expired/cancelled prepared capability and changed or symlinked spool file cannot reach the SDK",async()=>{
  const f=await fixture(25);let uri="";
  try{
    await f.media.deliver({path:f.source,name:"sample.bin",type:"file"},async url=>{uri=url;return "confirmed";},f.scope);
    const request={account:10001,kind:"private" as const,peer:10002,uri,name:"sample.bin"};
    await Bun.sleep(30);expect(await f.media.resolvePreparedFile(request,f.signal.signal)).toBeUndefined();
    await f.media.deliver({path:f.source,name:"sample.bin",type:"file"},async url=>{uri=url;return "confirmed";},f.scope);
    const pending=f.media.resolvePreparedFile({...request,uri},f.signal.signal);f.signal.abort();
    expect(await pending).toBeUndefined();
  }finally{await f.close();}
  const changed=await fixture();try{
    // Immediate, same-size rewrites can share filesystem timestamps. Content must still match registration.
    for (let round=0;round<24;round++) {
      await writeFile(changed.source,new Uint8Array([1,2,3]));
      expect(await changed.media.deliver({path:changed.source,name:"sample.bin",type:"file"},async url=>{uri=url;return "confirmed";},changed.scope)).toBe("confirmed");
      await writeFile(changed.source,new Uint8Array([4,5,6]));
      expect(await changed.media.resolvePreparedFile({account:10001,kind:"private",peer:10002,uri,name:"sample.bin"},changed.signal.signal)).toBeUndefined();
    }
  }finally{await changed.close();}
  const redirected=await fixture();try{
    await redirected.media.deliver({path:redirected.source,name:"sample.bin",type:"file"},async url=>{uri=url;return "confirmed";},redirected.scope);
    const spool=(await readdir(redirected.data)).find(name=>name.startsWith(".media-delivery-"))!;
    const target=join(redirected.data,spool,new URL(uri).pathname.split("/").at(-1)!);
    await rm(target);await symlink(redirected.source,target);
    expect(await redirected.media.resolvePreparedFile({account:10001,kind:"private",peer:10002,uri,name:"sample.bin"},redirected.signal.signal)).toBeUndefined();
  }finally{await redirected.close();}
});

test("unknown sealed-file send releases capability without automatic repeat",async()=>{
  const f=await fixture();let writes=0,sealed="";
  try{
    const native={uin:10001,pickFriend:()=>({sendFile:async(input:Buffer|string)=>{writes++;sealed=input as string;throw new Error("ECONNRESET");}}),pickGroup:()=>({})};
    const transfer=createIcqqFileTransfer(10001,native,()=>true,{resolvePreparedFile:f.media.resolvePreparedFile});
    expect(await f.media.deliver({path:f.source,name:"sample.bin",type:"file"},async(uri,name)=>{
      const result=await transfer.execute("upload_private_file",{user_id:10002,file:uri,name},f.signal.signal);
      return result?.status==="ok"?"confirmed":result?.status==="unknown"?"unknown":"rejected";
    },f.scope)).toBe("unknown");
    await Bun.sleep(5);expect(writes).toBe(1);expect(await Bun.file(sealed).exists()).toBe(false);
  }finally{await f.close();}
});

test("registered images, recordings and videos use sealed paths for messages and forwards, with type checks",async()=>{
  const {createIcqqNativeBridge}=await import("../lib/adapters/icqq-native-bridge.ts");
  const f=await fixture();let writes=0;const paths:string[]=[];
  try{
    const target={sendMsg:async(parts:unknown[])=>{writes++;return {message_id:"sent-"+writes};},
      makeForwardMsg:async(nodes:any[])=>{expect(await readFile(nodes[0].message[0].file)).toEqual(Buffer.from([1,2,3]));paths.push(nodes[0].message[0].file);return {type:"json",data:{}};}};
    const native={uin:10001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),
      pickFriend:()=>({...target,sendMsg:async(parts:any[])=>{
        if(parts[0].type!=="json"){expect(await readFile(parts[0].file)).toEqual(Buffer.from([1,2,3]));paths.push(parts[0].file);}
        return target.sendMsg(parts);
      }}),pickGroup:()=>target};
    const bridge=createIcqqNativeBridge(10001,native,()=>true,undefined,{resolvePreparedFile:f.media.resolvePreparedFile});
    for(const type of ["image","record","video"] as const){
      const source=f.source+({image:".png",record:".wav",video:".mp4"}[type]);await writeFile(source,Buffer.from([1,2,3]));
      expect(await f.media.deliver({path:source,name:"sample.bin",type},async(uri,name)=>{
        const bad=await bridge.execute("send_msg",{message_type:"private",user_id:10002,message:[{type:type==="image"?"video":"image",data:{file:uri,name}}]},f.signal.signal);
        expect(bad).toEqual({status:"failed",retcode:1404});
        expect((await bridge.execute("send_msg",{message_type:"private",user_id:10002,message:[{type,data:{file:uri,name}}]},f.signal.signal)).status).toBe("ok");
        expect((await bridge.execute("send_private_forward_msg",{user_id:10002,messages:[{type:"node",data:{user_id:10001,content:[{type,data:{file:uri,name}}]}}]},f.signal.signal)).status).toBe("ok");
        return "confirmed";
      },f.scope)).toBe("confirmed");
    }
    expect(writes).toBe(6);expect(paths.length).toBe(6);
    for(const path of paths)expect(await Bun.file(path).exists()).toBe(false);
  }finally{await f.close();}
});

test("ordinary and forward messages missing receipts stay unknown and never repeat",async()=>{
  const {createIcqqNativeBridge}=await import("../lib/adapters/icqq-native-bridge.ts");let writes=0;
  const target={sendMsg:async()=>{writes++;return {};},makeForwardMsg:async()=>({type:"json",data:{}})};
  const native={uin:10001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:()=>target,pickGroup:()=>target};
  const bridge=createIcqqNativeBridge(10001,native,()=>true),signal=new AbortController().signal;
  expect(await bridge.execute("send_msg",{message_type:"private",user_id:10002,message:"hello"},signal)).toEqual({status:"unknown",retcode:1500});
  expect(await bridge.execute("send_private_forward_msg",{user_id:10002,messages:[{type:"node",data:{content:"hello"}}]},signal)).toEqual({status:"unknown",retcode:1500});
  expect(writes).toBe(2);
});
