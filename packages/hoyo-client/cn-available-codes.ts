import type { Game } from '@lotus-yunzai/account';
import type { HoyoTransport } from './credentials.ts';
import { withoutReadRetries } from '@lotus-yunzai/http';
import { HoyoRequestError } from './errors.ts';
import { setTimeout as delay } from 'node:timers/promises';

export const CN_AVAILABLE_CODE_SOURCES: Readonly<Record<Game,string>> = {
 gs:'https://gachage.win/zh/genshin/codes/',sr:'https://gachage.win/zh/hsr/codes/',zzz:'https://gachage.win/zh/zzz/codes/',
};
export interface CnAvailableCodeResult {
 readonly game:Game;readonly status:'available'|'empty';readonly source:string;readonly checkedAt:number;
 readonly codes:readonly string[];readonly unverified:readonly string[];
}
const failure=(reason:string,status?:number)=>new HoyoRequestError('response',reason,status);
function expiryTime(value:string):number {
 const parts=/^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/iu.exec(value);
 if(!parts)return NaN;
 const year=Number(parts[1]),month=Number(parts[2]),day=Number(parts[3]),calendar=new Date(0);
 calendar.setUTCFullYear(year,month-1,day);
 if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()+1!==month||calendar.getUTCDate()!==day)return NaN;
 return Date.parse(value);
}
export function parseCnAvailableCodes(html:string,now:number):{codes:string[];unverified:string[]} {
 const panel=html.match(/<section\b[^>]*\sdata-panel=["']国服["'][^>]*>([\s\S]*?)<\/section>/u)?.[1];
 if(panel===undefined)throw failure('cn-code-panel-missing');
 const rows=panel.matchAll(/(<div\b(?=[^>]*\sdata-code-row=["'])[^>]*>)([\s\S]*?)(?=<div\b[^>]*\sdata-code-row=["']|$)/gu),entries=new Map<string,{code:string;unverified:boolean}>();let count=0;
 for(const[,tag,body]of rows){
  if(tag===undefined||body===undefined)throw failure('cn-code-row-format');
  if(++count>256)throw failure('cn-code-row-limit');
  if(/\bis-expired\b/u.test(tag))continue;
  const code=tag.match(/\sdata-code-row=["']([\p{L}\p{N}_-]{3,64})["']/u)?.[1];
  if(!code)throw failure('cn-code-invalid');
  const expiry=tag.match(/\sdata-expires=["']([^"']+)["']/u)?.[1],time=expiry?expiryTime(expiry):NaN;
  if(expiry&&!Number.isFinite(time))throw failure('cn-code-expiry-format');
  if(Number.isFinite(time)&&time<=now)continue;
  const unverified=/\bclass=["'][^"']*\bunverified\b/u.test(body),key=code.toLowerCase(),old=entries.get(key);
  if(old)old.unverified ||= unverified;else entries.set(key,{code,unverified});
 }
 if(!count&&!/暂无|尚无|没有可用|no (?:active|available)/iu.test(panel.replace(/<[^>]*>/gu,'')))throw failure('cn-code-row-format');
 const values=[...entries.values()];return{codes:values.map(v=>v.code),unverified:values.filter(v=>v.unverified).map(v=>v.code)};
}
async function readHtml(response:Response,signal:AbortSignal) {
 const reader=response.body?.getReader();if(!reader)throw failure('cn-code-empty-body');
 const parts:Uint8Array[]=[];let bytes=0;
 try{for(;;){signal.throwIfAborted();const {done,value}=await awaitActive(reader.read(),signal);if(done)break;bytes+=value.length;if(bytes>3*1024*1024)throw failure('cn-code-size-limit');parts.push(value);}signal.throwIfAborted();return Buffer.concat(parts).toString('utf8');}
 catch(error){await reader.cancel().catch(()=>undefined);throw error;}finally{reader.releaseLock();}
}
function awaitActive<T>(task:Promise<T>,signal?:AbortSignal):Promise<T> {
 if(!signal)return task;if(signal.aborted)return Promise.reject(signal.reason);
 return new Promise((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});task.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});
}
export function createCnAvailableCodeService(options:{readonly transport?:HoyoTransport;readonly now?:()=>number;readonly signal?:AbortSignal;readonly wait?:(ms:number,signal:AbortSignal)=>Promise<void>}={}) {
 const transport=options.transport??fetch,now=options.now??Date.now,wait=options.wait??((ms,signal)=>delay(ms,undefined,{signal}));
 const cache=new Map<Game,{html:string;at:number}>(),inflight=new Map<Game,Promise<{html:string;at:number}>>();
 async function load(game:Game) {
  const signal=AbortSignal.any([AbortSignal.timeout(20000),...(options.signal?[options.signal]:[])]);let last:unknown;
  for(let attempt=0;attempt<3;attempt++){
   if(attempt)await wait(attempt*150,signal);signal.throwIfAborted();
   try{const url=new URL(CN_AVAILABLE_CODE_SOURCES[game]),response=await withoutReadRetries(()=>transport(url,{method:'GET',redirect:'error',credentials:'omit',headers:{Accept:'text/html'},signal}));
    if(response.redirected||(response.url&&response.url!==url.href)){await response.body?.cancel();throw failure('cn-code-redirect');}
    if(!response.ok){await response.body?.cancel();const e=new HoyoRequestError('http','cn-code-http',response.status);if(![403,429].includes(response.status)&&response.status<500)throw e;last=e;continue;}
    const html=await readHtml(response,signal);parseCnAvailableCodes(html,now());const result={html,at:now()};cache.set(game,result);return result;
   }catch(error){signal.throwIfAborted();if(error instanceof HoyoRequestError&&error.code!=='transport')throw error;last=error;}
  }
  throw last??failure('cn-code-request-failed');
 }
 return{async query(game:Game,signal?:AbortSignal):Promise<CnAvailableCodeResult>{
  options.signal?.throwIfAborted();signal?.throwIfAborted();if(!Object.hasOwn(CN_AVAILABLE_CODE_SOURCES,game))throw failure('cn-code-unsupported-game');
  let result=cache.get(game);if(!result||now()<result.at||now()-result.at>=300000){let active=inflight.get(game);if(!active){active=load(game).finally(()=>inflight.delete(game));inflight.set(game,active);}result=await awaitActive(active,signal);}
  const parsed=parseCnAvailableCodes(result.html,now());return{game,status:parsed.codes.length?'available':'empty',source:CN_AVAILABLE_CODE_SOURCES[game],checkedAt:now(),...parsed};
 }};
}
