import {setTimeout as delay} from 'node:timers/promises';
/** Automatic CN sources share a game cooldown after an explicit service HTTP 429. */
export function createRedeemServiceCooldown(now:()=>number=Date.now){
 const deadlines=new Map<string,number>();
 return{
  isCooling(game:string){return (deadlines.get(game)??0)>now();},
  observe(game:string,result:{serviceRateLimited?:boolean}){if(result.serviceRateLimited)deadlines.set(game,now()+30*60_000);},
 };
}
// One shared instance at the host boundary covers all CN redemption sessions,
// including a session's post-renewal retry and overlapping scheduled runners.
export function createRedeemAccountPacing(options:{now?:()=>number;wait?:(ms:number,signal?:AbortSignal)=>Promise<void>}={}){
 const now=options.now??Date.now,wait=options.wait??((ms:number,signal?:AbortSignal)=>delay(ms,undefined,{signal}));
 const accounts=new Map<string,{tail:Promise<unknown>;at?:number}>();
 return{run<T>(identity:string,signal:AbortSignal|null|undefined,submit:()=>Promise<T>):Promise<T>{
  let state=accounts.get(identity);if(!state){state={tail:Promise.resolve()};accounts.set(identity,state);}
  const current=state;
  const task=current.tail.catch(()=>undefined).then(async()=>{
   signal?.throwIfAborted();
   if(current.at!==undefined){const remaining=6000-(now()-current.at);if(remaining>0)await wait(remaining,signal??undefined);}
   signal?.throwIfAborted();current.at=now();return submit();
  });
  current.tail=task.then(()=>undefined,()=>undefined);return task;
 }};
}
