import {test,expect} from "bun:test";
import {createIcqqFileTransfer} from "../lib/adapters/icqq-file-transfer.ts";
import {OneBotCalls,type Send} from "../lib/adapters/onebot-calls.ts";
import {findQuotedGroupFile} from "../lib/adapters/quoted-group-file.ts";

function fixture(){
  let time=0,mode="normal",deletes=0;const pages:{pid:string;start:number;limit:number}[]=[];
  const rows=Array.from({length:101},(_,n)=>({fid:"file-"+n,pid:"/",name:"file-"+n+".bin",user_id:10002,is_dir:false,size:3,busid:102}));
  const root:unknown[]=[{fid:"/nested",pid:"/",name:"nested",user_id:10002,is_dir:true},...rows];
  const child=[{fid:"child",pid:"/nested",name:"child.bin",user_id:10002,is_dir:false,size:3,busid:102}];
  const fs={dir:async(pid="/",start=0,limit=100):Promise<unknown>=>{
    pages.push({pid,start,limit});if(mode==="throw")throw Error("network");
    if(mode==="repeat")return root.slice(0,limit);
    return (pid==="/"?root:child).slice(start,start+limit);
  },rm:async(fid:string)=>{deletes++;expect(fid.startsWith("/")).toBe(false);if(mode==="delete-unknown")throw Error("network");}};
  const native={uin:10001,pickFriend:()=>({}),pickGroup:()=>({fs,getFileUrl:async(fid:string)=>"https://gzc-download.ftn.qq.com/"+fid})};
  const transfer=createIcqqFileTransfer(10001,native,()=>true,{clock:()=>time,request:(async()=>new Response(Uint8Array.of(1,2,3))) as unknown as typeof fetch});
  const c=new AbortController(),calls=new OneBotCalls();
  const send:Send=frame=>{void transfer.execute(frame.action,frame.params as Record<string,unknown>,c.signal).then(result=>{
    if(result&&frame.echo!==undefined)calls.receive({...result,retcode:result.status==="ok"?0:result.retcode,echo:frame.echo});
  });return true;};
  return {transfer,c,calls,send,pages,root,native,mode:(value:string)=>mode=value,advance:()=>time+=3600000,deletes:()=>deletes};
}

test("group lists paginate and preserve observed handles for quoted matching, folder lookup and download",async()=>{
  const f=fixture();try{
    const observed=f.transfer.observe("group",20001,"file-0","file-0.bin",3)!;
    expect(f.transfer.observe("group",20001,"file-0","renamed.bin",3)).toBeUndefined();
    expect(f.transfer.observe("group",20001,"file-0","file-0.bin",4)).toBeUndefined();
    const page=await f.calls.readGroupFiles(f.send,20001,"/",f.c.signal) as any;
    expect(page.files).toHaveLength(101);expect(page.folders).toHaveLength(1);
    expect(f.pages).toEqual([{pid:"/",start:0,limit:100},{pid:"/",start:100,limit:100}]);
    expect(page.files[0]).toEqual({group_id:20001,file_id:observed,file_name:"file-0.bin",file_size:3,busid:102,uploader:10002,parent_folder_id:"/"});
    expect(await findQuotedGroupFile(20001,{id:observed,size:3,uploader:10002},"onebot",f.c.signal,()=>true,
      (folder,signal)=>f.calls.readGroupFiles(f.send,20001,folder,signal))).toEqual({busId:102});
    const folder=page.folders[0].folder_id;
    expect(folder).toMatch(/^icqqfolder_[a-f0-9]{32}$/u);
    const nested=await f.calls.readGroupFiles(f.send,20001,folder,f.c.signal) as any;
    expect(nested.files[0].parent_folder_id).toBe(folder);expect(f.pages.at(-1)?.pid).toBe("/nested");
    const read=await f.transfer.execute("get_file",{file:nested.files[0].file_id},f.c.signal);
    expect(read).toEqual({status:"ok",data:{file_name:"child.bin",base64:"AQID"}});
    expect((await f.transfer.execute("get_group_files_by_folder",{group_id:20002,folder_id:folder},f.c.signal))?.status).toBe("failed");
    expect((await f.transfer.execute("get_group_files_by_folder",{group_id:20001,folder_id:"/nested"},f.c.signal))?.status).toBe("failed");
  }finally{f.calls.close();f.c.abort();}
});

test("group file deletion uses only list-verified file scope and unknown writes never replay",async()=>{
  const f=fixture();try{
    const page=(await f.transfer.execute("get_group_root_files",{group_id:20001},f.c.signal) as any).data;
    const file=page.files[0].file_id,folder=page.folders[0].folder_id;
    for(const params of [{group_id:20001,file_id:"file-0",busid:102},{group_id:20002,file_id:file,busid:102},
      {group_id:20001,file_id:folder,busid:102},{group_id:20001,file_id:file,busid:103}])
      expect((await f.transfer.execute("delete_group_file",params,f.c.signal))?.status).toBe("failed");
    expect(f.deletes()).toBe(0);
    expect(await f.calls.deleteGroupFile(f.send,20001,file,102,f.c.signal)).toBe("confirmed");expect(f.deletes()).toBe(1);
    expect(await f.calls.deleteGroupFile(f.send,20001,file,102,f.c.signal)).toBe("rejected");expect(f.deletes()).toBe(1);
    f.mode("delete-unknown");const uncertain=page.files[1].file_id;
    expect(await f.calls.deleteGroupFile(f.send,20001,uncertain,102,f.c.signal)).toBe("unknown");expect(f.deletes()).toBe(2);
    expect(await f.calls.deleteGroupFile(f.send,20001,uncertain,102,f.c.signal)).toBe("rejected");expect(f.deletes()).toBe(2);
    f.advance();expect((await f.transfer.execute("delete_group_file",{group_id:20001,file_id:page.files[2].file_id,busid:102},f.c.signal))?.status).toBe("failed");
  }finally{f.calls.close();f.c.abort();}
});

test("partial, repeated, malformed or cancelled folder pages never masquerade as complete",async()=>{
  const f=fixture();try{
    const execute=()=>f.transfer.execute("get_group_root_files",{group_id:20001,file_count:100},f.c.signal);
    expect(await execute()).toEqual({status:"unknown",retcode:1500});
    f.mode("repeat");expect(await f.transfer.execute("get_group_root_files",{group_id:20001},f.c.signal)).toEqual({status:"unknown",retcode:1500});
    f.mode("throw");expect(await execute()).toEqual({status:"unknown",retcode:1500});
    f.mode("normal");(f.root[1] as any).is_dir=true;
    expect(await f.transfer.execute("get_group_root_files",{group_id:20001},f.c.signal)).toEqual({status:"unknown",retcode:1500});
    f.c.abort();expect(await execute()).toEqual({status:"failed",retcode:1404});
  }finally{f.calls.close();f.c.abort();}
});

test("group deletion cancellation after SDK submission is unknown and cannot be replayed",async()=>{
  let writes=0;
  const fs={dir:async()=>[{fid:"only",pid:"/",name:"only.bin",user_id:10002,is_dir:false,size:3,busid:102}],rm:async()=>{writes++;await new Promise<void>(()=>{});}};
  const native={uin:10001,pickFriend:()=>({}),pickGroup:()=>({fs})};
  const transfer=createIcqqFileTransfer(10001,native,()=>true),read=new AbortController();
  const page=(await transfer.execute("get_group_root_files",{group_id:20001},read.signal) as any).data;
  const signal=new AbortController(),params={group_id:20001,file_id:page.files[0].file_id,busid:102};
  const pending=transfer.execute("delete_group_file",params,signal.signal);expect(writes).toBe(1);signal.abort();
  expect(await pending).toEqual({status:"unknown",retcode:1500});
  expect(await transfer.execute("delete_group_file",params,read.signal)).toEqual({status:"failed",retcode:1404});expect(writes).toBe(1);
});

test("ten thousand list entries retain stable indexed handles across full repeated enumeration",async()=>{
  let requests=0;
  const rows=Array.from({length:10000},(_,n)=>({fid:"bulk-"+n,pid:"/",name:"file-"+n+".bin",user_id:10002,is_dir:false,size:3,busid:102}));
  const native={uin:10001,pickFriend:()=>({}),pickGroup:()=>({fs:{dir:async(_pid="/",start=0,limit=100)=>{requests++;return rows.slice(start,start+limit);}}})};
  const transfer=createIcqqFileTransfer(10001,native,()=>true),signal=new AbortController().signal;
  const first=await transfer.execute("get_group_root_files",{group_id:20001},signal) as any;
  expect(first.status).toBe("ok");expect(first.data.files).toHaveLength(10000);expect(requests).toBe(101);
  const second=await transfer.execute("get_group_root_files",{group_id:20001},signal) as any;
  expect(second.status).toBe("ok");expect(requests).toBe(202);
  expect(second.data.files.map((file:any)=>file.file_id)).toEqual(first.data.files.map((file:any)=>file.file_id));
});
