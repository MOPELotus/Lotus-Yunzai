import { mkdir, open, rm } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Game } from '@lotus-yunzai/account';
import { createManualRedeemLedger, redeemResultText, type PreviewProfile, type PreviewRoleAccess } from './redeem-code-runner.ts';
import { isRedeemCode } from '../packages/hoyo-client/redeem-submit.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { createTranslator } from '../packages/i18n/index.ts';
import catalog from '../i18n/zh-CN.json';
const t = createTranslator('core', catalog.messages);
const names: Record<Game,string> = {gs:t('lib.redeem-code-runner.text_d1597c51ed'),sr:t('lib.redeem-code-runner.text_4548f2ad35'),zzz:t('lib.redeem-code-runner.text_b1110352c9')};
const regions: Record<Game, readonly string[]> = {gs:['cn_gf01','cn_qd01'],sr:['prod_gf_cn','prod_qd_cn'],zzz:['prod_gf_cn','prod_qd_cn']};
export function createCnAvailableRedeemRunner(options: {
 readonly journal:string; readonly signal:AbortSignal; readonly current?:()=>boolean;
 readonly codeJournal?:string; readonly codeHistoryFiles?:readonly string[]; readonly previewHistoryFiles?:readonly string[];
 readonly lookup:(game:Game,signal:AbortSignal)=>Promise<{readonly codes:readonly string[]}>;
 readonly listProfiles:()=>Promise<readonly PreviewProfile[]>;
 readonly readRoles:(profile:PreviewProfile,game:Game,signal:AbortSignal)=>Promise<PreviewRoleAccess|undefined>;
 readonly now?:()=>number; readonly wait?:(ms:number,signal:AbortSignal)=>Promise<void>;
}) {
 const ledger=createManualRedeemLedger(options.codeJournal??options.journal,{current:options.current,signal:options.signal,historyFiles:options.codeHistoryFiles,previewHistoryFiles:options.previewHistoryFiles}), now=options.now??Date.now;
 const wait=options.wait??((ms:number,signal:AbortSignal)=>delay(ms,undefined,{signal}));
 const blocked=new Map<string,number>();let running:Promise<void>|undefined;
 async function initialSweepComplete() {
  try { const state=await Bun.file(options.journal+'.initial-sweep.json').json();return state.version===1&&Number.isFinite(state.completedAt); } catch {return false;}
 }
 async function markInitialSweep() {
  const marker=options.journal+'.initial-sweep.json',temporary=marker+'.'+randomUUID()+'.tmp';
  await mkdir(dirname(marker),{recursive:true});
  try {
   const handle=await open(temporary,'wx',0o600);
   try {await handle.writeFile(JSON.stringify({version:1,completedAt:now()}));await handle.sync();}finally{await handle.close();}
   options.signal.throwIfAborted();if(options.current&&!options.current())throw new DOMException("redeem-scope-revoked","AbortError");renameSync(temporary,marker);
  }finally{await rm(temporary,{force:true});}
 }
 async function scan(){
  const notifyReady=await initialSweepComplete();let sourcesComplete=true;
  const signal=options.signal, profiles=await options.listProfiles();
  for(const game of ['gs','sr','zzz'] as const){
   if(signal.aborted)return;
   const subscribers=profiles.filter(p=>p.games.includes(game));if(!subscribers.length)continue;
   let codes:readonly string[];try{codes=[...new Map((await options.lookup(game,signal)).codes.filter(isRedeemCode).map(c=>[c.toLowerCase(),c])).values()];}catch{if(signal.aborted)return;sourcesComplete=false;continue;}
   if(!codes.length)continue;
   for(const profile of subscribers){
    if(signal.aborted)return;
    const key=JSON.stringify([profile.qq,profile.profileId,game]);if((blocked.get(key)??0)>now())continue;
    try{
     const access=await options.readRoles(profile,game,signal);if(!access)continue;
     const bound=access.roles.filter(r=>regions[game].includes(r.region));
     const choices=access.selectedUid?bound.filter(r=>r.uid===access.selectedUid):bound;
     if(choices.length!==1)continue;
     const role=choices[0]!, lines:string[]=[];let confirmed=false,lastSubmit:number|undefined;
     for(const code of codes){
      signal.throwIfAborted();
      const claim=await ledger.claim(access.accountId,game,role,code);if(!claim)continue;
      let attempted=false;
      try{
       if(lastSubmit!==undefined){const ms=Math.max(0,6000-(now()-lastSubmit));if(ms)await wait(ms,signal);}
       signal.throwIfAborted();attempted=true;lastSubmit=now();
       const result=await access.submit(code,role,signal);
       if(result.retryAfterLogin)await claim.retryAfter(30*60000,'login');
       else if(result.status==='rate-limited')await claim.retryAfter(30*60000,'rate-limit');
       else await claim.finish(result.status);
       confirmed ||= result.status==='succeeded'||result.status==='already-used';
       if(result.status!=='unknown')lines.push(`${code}：${redeemResultText[result.status]}`);
       if(result.retryAfterLogin||['unknown','blocked','rate-limited'].includes(result.status)){
        blocked.set(key,now()+30*60000);break;
       }
      }catch{
       // Once handed to submit(), an exception may follow a committed write. Keep
       // the durable claim rather than risking a replay after timeout/restart.
       if(!attempted)await claim.release();
       blocked.set(key,now()+30*60000);break;
      }
     }
     if(notifyReady&&confirmed&&lines.length&&!signal.aborted)await access.notify?.(t('lib.redeem-code-manual.domestic-result',{label:names[game],id:profile.profileId,value3:lines.join('\n')}),signal);
    }catch{if(signal.aborted)return;}
   }
  }
  if(!notifyReady&&sourcesComplete&&!signal.aborted)await markInitialSweep();
 }
 return{run(){if(options.signal.aborted)return Promise.resolve();return running??=scan().finally(()=>{running=undefined;});}};
}
