import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualRedeemLedger, createPreviewRedeemRunner, type PreviewRoleAccess } from '../lib/redeem-code-runner.ts';
import { createCnAvailableRedeemRunner } from '../lib/cn-available-redeem-runner.ts';
const profile={qq:'42',profileId:1,games:['zzz' as const],allowNewJournal:true};
const role={uid:'100000042',region:'prod_gf_cn'};
const batch={status:'available',game:'zzz',version:'3.5',actId:'ea-fixture',startAt:Date.now()-60000,expiry:null,codes:[{code:'LIVE-CODE'}]};
async function fixture(run:(paths:{auto:string;cn:string;manual:string;shared:string})=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'lotus-shared-redeem-'));
 try{await run({auto:join(root,'auto.json'),cn:join(root,'cn.json'),manual:join(root,'manual.json'),shared:join(root,'shared.json')});}
 finally{await rm(root,{recursive:true,force:true});}
}
function access(submit:PreviewRoleAccess['submit']):PreviewRoleAccess{return{accountId:'12',selectedUid:role.uid,roles:[role],submit};}
function runners(p:{auto:string;cn:string;manual:string;shared:string},submit:PreviewRoleAccess['submit']){
 const codeHistoryFiles=[p.manual,p.cn];const common={codeJournal:p.shared,codeHistoryFiles,listProfiles:async()=>[profile],readRoles:async()=>access(submit)};
 return {preview:()=>createPreviewRedeemRunner({...common,journal:p.auto,lookup:async()=>batch,wait:async()=>{}}),
 cn:()=>createCnAvailableRedeemRunner({...common,journal:p.cn,signal:new AbortController().signal,lookup:async()=>({codes:['live-code']}),wait:async()=>{}}),
 manual:()=>createManualRedeemLedger(p.shared,{historyFiles:codeHistoryFiles})};
}
for(const first of ['preview','cn','manual'] as const)test(`${first} success suppresses both other entries and remains durable after restart`,()=>fixture(async p=>{
 let calls=0;const r=runners(p,async()=>{calls++;return{status:'succeeded'};});
 if(first==='preview')await r.preview().scan();else if(first==='cn')await r.cn().run();else{const c=await r.manual().claim('12','zzz',role,'LIVE-CODE');expect(c).toBeDefined();calls++;await c!.finish('succeeded');}
 expect(calls).toBe(1);await r.preview().scan();await r.cn().run();expect(await r.manual().claim('12','zzz',role,'Live-Code')).toBeUndefined();
 expect(calls).toBe(1);
}));
test('simultaneous preview and CN scans share the atomic code claim',()=>fixture(async p=>{
 let calls=0;const r=runners(p,async()=>{calls++;await Bun.sleep(15);return{status:'succeeded'};});await Promise.all([r.preview().scan(),r.cn().run()]);expect(calls).toBe(1);
}));
test('old manual and CN journals merge without resetting successes or ambiguous submissions',()=>fixture(async p=>{
 for(const[file,code,outcome]of [[p.manual,'OLD-MANUAL','succeeded'],[p.cn,'OLD-CN','already-used'],[p.cn,'UNKNOWN','unknown']] as const){const claim=await createManualRedeemLedger(file).claim('12','zzz',role,code);await claim!.finish(outcome);}
 const oldManual=await Bun.file(p.manual).text(),oldCn=await Bun.file(p.cn).text();const ledger=runners(p,async()=>{throw Error('no write allowed');}).manual();
 for(const code of ['OLD-MANUAL','old-cn','UNKNOWN'])expect(await ledger.claim('12','zzz',role,code)).toBeUndefined();
 const merged=await Bun.file(p.shared).json();for(const old of [JSON.parse(oldManual),JSON.parse(oldCn)])for(const[k,v]of Object.entries(old))if(!k.startsWith('__'))expect(merged[k]).toEqual(v);
 expect(await Bun.file(p.manual).text()).toBe(oldManual);expect(await Bun.file(p.cn).text()).toBe(oldCn);
 expect(await ledger.claim('13','zzz',role,'OLD-CN')).toBeDefined();expect(await ledger.claim('12','zzz',{...role,uid:'100000043'},'OLD-CN')).toBeDefined();
}));
test('finished legacy preview imports code results locally without another authenticated role request',()=>fixture(async p=>{
 let calls=0;const submit=async()=>{calls++;return{status:'succeeded' as const};};
 await createPreviewRedeemRunner({journal:p.auto,lookup:async()=>batch,listProfiles:async()=>[profile],readRoles:async()=>access(submit)}).scan();expect(calls).toBe(1);
 const r=runners(p,submit);let roleReads=0;const migrate=()=>createPreviewRedeemRunner({journal:p.auto,codeJournal:p.shared,codeHistoryFiles:[p.manual,p.cn],lookup:async()=>batch,listProfiles:async()=>[profile],readBinding:async()=>({accountId:'12',selectedUid:role.uid,recordedRole:role}),readRoles:async()=>{roleReads++;throw Error('must not query credentials for finished batch');}});
 await migrate().scan();await migrate().scan();await r.cn().run();expect(await r.manual().claim('12','zzz',role,'live-code')).toBeUndefined();expect(calls).toBe(1);expect(roleReads).toBe(0);
}));
test('explicit login retry stays deferred across entries, and only becomes claimable after its durable deadline',()=>fixture(async p=>{
 let calls=0;const r=runners(p,async()=>{calls++;return{status:'blocked',retryAfterLogin:true};});await r.preview().scan();await r.cn().run();expect(calls).toBe(1);
 const doc=await Bun.file(p.shared).json();for(const v of Object.values(doc) as Record<string,unknown>[])if(v?.status==='retry-login')v.retryAt=Date.now()-1;await Bun.write(p.shared,JSON.stringify(doc));
 const c=await r.manual().claim('12','zzz',role,'live-code');expect(c).toBeDefined();await c!.finish('succeeded');await r.cn().run();expect(calls).toBe(1);
}));
test('old CN retry deadlines remain retryable when moved to the shared journal',()=>fixture(async p=>{
 const c=await createManualRedeemLedger(p.cn).claim('12','zzz',role,'RETRY');await c!.retryAfter(60_000);
 const ledger=createManualRedeemLedger(p.shared,{historyFiles:[p.cn]});expect(await ledger.claim('12','zzz',role,'retry')).toBeUndefined();
 for(const file of [p.cn,p.shared]){const doc=await Bun.file(file).json();for(const v of Object.values(doc) as Record<string,unknown>[])if(v?.status==='retry-login')v.retryAt=Date.now()-1;await Bun.write(file,JSON.stringify(doc));}
 const next=await ledger.claim('12','zzz',role,'retry');expect(next).toBeDefined();await next!.finish('already-used');expect(await ledger.claim('12','zzz',role,'RETRY')).toBeUndefined();
}));
test('ambiguous transport results stay suppressed across all entries and restarts',()=>fixture(async p=>{
 let calls=0;const r=runners(p,async()=>{calls++;throw Error('response lost');});await r.preview().scan();await r.cn().run();expect(await r.manual().claim('12','zzz',role,'live-code')).toBeUndefined();expect(calls).toBe(1);
}));
test('pending legacy preview migrates its refusal deadline before the catalogue can retry it',()=>fixture(async p=>{
 let calls=0;await createPreviewRedeemRunner({journal:p.auto,lookup:async()=>batch,listProfiles:async()=>[profile],readRoles:async()=>access(async()=>{calls++;return{status:'blocked',retryAfterLogin:true};})}).scan();expect(calls).toBe(1);
 await createPreviewRedeemRunner({journal:p.auto,codeJournal:p.shared,lookup:async()=>batch,listProfiles:async()=>[profile],readBinding:async()=>({accountId:'12',selectedUid:role.uid,recordedRole:role}),readRoles:async()=>{throw Error('no authenticated read');}}).scan();
 await runners(p,async()=>{calls++;return{status:'succeeded'};}).cn().run();expect(calls).toBe(1);
 expect(await createManualRedeemLedger(p.shared).claim('12','zzz',role,'LIVE-CODE')).toBeUndefined();
}));
for(const game of ['gs','sr','zzz'] as const)test(`${game} preview and catalogue share normalized code claims`,()=>fixture(async p=>{
 const codes=game==='zzz'?['ZZZCODE']:['ONECODE','TWOCODE','THREECODE'];const target={...role,region:game==='gs'?'cn_gf01':'prod_gf_cn'};let calls=0;
 const common={codeJournal:p.shared,codeHistoryFiles:[p.manual,p.cn],listProfiles:async()=>[{...profile,games:[game]}],readRoles:async()=>({...access(async()=>{calls++;return{status:'succeeded'};}),selectedUid:target.uid,roles:[target]})};
 await createPreviewRedeemRunner({...common,journal:p.auto,lookup:async()=>({...batch,game,codes:codes.map(code=>({code}))}),wait:async()=>{}}).scan();expect(calls).toBe(codes.length);
 await createCnAvailableRedeemRunner({...common,journal:p.cn,signal:new AbortController().signal,lookup:async()=>({codes:codes.map(code=>code.toLowerCase())}),wait:async()=>{}}).run();expect(calls).toBe(codes.length);
 for(const code of codes)expect(await createManualRedeemLedger(p.shared).claim('12',game,target,code.toLowerCase())).toBeUndefined();
}));
test('previously confirmed codes do not produce another automatic result notification',()=>fixture(async p=>{
 const claim=await createManualRedeemLedger(p.shared).claim('12','zzz',role,'LIVE-CODE');await claim!.finish('succeeded');await Bun.write(p.cn+'.initial-sweep.json',JSON.stringify({version:1,completedAt:Date.now()}));
 let calls=0,notices=0;const common={codeJournal:p.shared,listProfiles:async()=>[profile],readRoles:async()=>({...access(async()=>{calls++;return{status:'already-used' as const};}),notify:async()=>{notices++;}})};
 await createPreviewRedeemRunner({...common,journal:p.auto,lookup:async()=>batch}).scan();await createCnAvailableRedeemRunner({...common,journal:p.cn,signal:new AbortController().signal,lookup:async()=>({codes:['live-code']})}).run();expect(calls).toBe(0);expect(notices).toBe(0);
}));
test('merging retry records retains the later existing deadline',()=>fixture(async p=>{
 const primary=await createManualRedeemLedger(p.shared).claim('12','zzz',role,'DEFER');await primary!.retryAfter(10000);
 const legacy=await createManualRedeemLedger(p.cn).claim('12','zzz',role,'DEFER');await legacy!.retryAfter(90000);
 const old=await createManualRedeemLedger(p.cn).entry('12','zzz',role,'DEFER');const merged=createManualRedeemLedger(p.shared,{historyFiles:[p.cn]});
 expect(await merged.claim('12','zzz',role,'defer')).toBeUndefined();expect((await merged.entry('12','zzz',role,'DEFER'))?.retryAt).toBe(old?.retryAt);
}));
test('a duplicate held by another entry inherits its deadline without extending it again',()=>fixture(async p=>{
 const ledger=createManualRedeemLedger(p.shared);const c=await ledger.claim('12','zzz',role,'LIVE-CODE');await c!.retryAfter(90000);const deadline=(await ledger.entry('12','zzz',role,'LIVE-CODE'))!.retryAt;
 let calls=0;await runners(p,async()=>{calls++;return{status:'succeeded'};}).preview().scan();
 const doc=await Bun.file(p.auto).json();const retry=(Object.values(doc) as Record<string,unknown>[]).find(v=>v?.status==='retry-login');expect(retry?.retryAt).toBe(deadline);expect(calls).toBe(0);
}));
for(const release of [false,true])test(`a code held by another entry does not lose later preview codes when ${release?'released':'confirmed'}`,()=>fixture(async p=>{
 const target={uid:'123456789',region:'cn_gf01'},codes=['CODE-A','CODE-B','CODE-C'];let clock=Date.now();const submitted:string[]=[];
 const ledger=createManualRedeemLedger(p.shared),held=await ledger.claim('12','gs',target,codes[0]!);expect(held).toBeDefined();
 const options={journal:p.auto,codeJournal:p.shared,now:()=>clock,wait:async(ms:number)=>{clock+=ms;},lookup:async()=>({...batch,game:'gs',codes:codes.map(code=>({code}))}),listProfiles:async()=>[{...profile,games:['gs' as const]}],readRoles:async()=>({...access(async(code)=>{submitted.push(code);return{status:'succeeded'};}),roles:[target],selectedUid:target.uid})};
 await createPreviewRedeemRunner(options).scan();expect(submitted).toEqual(['CODE-B','CODE-C']);
 const doc=await Bun.file(p.auto).json();expect((Object.values(doc) as any[]).some(v=>v?.status==='retry-code')).toBe(true);
 if(release)await held!.release();else await held!.finish('succeeded');clock+=5*60000;
 await createPreviewRedeemRunner(options).scan();expect(submitted).toEqual(release?['CODE-B','CODE-C','CODE-A']:['CODE-B','CODE-C']);
 await createPreviewRedeemRunner(options).scan();expect(submitted).toHaveLength(release?3:2);
}));
for(const status of ['invalid','expired','rate-limited'] as const)test(`catalogue ${status} keeps its own shared-ledger outcome and preserves later preview codes`,()=>fixture(async p=>{
 const target={uid:'123456789',region:'cn_gf01'};let clock=Date.now();const submitted:string[]=[];
 const common={codeJournal:p.shared,listProfiles:async()=>[{...profile,games:['gs' as const]}]};
 await createCnAvailableRedeemRunner({...common,journal:p.cn,signal:new AbortController().signal,lookup:async()=>({codes:['CODE-A']}),readRoles:async()=>({...access(async()=>({status})),roles:[target],selectedUid:target.uid})}).run();
 const existing=await createManualRedeemLedger(p.shared).entry('12','gs',target,'code-a');expect(existing?.status).toBe(status==='rate-limited'?'retry-rate-limit':'finished');
 const options={...common,journal:p.auto,now:()=>clock,wait:async(ms:number)=>{clock+=ms;},lookup:async()=>({...batch,game:'gs',codes:['CODE-A','CODE-B','CODE-C'].map(code=>({code}))}),readRoles:async()=>({...access(async(code)=>{submitted.push(code);return{status:'succeeded'};}),roles:[target],selectedUid:target.uid})};
 await createPreviewRedeemRunner(options).scan();expect(submitted).toEqual(status==='rate-limited'?[]:['CODE-B','CODE-C']);
 if(status==='rate-limited'){
  const doc=await Bun.file(p.shared).json();for(const v of Object.values(doc) as any[])if(v?.status==='retry-rate-limit')v.retryAt=clock-1;await Bun.write(p.shared,JSON.stringify(doc));clock+=31*60000;
  await createPreviewRedeemRunner(options).scan();expect(submitted).toEqual(['CODE-A','CODE-B','CODE-C']);
 }
}));
test('scoped preview history suppresses a catalogue duplicate offline without matching a current preview batch',()=>fixture(async p=>{
 let calls=0;const submit=async()=>{calls++;return{status:'succeeded' as const};};
 await createPreviewRedeemRunner({journal:p.auto,lookup:async()=>batch,listProfiles:async()=>[profile],readRoles:async()=>access(submit)}).scan();
 const before=await Bun.file(p.auto).text();
 await createPreviewRedeemRunner({journal:p.auto,codeJournal:p.shared,lookup:async()=>({status:'unavailable'}),listProfiles:async()=>[profile],readRoles:async()=>access(submit)}).scan();
 await runners(p,submit).cn().run();expect(calls).toBe(1);expect(await Bun.file(p.auto).text()).toBe(before);
 const ledger=createManualRedeemLedger(p.shared);expect((await ledger.entry('12','zzz',role,'live-code'))?.outcome).toBe('succeeded');
 expect(await ledger.claim('13','zzz',role,'live-code')).toBeDefined();expect(await ledger.claim('12','zzz',{...role,uid:'100000043'},'live-code')).toBeDefined();
}));
test('unscoped preview history defers only matching codes until the ordinary batch verifies their identity',()=>fixture(async p=>{
 let calls=0;const submit=async()=>{calls++;return{status:'succeeded' as const};};
 await createPreviewRedeemRunner({journal:p.auto,lookup:async()=>batch,listProfiles:async()=>[profile],readRoles:async()=>access(submit)}).scan();
 const doc=await Bun.file(p.auto).json();for(const v of Object.values(doc) as any[])if(v&&typeof v==='object'){delete v.codeScope;delete v.version;}await Bun.write(p.auto,JSON.stringify(doc));const before=await Bun.file(p.auto).text();
 const ledger=createManualRedeemLedger(p.shared);expect(await ledger.claim('12','zzz',role,'live-code')).toBeUndefined();expect(await ledger.entry('12','zzz',role,'live-code')).toMatchObject({status:'retry-code',historyUnresolved:true});expect(await Bun.file(p.shared).exists()).toBe(false);
 const other=await ledger.claim('12','zzz',role,'OTHER-CODE');expect(other).toBeDefined();await other!.finish('succeeded');
 await createPreviewRedeemRunner({journal:p.auto,codeJournal:p.shared,lookup:async()=>({status:'unavailable'}),listProfiles:async()=>[profile],readRoles:async()=>access(submit)}).scan();await runners(p,submit).cn().run();expect(calls).toBe(1);
 await createPreviewRedeemRunner({journal:p.auto,codeJournal:p.shared,lookup:async()=>batch,listProfiles:async()=>[profile],readBinding:async()=>({accountId:'12',selectedUid:role.uid,recordedRole:role}),readRoles:async()=>{throw Error('no role network read');}}).scan();
 expect(await ledger.entry('12','zzz',role,'live-code')).toMatchObject({status:'finished',outcome:'succeeded'});expect(await Bun.file(p.auto).text()).toBe(before);expect(calls).toBe(1);
}));
