import { hasPublicMode, samePath } from "../private-path.ts";
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,lstat,realpath,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {isScopedBusinessIdentity,matchesScopedBusinessIdentity,type ScopedBusinessIdentity} from '../scoped-business-identity.ts';
import {protocolConversationKey,type ProtocolIncomingMessage,type ProtocolProactiveTarget} from './optional-protocol.ts';
interface SavedDestination{version:1;key:string;target:ProtocolProactiveTarget;seenAt:number;actors:Record<string,string>}
export interface QqBotExecuteDestination{readonly target:ProtocolProactiveTarget;readonly seenAt:number;current():boolean;verify():Promise<void>}
/** Only an actual SDK event's send.createProactiveTarget result is observed here. */
export function createQqBotExecuteDestinations(options:{directory:string;signal:AbortSignal;clock?:()=>number}){
 const root=resolve(options.directory),now=options.clock??Date.now,serial=new Map<string,Promise<unknown>>();let closed=false;
 const keyFor=(key:string)=>createHash('sha256').update(key).digest('hex');
 async function directory(){await mkdir(root,{recursive:true,mode:0o700});const info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink()||hasPublicMode(info)||!samePath(await realpath(root), root))throw Error('qqbot-execute-destination-path');}
 const validTarget=(target:ProtocolProactiveTarget,key:string)=>target?.scope?.adapter==='qqbot'&&typeof target.token==='string'&&/^[A-Za-z0-9_-]{43}$/u.test(target.token)&&protocolConversationKey(target)===key;
 async function read(key:string){await directory();const file=join(root,keyFor(key)+'.json');const info=await lstat(file).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;});if(!info)return;
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||hasPublicMode(info)||info.size>256*1024)throw Error('qqbot-execute-destination-file');
  const value=JSON.parse(await readFile(file,'utf8')) as SavedDestination;
  if(value.version!==1||value.key!==key||!Number.isFinite(value.seenAt)||!validTarget(value.target,key)||!value.actors||typeof value.actors!=='object'||Object.keys(value.actors).length>512||Object.entries(value.actors).some(([actor,revision])=>!actor||actor.length>512||typeof revision!=='string'||!revision||revision.length>256))throw Error('qqbot-execute-destination-data');return value;
 }
 const live=(cap:ScopedBusinessIdentity)=>!closed&&!options.signal.aborted&&isScopedBusinessIdentity(cap)&&cap.current();
 return{async observe(message:ProtocolIncomingMessage,target:ProtocolProactiveTarget|undefined,cap:ScopedBusinessIdentity):Promise<boolean>{
  if(!target||!live(cap)||!matchesScopedBusinessIdentity(cap,message)||!validTarget(target,cap.conversationKey)||!message.messageId)return false;
  const key=cap.conversationKey,previous=serial.get(key)??Promise.resolve();const work=previous.catch(()=>{}).then(async()=>{
   await cap.verify();if(!live(cap))return false;const old=await read(key),actors={...old?.actors,[message.actor]:cap.authRevision};
   if(Object.keys(actors).length>512)delete actors[Object.keys(actors)[0]!];
   const saved:SavedDestination={version:1,key,target:structuredClone(target),seenAt:now(),actors},path=join(root,keyFor(key)+'.json'),stage=path+'.'+randomUUID()+'.tmp';
   try{await writeFile(stage,JSON.stringify(saved),{mode:0o600,flag:'wx'});await cap.verify();if(!live(cap))return false;await rename(stage,path);return true;}finally{await rm(stage,{force:true});}
  });serial.set(key,work);try{return await work;}finally{if(serial.get(key)===work)serial.delete(key);}
 },async lookup(cap:ScopedBusinessIdentity):Promise<QqBotExecuteDestination|undefined>{
  if(!live(cap))return;await serial.get(cap.conversationKey);await cap.verify();const saved=await read(cap.conversationKey);if(!saved||saved.actors[cap.protocolActor]!==cap.authRevision||!live(cap))return;
  const current=()=>live(cap),verify=async()=>{await cap.verify();if(!current())throw new DOMException('qqbot-execute-destination-revoked','AbortError');};
  const target=Object.freeze({...saved.target,scope:Object.freeze({...saved.target.scope}),conversation:Object.freeze({...saved.target.conversation})});return Object.freeze({target,seenAt:saved.seenAt,current,verify});
 },async close(){closed=true;await Promise.allSettled([...serial.values()]);serial.clear();}};
}
