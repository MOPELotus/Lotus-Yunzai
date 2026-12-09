import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { ProfileError } from '@lotus-yunzai/account';
import { HoyoRequestError } from './errors.ts';
import type { HoyoTransport } from './credentials.ts';
import { createTranslator } from '../i18n/index.ts';
import copy from './i18n/zh-CN.json';
const t = createTranslator('hoyo-client', copy.messages);
export type GachaGame = 'gs' | 'sr' | 'zzz' | 'planet';
export type GachaStage = 'profile' | 'archive-read' | 'update' | 'connection' | 'body' | 'json' | 'api' | 'model' | 'catalog' | 'game-connect' | 'game-login' | 'history-read' | 'archive-write' | 'render';
export type GachaFailure = 'login-required' | 'role-missing' | 'auth-failed' | 'network' | 'timeout' | 'service' | 'rate-limited' | 'risk' | 'profile-changed' | 'data-invalid' | 'storage' | 'proxy' | 'busy' | 'unsupported' | 'render' | 'api-rejected' | 'unknown';
export interface GachaDiagnostic {
  readonly game: GachaGame; readonly attempt: string; readonly subject: string; readonly profileId: number;
  readonly stage: GachaStage; readonly route: string | null; readonly status: number | null; readonly retcode: number | null;
  readonly reason: GachaFailure; readonly code: string; readonly causeCode?: string; readonly networkCode?: string; readonly elapsedMs: number;
}
interface Scope {
  game: GachaGame; attempt: string; subject: string; profileId: number; stage: GachaStage;
  route: string | null; status: number | null; retcode: number | null; networkCode?:string; started: number; signal?: AbortSignal;
  onDiagnostic?: (row: GachaDiagnostic) => void; reported?: boolean;
}
const active = new AsyncLocalStorage<Scope>();
const expired = new Set([-100,10001,10101,10102,10103]);
const risk = new Set([1034,10035,10041]);
const codes = new Set(['invalid-input','transport','http','response','api','refresh','profile-changed','missing','login-required','role-missing','changed','busy','auth','risk','protocol','unsupported-build','identity','network','timeout','proxy','invalid-profile','catalog','record','slot','failed']);
const networkCodes = new Set(['ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','EPIPE','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET','ConnectionClosed','ConnectionRefused','TimeoutError']);
const storageCodes = new Set(['EACCES','EPERM','ENOSPC','EROFS','EIO','SQLITE_FULL','SQLITE_READONLY','SQLITE_CANTOPEN','SQLITE_CORRUPT','SQLITE_NOTADB','SQLITE_IOERR','SQLITE_BUSY','SQLITE_LOCKED']);
const routes = new Set(['/binding/api/genAuthKey','/binding/api/getUserGameRolesByCookie','/account/ma-cn-session/app/exchange','/account/auth/api/getLTokenBySToken','/auth/api/getCookieAccountInfoBySToken',
 '/gacha_info/api/getGachaLog','/common/gacha_record/api/getGachaLog','/common/gacha_record/api/getLdGachaLog',
 '/event/nap_gacha_record/api/zzz/index','/event/nap_gacha_record/api/zzz/cur_pool_stat','/event/nap_gacha_record/api/zzz/hist_pool_stat',
 '/account/ma-cn-passport/app/createQRLogin','/account/ma-cn-passport/app/scanQRLogin','/account/ma-cn-passport/app/confirmQRLogin','/account/ma-cn-passport/app/queryQRLoginStatus',
 '/hyg_cn/combo/granter/login/v2/login','/query_cur_region','/common/badge/v1/login/account','/event/rpg_gacha_record/brief','/event/rpg_gacha_record/pool_stat','/event/rpg_gacha_record/gacha_log']);
function chain(error: unknown): Record<string,unknown>[] {
 const rows: Record<string,unknown>[]=[];
 for(let value=error; value && typeof value==='object' && rows.length<4 && !rows.includes(value as Record<string,unknown>);value=(value as Error).cause) rows.push(value as Record<string,unknown>);
 return rows;
}
function integer(value: unknown): number | null { return typeof value==='number' && Number.isSafeInteger(value) ? value : null; }
function details(error: unknown) {
 const rows=chain(error), statuses=rows.map(row=>integer(row.status)).filter((x):x is number=>x!==null && x>=100 && x<=599), retcodes=rows.map(row=>integer(row.retcode)).filter((x):x is number=>x!==null);
 return {rows,status:statuses[0]??null,retcode:retcodes[0]??null,networkCode:rows.flatMap(row=>[row.code,row.name]).find(code=>typeof code==='string' && networkCodes.has(code)) as string|undefined};
}
export function classifyGachaFailure(error: unknown, stage: GachaStage = 'update', observed?:{status:number|null;retcode:number|null;networkCode?:string}): GachaFailure {
 const info=details(error), {rows}=info, networkCode=info.networkCode??observed?.networkCode, status=info.status??observed?.status??null, retcode=info.retcode??observed?.retcode??null, code=rows.find(row=>typeof row.code==='string'&&row.code!=='refresh')?.code??rows[0]?.code;
 if (stage==='render') return 'render';
 if (status!==null && status>=500) return 'service';
 if (status===429 || rows.some(row=>row.reason==='rate-limited')) return 'rate-limited';
 if ((retcode!==null && risk.has(retcode)) || code==='risk' || rows.some(row=>row.name==='CaptchaBusinessRejectedError' || row.reason==='captcha' || row.reason==='risk')) return 'risk';
 if (rows.some(row=>row.reason==='expired') || (retcode!==null && expired.has(retcode)) || error instanceof ProfileError && ['missing','login-required'].includes(error.code) || code==='invalid-profile') return 'login-required';
 if (error instanceof ProfileError && error.code==='role-missing') return 'role-missing';
 if (['profile-changed','changed','identity'].includes(String(code))) return 'profile-changed';
 if (code==='busy' || rows.some(row=>row.name==='StarRailGachaUpdateBusy' || row.name==='GenshinGachaBusyError')) return 'busy';
 if (code==='proxy') return 'proxy';
 if (status===401 || status===403) return 'auth-failed';
 if (code==='unsupported-build') return 'unsupported';
 if (code==='timeout' || rows.some(row=>row.name==='TimeoutError') || networkCode==='ETIMEDOUT' || networkCode?.endsWith('_TIMEOUT')) return 'timeout';
 if (code==='network' || code==='transport' || networkCode) return 'network';
 if (rows.some(row=>typeof row.code==='string' && storageCodes.has(row.code)) || stage==='archive-read' || stage==='archive-write') return 'storage';
 if (['protocol','response','catalog','record','slot'].includes(String(code)) || rows.some(row=>row.name==='SyntaxError')) return 'data-invalid';
 if (code==='auth' || status===401 || status===403 || code==='refresh') return 'auth-failed';
 if (code==='api') return 'api-rejected';
 return 'unknown';
}
export function withGachaDiagnostics<T>(context: {game:GachaGame;qq:string;profileId:number;signal?:AbortSignal;onDiagnostic?:(row:GachaDiagnostic)=>void}, operation:()=>Promise<T>):Promise<T> {
 if(active.getStore())return operation();
 const scope:Scope={game:context.game,profileId:context.profileId,subject:createHash('sha256').update(`${context.game}:${context.qq}:${context.profileId}`).digest('hex').slice(0,16),attempt:randomUUID(),stage:'profile',route:null,status:null,retcode:null,started:performance.now(),signal:context.signal,onDiagnostic:context.onDiagnostic};
 return active.run(scope,async()=>{try{return await operation();}catch(error){diagnoseGachaFailure(error);throw error;}});
}
export function gachaDiagnosticStage(stage:GachaStage) { const scope=active.getStore();if(scope){scope.stage=stage;scope.route=null;scope.status=null;scope.retcode=null;scope.networkCode=undefined;} }
export function diagnoseGachaFailure(error:unknown):GachaFailure {
 const scope=active.getStore(), info=details(error), reason=classifyGachaFailure(error,scope?.stage,scope);
 if(scope && !scope.signal?.aborted && !scope.reported){
  scope.reported=true;
  const code=info.rows[0]?.code,causeCode=info.rows[1]?.code;
  const row:GachaDiagnostic={game:scope.game,attempt:scope.attempt,subject:scope.subject,profileId:scope.profileId,stage:scope.stage,route:scope.route,status:info.status??scope.status,retcode:info.retcode??scope.retcode,reason,code:typeof code==='string'&&codes.has(code)?code:'unknown',...(typeof causeCode==='string'&&codes.has(causeCode)&&{causeCode}),...((info.networkCode??scope.networkCode)&&{networkCode:info.networkCode??scope.networkCode}),elapsedMs:Math.max(0,Math.round(performance.now()-scope.started))};
  try{if(scope.onDiagnostic)scope.onDiagnostic(row);else console.warn(t('gacha-update.diagnostic'),row);}catch{/* Keep the original failure. */}
 }
 return reason;
}
export function observeGachaTransport(transport:HoyoTransport):HoyoTransport {
 return async(url,init)=>{
  const scope=active.getStore();if(!scope)return transport(url,init);
  scope.stage='connection';scope.route=routes.has(url.pathname)||/^\/event\/sr_gacha_record\/api\/[a-z_/]+$/u.test(url.pathname)?url.pathname:null;scope.status=null;scope.retcode=null;scope.networkCode=undefined;
  try{const response=await transport(url,init);scope.status=response.status;scope.stage='body';return response;}catch(error){scope.networkCode=details(error).networkCode;throw error;}
 };
}
export async function readGachaJson(response:Response, transportMessage:string, invalidMessage:string):Promise<unknown>{
 const scope=active.getStore();if(scope)scope.stage='body';let raw:string;
 try{raw=await response.text();}catch(cause){throw new HoyoRequestError('transport',transportMessage,undefined,undefined,{cause});}
 if(scope)scope.stage='json';let value:unknown;try{value=JSON.parse(raw);}catch{throw new HoyoRequestError('response',invalidMessage);}
 if(value && typeof value==='object')gachaDiagnosticResult((value as {retcode?:unknown}).retcode);return value;
}

export function gachaDiagnosticResult(code:unknown){const scope=active.getStore();if(scope){scope.retcode=typeof code==='number'&&Number.isSafeInteger(code)?code:typeof code==='string'&&/^-?\d{1,10}$/u.test(code)?Number(code):null;if(['connection','body','json'].includes(scope.stage))scope.stage='api';}}
