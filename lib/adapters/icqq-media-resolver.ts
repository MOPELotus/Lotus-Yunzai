import { randomUUID } from "node:crypto";
import type { LocalOneBotActionResult } from "./onebot.ts";

type Row = Readonly<Record<string, unknown>>;
export type IcqqMediaType = "image" | "record" | "video";
export interface IcqqMediaTarget {
  getPicUrl?(element: Row): Promise<string | null | undefined>;
  getVideoUrl?(element: Row): Promise<string | null | undefined>;
  getPttUrl?(element: Row): Promise<string | null | undefined>;
}
interface Client {
  readonly uin: number;
  pickMember?(group: number, peer: number, strict?: boolean): IcqqMediaTarget;
  pickFriend(peer: number, strict?: boolean): IcqqMediaTarget;
  pickGroup(peer: number, strict?: boolean): IcqqMediaTarget;
}
interface Entry { readonly type: IcqqMediaType; readonly kind: "private"|"group"; readonly peer: number; readonly element: Row; readonly sourceGroup?: number; readonly expires: number }
const id=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
/** CDN URLs returned by the SDK must also pass the shared byte reader's QQ host restrictions. */
export function icqqMediaUrl(value:unknown):string|undefined {
  if(typeof value!=="string"||value.length>8192||/[\\\s\u0000-\u001f\u007f]/u.test(value))return;
  const url=URL.parse(value);
  if(!url||!["https:","http:"].includes(url.protocol)||url.username||url.password||url.port||url.hash)return;
  const qq=url.hostname.endsWith(".qq.com")||url.hostname.endsWith(".qq.com.cn");
  const pic=url.hostname==="gchat.qpic.cn"&&(url.pathname==="/download"||url.pathname.startsWith("/gchatpic_new/"))||
    url.hostname==="c2cpicdw.qpic.cn"&&url.pathname.startsWith("/offpic_new/");
  if(!qq&&!pic)return;
  // Require the secure transport accepted by the shared bounded byte reader.
  url.protocol="https:";return url.href;
}
/** Original provider elements are bounded snapshots held only inside this connection. */
export function createIcqqMediaResolver(account:number,native:Client,isOnline:()=>boolean,clock=Date.now){
  const entries=new Map<string,Entry>();
  const active=(signal:AbortSignal)=>!signal.aborted&&native.uin===account&&isOnline();
  function observe(type:IcqqMediaType,kind:Entry["kind"],peer:number,source:Row,sourceGroup?:number):string|undefined{
    if(native.uin!==account||!isOnline()||!id(peer)||(sourceGroup!==undefined&&(kind!=="private"||!id(sourceGroup))))return;
    const element:Record<string,unknown>={type,file:""};
    // Never retain arbitrary paths, URLs, headers, getters, functions or caller-owned objects.
    for(const key of ["fid","md5","sha1","name"]){
      const property=Object.getOwnPropertyDescriptor(source,key);
      if(property&&"value"in property&&typeof property.value==="string"&&property.value.length<=4096&&!/[\u0000-\u001f\u007f]/u.test(property.value))element[key]=property.value;
    }
    const file=Object.getOwnPropertyDescriptor(source,"file")?.value;
    if(typeof file==="string"&&file.length<=65536&&/^protobuf:\/\/[A-Za-z0-9+/]+={0,2}$/u.test(file))element.file=file;
    for(const key of ["size","seconds","width","height"]){
      const value=Object.getOwnPropertyDescriptor(source,key)?.value;
      if(typeof value==="number"&&Number.isSafeInteger(value)&&value>=0)element[key]=value;
    }
    const nt=Object.getOwnPropertyDescriptor(source,"nt")?.value;
    if(typeof nt==="boolean")element.nt=nt;
    const url=icqqMediaUrl(Object.getOwnPropertyDescriptor(source,"url")?.value);
    if(url)element.url=url;
    if(!element.fid&&!element.file&&!url)return;
    const handle="icqqmedia_"+randomUUID().replaceAll("-","");
    entries.set(handle,{type,kind,peer,...(sourceGroup!==undefined?{sourceGroup}:{}),element:Object.freeze(element),expires:clock()+60*60_000});
    if(entries.size>1024)entries.delete(entries.keys().next().value!);
    return handle;
  }
  async function resolve(kind:Entry["kind"],peer:number,handle:unknown,signal:AbortSignal,expectedType?:IcqqMediaType):Promise<string|undefined>{
    const entry=typeof handle==="string"?entries.get(handle):undefined;
    if(!active(signal)||!entry||(expectedType!==undefined&&entry.type!==expectedType)||entry.expires<=clock()||entry.kind!==kind||entry.peer!==peer)return;
    if(entry.sourceGroup!==undefined&&!native.pickMember)return;
    let target:IcqqMediaTarget;
    try{target=entry.sourceGroup!==undefined?native.pickMember!(entry.sourceGroup,peer,false):kind==="group"?native.pickGroup(peer,true):native.pickFriend(peer,true);}catch{return;}
    const method=entry.type==="image"?target.getPicUrl:entry.type==="video"?target.getVideoUrl:target.getPttUrl;
    if(typeof method!=="function")return;
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
    let cancel:(()=>void)|undefined;
    try{
      const result=await Promise.race([Promise.resolve().then(()=>method.call(target,entry.element)),new Promise<undefined>(done=>{
        cancel=()=>done(undefined);deadline.addEventListener("abort",cancel,{once:true});if(deadline.aborted)cancel();
      })]);
      return active(deadline)&&entry.expires>clock()?icqqMediaUrl(result):undefined;
    }catch{return;}finally{if(cancel)deadline.removeEventListener("abort",cancel);}
  }
  async function execute(action:string,params:Row,signal:AbortSignal):Promise<LocalOneBotActionResult|undefined>{
    const type=({get_image:"image",get_record:"record",get_video:"video"} as const)[action as "get_image"];
    if(!type)return;
    const handle=params.file,entry=typeof handle==="string"?entries.get(handle):undefined;
    const kind=params.message_type,peer=kind==="group"?params.group_id:params.user_id;
    if(!entry||entry.type!==type||(kind!=="group"&&kind!=="private")||!id(peer)||entry.kind!==kind||entry.peer!==peer||entry.expires<=clock()||!active(signal))return {status:"failed",retcode:1404};
    const url=await resolve(kind,peer,handle,signal,type);
    return url?{status:"ok",data:{url}}:{status:"unknown",retcode:1500};
  }
  return {observe,resolve,execute};
}
