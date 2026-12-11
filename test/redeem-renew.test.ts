import {expect,test} from 'bun:test';
import type {ProfileAccountContext} from '@lotus-yunzai/account';
import {createCnRedeemSession} from '../packages/hoyo-client/redeem-renew.ts';
import {submitPreviewCode} from '../packages/hoyo-client/redeem-submit.ts';
const profile=(token:string,revision:string,aid='123'):ProfileAccountContext=>({qq:'42',profileId:1,revision,account:{cookie:`account_id=${aid}; cookie_token=${token}`,ltuid:aid,stuid:aid,stoken:'fixture-stoken',stokenCookie:`stuid=${aid}; stoken=fixture-stoken`,mid:'',ltoken:''},device:{id:'device',fp:'',raw:{},name:'',model:'',androidVersion:''}});
const role={uid:'100000042',region:'cn_gf01'};
test('HTTP 429 stays retryable without credential renewal',async()=>{
 let writes=0,renewals=0;const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;return new Response('Too Many Requests',{status:429});},{verify:async()=>{},renew:async()=>{renewals++;throw Error('must not renew');}});
 expect(await session.submit('CODE',role)).toEqual({status:'rate-limited',serviceRateLimited:true});
 expect(writes).toBe(1);expect(renewals).toBe(0);
});
test('explicit CookieToken login rejection renews once and retries only after verified revision and unchanged identity',async()=>{
 const old=profile('expired','old'),fresh=profile('fresh','new');let current=old,refreshes=0;const cookies:string[]=[],events:number[]=[];
 const session=createCnRedeemSession(old,'gs',async(_url,init)=>{cookies.push(new Headers(init.headers).get('Cookie')!);return Response.json({retcode:cookies.length===1?-1071:0});},{wait:async()=>{},verify:async(p)=>{expect(p.revision).toBe(current.revision);},renew:async(p,target)=>{expect(p).toBe(old);expect(target).toEqual(role);refreshes++;current=fresh;return fresh;},onDiagnostic:d=>{if(d.retcode)events.push(d.retcode);}});
 expect(await session.submit('CODE',role)).toEqual({status:'succeeded'});expect(refreshes).toBe(1);expect(cookies).toEqual(['account_id=123; cookie_token=expired','account_id=123; cookie_token=fresh']);expect(events).toEqual([-1071]);expect(session.current.revision).toBe('new');await session.verify();
});
test('persistent login rejection has at most one credential renewal and two submissions per session',async()=>{
 let refreshes=0,writes=0;const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;return Response.json({retcode:-1071});},{wait:async()=>{},verify:async()=>{},renew:async()=>{refreshes++;return profile('new','new');}});
 expect(await session.submit('CODE',role)).toEqual({status:'blocked',retryAfterLogin:true});expect(writes).toBe(2);expect(refreshes).toBe(1);
 await session.submit('OTHER',role);expect(writes).toBe(3);expect(refreshes).toBe(1);
});
test('uncertain transport or non-login API failures never trigger renewal or repeat a grant request',async()=>{
 for(const response of [()=>{throw Object.assign(new Error('reset'),{code:'ECONNRESET'});},()=>Response.json({retcode:-99999}),()=>Response.json({retcode:1034})]){
 let writes=0,refreshes=0;const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;return response();},{wait:async()=>{},verify:async()=>{},renew:async()=>{refreshes++;return profile('new','new');}});
 await session.submit('CODE',role);expect(writes).toBe(1);expect(refreshes).toBe(0);
 }
});
test('a renewed different account or rejected post-renewal revision cannot dispatch a second request',async()=>{
 for(const changed of ['identity','revision'] as const){let writes=0,current='old';const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;return Response.json({retcode:-1071});},{wait:async()=>{},verify:async(p)=>{if(p.revision!==current)throw Error('stale');},renew:async()=>{if(changed==='identity')current='new';return profile('new','new',changed==='identity'?'999':'123');}});
 await expect(session.submit('CODE',role)).rejects.toThrow();expect(writes).toBe(1);
 }
});
test('cancellation during credential renewal prevents the retry',async()=>{
 let writes=0;const controller=new AbortController(),session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;return Response.json({retcode:-1071});},{wait:async()=>{},verify:async()=>{},renew:async()=>{controller.abort();return profile('new','new');}});
 await expect(session.submit('CODE',role,controller.signal)).rejects.toThrow();expect(writes).toBe(1);
});
test('blocked login API diagnostics preserve the numeric refusal reason without payload secrets',async()=>{
 const diagnostics:unknown[]=[];expect(await submitPreviewCode(profile('old','old'),'gs',role,'CODE',async()=>Response.json({retcode:-1071,message:'private-cookie-payload'}),undefined,undefined,d=>{diagnostics.push(d);})).toEqual({status:'blocked'});
 expect(diagnostics).toEqual([{reason:'api',httpStatus:200,retcode:-1071}]);expect(JSON.stringify(diagnostics)).not.toContain('private-cookie-payload');
});
test('actual request pacing includes the renewal retry and the following code',async()=>{
 let clock=100,writes=0;const times:number[]=[],pauses:number[]=[];
 const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{times.push(clock);writes++;return Response.json({retcode:writes===1?-1071:0});},{now:()=>clock,wait:async(ms)=>{pauses.push(ms);clock+=ms;},verify:async()=>{},renew:async()=>profile('new','new')});
 expect(await session.submit('FIRST',role)).toEqual({status:'succeeded'});expect(await session.submit('SECOND',role)).toEqual({status:'succeeded'});expect(times).toEqual([100,6100,12100]);expect(pauses).toEqual([6000,6000]);
});

test('failed credential renewal remains safely retryable after a new login but an uncertain second write never does',async()=>{
 for(const mode of ['renew-failed','retry-unknown'] as const){let writes=0;const session=createCnRedeemSession(profile('old','old'),'gs',async()=>{writes++;if(writes===2)throw Error('reset');return Response.json({retcode:-1071});},{wait:async()=>{},verify:async()=>{},renew:async()=>{if(mode==='renew-failed')throw Error('stoken-expired');return profile('fresh','new');}});
 const result=await session.submit('CODE',role);expect(result).toEqual(mode==='renew-failed'?{status:'blocked',retryAfterLogin:true}:{status:'unknown'});expect(writes).toBe(mode==='renew-failed'?1:2);
 }
});
