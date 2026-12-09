import { ZzzTuningRateLimitError } from '../packages/hoyo-client/zzz-tuning.ts';
import { test, expect } from 'bun:test';
import { HoyoRequestError } from '../packages/hoyo-client/errors.ts';
import { classifyGachaFailure, withGachaDiagnostics, diagnoseGachaFailure, observeGachaTransport, gachaDiagnosticStage, readGachaJson, type GachaDiagnostic } from '../packages/hoyo-client/gacha-diagnostics.ts';

test('terminal authentication, transport, service, risk and storage failures remain distinct',()=>{
 const cases:[unknown,string][]=[
  [new HoyoRequestError('refresh','private',undefined,undefined,{cause:new HoyoRequestError('api','private',200,-100)}),'login-required'],
  [new HoyoRequestError('refresh','private',undefined,undefined,{cause:new HoyoRequestError('transport','private')}),'network'],
  [new HoyoRequestError('http','private',503,-100),'service'],
  [new HoyoRequestError('api','private',200,1034),'risk'],
  [new HoyoRequestError('http','private',429),'rate-limited'],
  [new ZzzTuningRateLimitError(200,-1),'rate-limited'],
  [new HoyoRequestError('transport','private',undefined,undefined,{cause:Object.assign(Error(),{code:'ECONNRESET'})}),'network'],
  [new HoyoRequestError('transport','private',undefined,undefined,{cause:Object.assign(Error(),{code:'ETIMEDOUT'})}),'timeout'],
  [Object.assign(Error(),{code:'ENOSPC'}),'storage'],
  [Object.assign(Error(),{code:'protocol'}),'data-invalid'],
  [Object.assign(Error(),{code:'unsupported-build'}),'unsupported'],
  [Object.assign(Error(),{code:'auth'}),'auth-failed'],
  [Object.assign(Error(),{code:'proxy'}),'proxy'],
 ];
 for(const [error,reason]of cases)expect(classifyGachaFailure(error)).toBe(reason as any);
 expect(classifyGachaFailure(Error(),'archive-write')).toBe('storage');
 expect(classifyGachaFailure(Error(),'render')).toBe('render');
});

test('concurrent game requests retain independent scopes and omit all raw identifiers, query parameters and errors',async()=>{
 const rows:GachaDiagnostic[]=[];const blocked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const reader=observeGachaTransport(async(url)=>{if(url.searchParams.get('uid')==='111111111'){blocked.resolve();await release.promise;}throw Object.assign(Error('secret-cookie-and-raw-body'),{code:'ECONNRESET'});});
 const one=withGachaDiagnostics({game:'gs',qq:'123456789',profileId:1,onDiagnostic:r=>rows.push(r)},async()=>{await reader(new URL('https://public-operation-hk4e.mihoyo.com/gacha_info/api/getGachaLog?uid=111111111&authkey=secret-key'),{});});
 await blocked.promise;
 await expect(withGachaDiagnostics({game:'zzz',qq:'987654321',profileId:2,onDiagnostic:r=>rows.push(r)},async()=>{gachaDiagnosticStage('archive-write');throw Object.assign(Error('private-local-path'),{code:'ENOSPC'});})).rejects.toBeDefined();
 release.resolve();await expect(one).rejects.toBeDefined();
 expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({game:'zzz',profileId:2,stage:'archive-write',route:null,reason:'storage'});
 expect(rows[1]).toMatchObject({game:'gs',stage:'connection',route:'/gacha_info/api/getGachaLog',reason:'network',networkCode:'ECONNRESET'});
 expect(rows[0]!.attempt).not.toBe(rows[1]!.attempt);expect(rows[0]!.subject).not.toBe(rows[1]!.subject);
 for(const secret of ['111111111','123456789','987654321','secret-key','secret-cookie','private-local-path'])expect(JSON.stringify(rows)).not.toContain(secret);
});

test('body disconnection is a network failure, malformed JSON is a data failure; diagnostics cannot replace errors',async()=>{
 for(const brokenBody of [true,false]){
  const rows:GachaDiagnostic[]=[];const transport=observeGachaTransport(async()=>brokenBody?new Response(new ReadableStream({start(c){c.error(Object.assign(Error('private'),{code:'ECONNRESET'}));}})):new Response('malformed'));
  await expect(withGachaDiagnostics({game:'sr',qq:'42',profileId:1,onDiagnostic:r=>rows.push(r)},async()=>{const r=await transport(new URL('https://act-api-takumi.mihoyo.com/event/rpg_gacha_record/brief'),{});await readGachaJson(r,'network','invalid');})).rejects.toMatchObject({code:brokenBody?'transport':'response'});
  expect(rows[0]).toMatchObject({game:'sr',stage:brokenBody?'body':'json',status:200,reason:brokenBody?'network':'data-invalid'});
 }
 const error=new HoyoRequestError('api','private',200,-100);let count=0;
 await expect(withGachaDiagnostics({game:'planet',qq:'42',profileId:1,onDiagnostic:()=>{count++;throw Error('observer');}},async()=>{diagnoseGachaFailure(error);throw error;})).rejects.toBe(error);expect(count).toBe(1);
 const abort=new AbortController();abort.abort();let canceled=0;
 await expect(withGachaDiagnostics({game:'gs',qq:'42',profileId:1,signal:abort.signal,onDiagnostic:()=>canceled++},async()=>{throw error;})).rejects.toBe(error);expect(canceled).toBe(0);
});

test('a protocol wrapper that replaces transport errors retains the safe original timeout code in its scope',async()=>{
 const rows:GachaDiagnostic[]=[];
 const request=observeGachaTransport(async()=>{throw Object.assign(Error('secret transport text'),{code:'ETIMEDOUT'});});
 await expect(withGachaDiagnostics({game:'gs',qq:'42',profileId:1,onDiagnostic:r=>rows.push(r)},async()=>{
  try{await request(new URL('https://api-takumi.mihoyo.com/binding/api/genAuthKey'),{});}catch{throw new HoyoRequestError('transport','replacement');}
 })).rejects.toMatchObject({code:'transport'});
 expect(rows[0]).toMatchObject({stage:'connection',networkCode:'ETIMEDOUT',reason:'timeout'});
 expect(JSON.stringify(rows)).not.toContain('secret transport text');
});
