import { expect, test } from 'bun:test';
import { normalizePlanetRecord, readPlanetRecord, type PlanetSource } from '../packages/hoyo-client/planet-record.ts';
import { getDefaultCaptchaSolver, setDefaultCaptchaSolver } from '../packages/hoyo-client/captcha.ts';
const role = { uid: '100000042', region: 'prod_gf_cn', gameBiz: 'hyg_cn', chosen: true, nickname: 'fixture' };
const source = { qq:'42', profileId:1, revision:'fixture', account: {cookie:'ltuid=42; ltoken=fixture'}, device:{id:'fixture-device',fp:'fixture-fp'}, role } as PlanetSource;
const index = {codex:{codex_score:'514',total_progress:{cur:'63',total:'2283',percent:2.7},list:[{name:'动物',cur:'20',total:'269'}]},achievement:{most_recent_score:'0'}};
const basic = {region:'prod_gf_cn',nickname:'fixture',main_land_name:'fixture',galaxy_name:'fixture',planet_tree_level:1,cumulative_login_days:1,is_online:true};
const residents = {nap_list:[{id:1010,name_mi18n:'fixture',favor_level:3}]};
const ok = (data:unknown) => Response.json({retcode:0,message:'OK',data});
const part = (path:string) => path.endsWith('/index') ? index : path.endsWith('/basicInfo') ? basic : residents;
test('planet uses the three official read endpoints, current role, device and guarded profile',async()=>{
 const paths:string[]=[];let guards=0;
 const result=await readPlanetRecord(source,async(url,init)=>{
  expect(url.origin).toBe('https://api-takumi.mihoyo.com');expect(init.method).toBe('GET');
  expect(Object.fromEntries(url.searchParams)).toEqual({uid:role.uid,region:role.region});
  expect(new Headers(init.headers).get('x-rpc-device_fp')).toBe(source.device.fp!);
  paths.push(url.pathname);return ok(part(url.pathname));
 },{signal:AbortSignal.timeout(1000),verify:async()=>{guards++;}});
 expect(paths).toEqual(['/event/game_record_hyg/api/hyg/index','/event/game_record_hyg/api/hyg/role/basicInfo','/event/game_record_hyg/api/hyg/npc/basic']);
 expect(result.codex.current).toBe(63);expect(result.residents[0]?.level).toBe(3);expect(guards).toBeGreaterThan(5);
});
test('planet rejects mismatched identity, malformed collections and unsupported region before request',async()=>{
 for(const changed of [{...basic,region:'prod_gf_jp'},{...basic,uid:'100000043'},{...basic,game_biz:'hk4e_cn'}])expect(()=>normalizePlanetRecord(role.uid,index,changed,residents)).toThrow();
 expect(()=>normalizePlanetRecord(role.uid,{...index,region:'other'},basic,residents)).toThrow();
 expect(()=>normalizePlanetRecord(role.uid,index,basic,{...residents,server:'other'})).toThrow();
 expect(()=>normalizePlanetRecord(role.uid,{...index,codex:{...index.codex,total_progress:{cur:'secret',total:'1',percent:0}}},basic,residents)).toThrow();
 let calls=0;await expect(readPlanetRecord({...source,role:{...role,region:'prod_qd_cn'}},async()=>{calls++;return ok(index);},{signal:AbortSignal.timeout(1000)})).rejects.toMatchObject({code:'invalid-input'});expect(calls).toBe(0);
});
test('planet V4 verification preserves route, trace and official proof envelope before replay',async()=>{
 const previous=getDefaultCaptchaSolver();let verified=0;
 setDefaultCaptchaSolver({async run(o){expect(o.allowManual).toBe(false);const challenge=await o.challenge();if(!('captchaVersion' in challenge)||challenge.captchaVersion!==4)throw Error('expected v4');
  const accepted=await o.accept({captchaVersion:4,captchaId:challenge.captchaId,lotNumber:'lot',captchaOutput:'output',passToken:'token',genTime:'123'},challenge);
  return accepted.accepted ? {ok:true,value:accepted.value}:{ok:false,reason:'rejected'};
 }});
 try {
  const r=await readPlanetRecord(source,async(url,init)=>{
   const headers=new Headers(init.headers);
   if(url.pathname.endsWith('/createGeetest')){expect(headers.get('x-rpc-challenge_trace')).toBe('fixture-trace');expect(headers.get('x-rpc-challenge_path')).toBe('/api/hyg/index');expect(url.searchParams.get('app_key')).toBe('game_record_hyg');return ok({gt_version:'v4',v4:{captcha_id:'site',risk_type:'icon'}});}
   if(url.pathname.endsWith('/verifyGeetest')){verified++;expect(JSON.parse(String(init.body))).toEqual({app_key:'game_record_hyg',gt_version:'v4',v4:{captcha_id:'site',lot_number:'lot',captcha_output:'output',pass_token:'token',gen_time:'123'}});return ok({challenge:'accepted'});}
   if(url.pathname.endsWith('/index')&&!headers.has('x-rpc-challenge'))return Response.json({retcode:10035},{headers:{'x-trace-id':'fixture-trace'}});
   return ok(part(url.pathname));
  },{signal:AbortSignal.timeout(2000),allowManual:false});expect(r.uid).toBe(role.uid);expect(verified).toBe(1);
 }finally{setDefaultCaptchaSolver(previous);}
});
test('planet refuses stale profile and surfaces expired credentials without misclassifying captcha',async()=>{
 const changed=new Error('profile changed');let calls=0;
 await expect(readPlanetRecord(source,async()=>{calls++;return ok(index);},{signal:AbortSignal.timeout(1000),verify:async()=>{throw changed;}})).rejects.toBe(changed);expect(calls).toBe(0);
 await expect(readPlanetRecord(source,async()=>Response.json({retcode:10102}),{signal:AbortSignal.timeout(1000)})).rejects.toMatchObject({retcode:10102});
});
