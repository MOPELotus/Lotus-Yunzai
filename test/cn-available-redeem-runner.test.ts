import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCnAvailableRedeemRunner} from '../lib/cn-available-redeem-runner.ts';
import {createManualRedeemLedger,type PreviewRoleAccess} from '../lib/redeem-code-runner.ts';
async function fixture(run:(file:string)=>Promise<void>){const dir=await mkdtemp(join(tmpdir(),'cn-auto-'));try{await run(join(dir,'ledger.json'));}finally{await rm(dir,{recursive:true,force:true});}}
const profile={qq:'42',profileId:1,games:['gs' as const]};
const role={uid:'123456789',region:'cn_gf01'};
function access(submit:PreviewRoleAccess['submit'],notify?:PreviewRoleAccess['notify']):PreviewRoleAccess{return{accountId:'12',selectedUid:role.uid,roles:[role],submit,notify};}
test('one successful submission is durable across concurrent scans and process restart even for repeat-success codes',()=>fixture(async journal=>{
 let sent=0;const options={journal,signal:new AbortController().signal,lookup:async()=>({codes:['yuanshen']}),listProfiles:async()=>[profile],readRoles:async()=>access(async()=>{sent++;await Bun.sleep(5);return{status:'succeeded'};})};
 const runner=createCnAvailableRedeemRunner(options);await Promise.all([runner.run(),runner.run()]);await createCnAvailableRedeemRunner(options).run();expect(sent).toBe(1);
}));
test('unknown or thrown submissions remain suppressed durably and do not send unconfirmed notices',()=>fixture(async journal=>{
 for(const thrown of [false,true]){let sent=0,notices=0;const options={journal:journal+thrown,signal:new AbortController().signal,lookup:async()=>({codes:['CODE']}),listProfiles:async()=>[profile],readRoles:async()=>access(async()=>{sent++;if(thrown)throw Error('socket');return{status:'unknown'};},async()=>{notices++;})};await createCnAvailableRedeemRunner(options).run();await createCnAvailableRedeemRunner(options).run();expect(sent).toBe(1);expect(notices).toBe(0);}
}));
test('shared ledger defers explicit refusals durably, expires retry deadline and preserves old finish identity',()=>fixture(async journal=>{
 const ledger=createManualRedeemLedger(journal);const claim=await ledger.claim('12','gs',role,'CODE');expect(claim).toBeDefined();await claim!.retryAfter(60000);expect(await ledger.claim('12','gs',role,'code')).toBeUndefined();
 const doc=await Bun.file(journal).json();for(const v of Object.values(doc) as any[])if(v?.status==='retry-login')v.retryAt=Date.now()-1;await Bun.write(journal,JSON.stringify(doc));const next=await ledger.claim('12','gs',role,'code');expect(next).toBeDefined();await next!.finish('already-used');expect(await ledger.claim('12','gs',role,'CODE')).toBeUndefined();
}));
test('subscribed CN game only, missing roles skip and role mismatch never submit; permanent scan does not query disabled games',()=>fixture(async journal=>{
 let sent=0;const queried:string[]=[];const runner=createCnAvailableRedeemRunner({journal,signal:new AbortController().signal,lookup:async(game)=>{queried.push(game);return{codes:['CODE']};},listProfiles:async()=>[profile],readRoles:async()=>({...access(async()=>{sent++;return{status:'succeeded'};}),roles:[{...role,region:'os_usa'}]})});await runner.run();expect(queried).toEqual(['gs']);expect(sent).toBe(0);
}));
test('successful batch paces submissions, reports once, then next scan is silent; rejected-only batches stay quiet',()=>fixture(async journal=>{
 let clock=10000;const sent:number[]=[],waits:number[]=[],notices:string[]=[];const runner=createCnAvailableRedeemRunner({journal,signal:new AbortController().signal,now:()=>clock,wait:async ms=>{waits.push(ms);clock+=ms;},lookup:async()=>({codes:['ONE','TWO']}),listProfiles:async()=>[profile],readRoles:async()=>access(async()=>{sent.push(clock);return{status:'succeeded'};},async text=>{notices.push(text);})});await runner.run();await runner.run();expect(sent).toEqual([10000,16000]);expect(waits).toEqual([6000]);expect(notices).toHaveLength(1);
 let n=0;const denied=createCnAvailableRedeemRunner({journal:journal+'blocked',signal:new AbortController().signal,lookup:async()=>({codes:['ONE']}),listProfiles:async()=>[profile],readRoles:async()=>access(async()=>({status:'blocked'}),async()=>{n++;})});await denied.run();await createCnAvailableRedeemRunner({journal:journal+'blocked',signal:new AbortController().signal,lookup:async()=>({codes:['ONE']}),listProfiles:async()=>[profile],readRoles:async()=>access(async()=>{throw Error('must not retry');})}).run();expect(n).toBe(0);
}));
test('an empty current CN catalogue makes no authenticated role requests',()=>fixture(async journal=>{
 let reads=0;await createCnAvailableRedeemRunner({journal,signal:new AbortController().signal,lookup:async()=>({codes:[]}),listProfiles:async()=>[profile],readRoles:async()=>{reads++;return undefined;}}).run();expect(reads).toBe(0);
}));
