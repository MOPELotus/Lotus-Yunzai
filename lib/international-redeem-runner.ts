import type { createProfileStore, Game } from '@lotus-yunzai/account';
import type { HoyoTransport } from '../packages/hoyo-client/credentials.ts';
import { openHoYoLabRedemption } from '../packages/hoyo-client/redeem-submit.ts';
import { readHoYoLabRedeemCodes } from '../packages/hoyo-client/hoyolab-redeem-codes.ts';
import { createManualRedeemLedger, redeemResultText, type PreviewProfile } from './redeem-code-runner.ts';
import { createTranslator } from '../packages/i18n/index.ts';
import catalog from '../i18n/zh-CN.json';
import { setTimeout as delay } from 'node:timers/promises';
const $t=createTranslator('core',catalog.messages);
const labels:Record<Game,string>={gs:$t('lib.redeem-code-runner.text_d1597c51ed'),sr:$t('lib.redeem-code-runner.text_4548f2ad35'),zzz:$t('lib.redeem-code-runner.text_b1110352c9')};
type Profiles=Pick<ReturnType<typeof createProfileStore>,'listPreviewRedeemProfiles'|'internationalRedeemContext'|'previewRedeemSettings'>;

export function createInternationalRedeemRunner(profiles:Profiles,transport:HoyoTransport,options:{
 readonly journal:string;readonly signal:AbortSignal;readonly current?:()=>boolean;
 readonly codes?:(game:Game,signal:AbortSignal)=>Promise<readonly string[]>;
 readonly notify:(profile:PreviewProfile,reply:string,signal:AbortSignal,verify:()=>Promise<void>)=>Promise<unknown>;
 readonly warn?:(game:Game)=>void;
 readonly wait?:(ms:number,signal:AbortSignal)=>Promise<void>;
 readonly now?:()=>number;
}){
 const ledger=createManualRedeemLedger(options.journal,{current:options.current,signal:options.signal}),blocked=new Map<string,{revision:string;until:number}>();
 const now=options.now??Date.now,wait=options.wait??((ms:number,signal:AbortSignal)=>delay(ms,undefined,{signal}));
 let running:Promise<void>|undefined;
 async function scan(){
  const signal=options.signal;
  const list=await profiles.listPreviewRedeemProfiles(signal);
  for(const game of ['gs','sr','zzz'] as const){
   signal.throwIfAborted();
   const subscribers=[];
   for(const profile of list.filter(row=>row.games.includes(game))){
    const source=await profiles.internationalRedeemContext(profile.qq,profile.profileId,game).catch(()=>undefined);
    const key=`${profile.qq}:${profile.profileId}:${game}`;
    const backoff=blocked.get(key);
    if(source&&(game==='gs'||source.activityCookie)&&!(backoff?.revision===source.revision&&now()<backoff.until))subscribers.push({profile,source,key});
   }
   if(!subscribers.length)continue;
   let codes:readonly string[];
   try{codes=await(options.codes?options.codes(game,signal):readHoYoLabRedeemCodes(game,transport,signal));}
   catch{if(signal.aborted)return;options.warn?.(game);continue;}
   if(!codes.length)continue;
   for(const {profile,source,key} of subscribers){
    const verify=async()=>{
     signal.throwIfAborted();
     const settings=await profiles.previewRedeemSettings(profile.qq,profile.profileId);
     const current=await profiles.internationalRedeemContext(profile.qq,profile.profileId,game);
     if(!settings.enabled||!settings.games.includes(game)||settings.revision!==source.revision||current?.revision!==source.revision)
      throw Error('international-redeem-profile-changed');
     signal.throwIfAborted();
    };
    try{
     await verify();
     const client=await openHoYoLabRedemption(source,game,transport,{signal,verifyProfile:verify,allowManualCaptcha:false,
      onDiagnostic:diagnostic=>console.warn({event:'international-redeem-diagnostic',game,diagnostic})});
     const selected=client.roles.filter(role=>role.uid===source.selectedUid);
     const choices=selected.length?selected:client.roles.length===1?client.roles:client.roles.filter(role=>role.chosen);
     if(choices.length!==1)continue;
     const role=choices[0]!,lines:string[]=[];let lastSubmittedAt:number|undefined;
     for(const code of codes){
      await verify();
      const claim=await ledger.claim(`hoyolab:${source.realm}:${source.accountId}`,game,role,code);
      if(!claim)continue;
      let result:Awaited<ReturnType<typeof client.submit>>;
      try{
       for(let attempt=0;;attempt++){
        if(lastSubmittedAt!==undefined){const remaining=6000-(now()-lastSubmittedAt);if(remaining>0)await wait(remaining,signal);}
        await verify();
        result=await client.submit(code,role,async()=>{lastSubmittedAt=now();return true;});
        if(result!=='rate-limited'||attempt>=2)break;
       }
      }catch(error){await claim?.release();throw error;}
      if(result==='duplicate')continue;
      if(result==='login-expired'){await claim.release();blocked.set(key,{revision:source.revision,until:Infinity});break;}
      if(result==='rate-limited')await claim.release();else await claim.finish(result);
      if(result!=='unknown')lines.push(`${code}：${redeemResultText[result]}`);
      if(result==='blocked'||result==='unknown'||result==='rate-limited'){blocked.set(key,{revision:source.revision,until:now()+30*60_000});break;}
     }
     if(lines.length){await verify();await options.notify(profile,$t('lib.redeem-code-manual.text_8b852ebfd3',{label:labels[game],id:profile.profileId,value3:lines.join('\n')}),signal,verify);}
    }catch{if(signal.aborted)return;options.warn?.(game);}
   }
  }
 }
 return{run(){if(options.signal.aborted)return Promise.resolve();return running??=scan().finally(()=>{running=undefined;});}};
}
