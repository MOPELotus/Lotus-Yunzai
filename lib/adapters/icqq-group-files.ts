import { randomUUID } from "node:crypto";
import { isChatFileName } from "../chat-files.ts";
import type { LocalOneBotActionResult } from "./onebot.ts";

type Row=Readonly<Record<string,unknown>>;
export interface IcqqGroupFileSystem {
  dir?(parent?:string,start?:number,limit?:number):Promise<unknown>;
  rm?(fid:string):Promise<void>;
}
interface Native { readonly uin:number; pickGroup(peer:number,strict?:boolean):{readonly fs?:IcqqGroupFileSystem} }
interface FileEntry { readonly group:number;readonly fid:string;readonly name:string;readonly size:number;readonly busid:number;readonly uploader:number;readonly expires:number;attempted:boolean }
interface FolderEntry {readonly group:number;readonly fid:string;readonly parent:string;readonly name:string;readonly expires:number}
const row=(v:unknown):v is Row=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const nonnegative=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const opaque=(v:unknown):v is string=>typeof v==="string"&&v.length>0&&v.length<=4096&&!/[\s\p{Cc}\p{Cf}]/u.test(v)&&v!=="."&&v!=="..";
const denied=():LocalOneBotActionResult=>({status:"failed",retcode:1404});
const unknown=():LocalOneBotActionResult=>({status:"unknown",retcode:1500});
async function bounded<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  let cancel:(()=>void)|undefined;
  try{return await Promise.race([work,new Promise<T>((_,reject)=>{cancel=()=>reject(signal.reason);signal.addEventListener("abort",cancel,{once:true});if(signal.aborted)cancel();})]);}
  finally{if(cancel)signal.removeEventListener("abort",cancel);}
}
/** Folder enumeration and deletion share the connection's opaque file handles with ordinary downloads. */
export function createIcqqGroupFiles(account:number,native:Native,isOnline:()=>boolean,
  observe:(group:number,fid:string,name:string,size:number)=>string|undefined,clock=Date.now){
  const files=new Map<string,FileEntry>(),folders=new Map<string,FolderEntry>(),folderReferences=new Map<string,string>();
  const folderKey=(group:number,fid:string)=>JSON.stringify([group,fid]);
  function forgetFolder(handle:string){
    const entry=folders.get(handle);
    if(entry){const key=folderKey(entry.group,entry.fid);if(folderReferences.get(key)===handle)folderReferences.delete(key);folders.delete(handle);}
  }
  const active=(signal:AbortSignal)=>!signal.aborted&&native.uin===account&&isOnline();
  function folderHandle(group:number,fid:string,parent:string,name:string):string|undefined{
    const key=folderKey(group,fid),existing=folderReferences.get(key),entry=existing===undefined?undefined:folders.get(existing);
    if(existing&&entry&&entry.expires<=clock())forgetFolder(existing);
    else if(existing&&entry){
      if(entry.parent!==parent||entry.name!==name)return;
      folders.delete(existing);folders.set(existing,entry);return existing;
    }
    const handle="icqqfolder_"+randomUUID().replaceAll("-","");folders.set(handle,{group,fid,parent,name,expires:clock()+3600000});
    folderReferences.set(key,handle);if(folders.size>12000)forgetFolder(folders.keys().next().value!);return handle;
  }
  async function execute(action:string,params:Row,signal:AbortSignal):Promise<LocalOneBotActionResult|undefined>{
    if(!["get_group_root_files","get_group_files_by_folder","delete_group_file"].includes(action))return;
    if(!id(params.group_id)||!active(signal))return denied();
    const group=params.group_id,fs=native.pickGroup(group,true).fs;
    if(action==="delete_group_file"){
      const handle=params.file_id,entry=typeof handle==="string"?files.get(handle):undefined;
      if(!entry||entry.group!==group||entry.expires<=clock()||entry.attempted||entry.busid!==params.busid||!fs?.rm)return denied();
      // Native rm can remove entire directories; only list-verified non-directory IDs enter this map.
      entry.attempted=true;
      try{await bounded(fs.rm(entry.fid),AbortSignal.any([signal,AbortSignal.timeout(10000)]));
        return active(signal)?{status:"ok",data:null}:unknown();
      }catch{return unknown();}
    }
    if(!fs?.dir)return denied();
    const folder=action==="get_group_root_files"?"/":params.folder_id;
    const parent=folder==="/"?undefined:typeof folder==="string"?folders.get(folder):undefined;
    if(parent&&parent.expires<=clock())forgetFolder(String(folder));
    if(folder!=="/"&&(!parent||parent.group!==group||parent.expires<=clock()))return denied();
    const requested=params.file_count??10000;
    if(!id(requested)||requested>10000)return denied();
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(5000)]),raw:Row[]=[],seen=new Set<string>();
    const pid=parent?.fid??"/";
    try{
      for(let page=0;page<102;page++){
        if(!active(deadline))return unknown();
        const limit=Math.min(100,requested-raw.length+1);
        const batch=await bounded(fs.dir(pid,raw.length,limit),deadline);
        if(!active(deadline)||!Array.isArray(batch)||batch.length>limit)return unknown();
        for(const item of batch){
          if(!row(item)||!opaque(item.fid)||item.fid===pid||item.pid!==pid||!isChatFileName(item.name)||!id(item.user_id)||typeof item.is_dir!=="boolean"||seen.has(item.fid))return unknown();
          if(item.is_dir?!item.fid.startsWith("/"):item.fid.startsWith("/")||!nonnegative(item.size)||!id(item.busid)||item.busid>0xffffffff)return unknown();
          seen.add(item.fid);raw.push(item);
          if(raw.length>requested)return unknown();
        }
        if(batch.length===limit)continue;
        const outputFiles:unknown[]=[],outputFolders:unknown[]=[];
        for(const item of raw){
          if(item.is_dir){
            const handle=folderHandle(group,item.fid as string,String(folder),item.name as string);if(!handle)return unknown();
            outputFolders.push({group_id:group,folder_id:handle,folder_name:item.name,parent_folder_id:folder,creator:item.user_id});
          }else{
            const handle=observe(group,item.fid as string,item.name as string,item.size as number);if(!handle)return unknown();
            const previous=files.get(handle);
            if(previous&&(previous.group!==group||previous.fid!==item.fid||previous.name!==item.name||previous.size!==item.size||previous.busid!==item.busid||previous.uploader!==item.user_id))return unknown();
            files.delete(handle);
            if(previous)files.set(handle,previous);else files.set(handle,{group,fid:item.fid as string,name:item.name as string,size:item.size as number,busid:item.busid as number,uploader:item.user_id as number,expires:clock()+3600000,attempted:false});
            if(files.size>12000)files.delete(files.keys().next().value!);
            outputFiles.push({group_id:group,file_id:handle,file_name:item.name,file_size:item.size,busid:item.busid,uploader:item.user_id,parent_folder_id:folder});
          }
        }
        return active(deadline)?{status:"ok",data:{files:outputFiles,folders:outputFolders}}:unknown();
      }
      return unknown();
    }catch{return unknown();}
  }
  return execute;
}
