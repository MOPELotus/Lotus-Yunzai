import {expect,test} from 'bun:test';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProfileStore} from '../packages/account/index.ts';
import {createManualRedeemCommand} from '../lib/redeem-code-manual.ts';
import type {CommandContext} from '../lib/commands.ts';
import type {HoyoTransport} from '../packages/hoyo-client/credentials.ts';
const cnRole={game_uid:'100000042',game_biz:'hk4e_cn',region:'cn_gf01',is_chosen:true,nickname:'cn'},osRole={game_uid:'800000042',game_biz:'hk4e_global',region:'os_asia',is_chosen:true,nickname:'os'};
const cn={ltuid:'123',stuid:'123',cookie:'account_id=123; cookie_token=fixture',stoken:'fixture',current_uid:{gs:cnRole.game_uid},game_roles:{gs:[cnRole]}};
const os={cookie:'account_id=456; cookie_token=osfixture',verified_activity_cookie:'ltuid=456; ltoken=activity',verified_account_id:'456',verified_realm:'SG',current_uid:{gs:osRole.game_uid},game_roles:{gs:[osRole]}};
const context={user_id:42,message_type:'private',privateCredentialSignal:new AbortController().signal} as CommandContext;
const ok=(data:unknown)=>Response.json({retcode:0,data});
async function fixture(document:any,run:(profiles:ReturnType<typeof createProfileStore>,journal:string,file:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'manual-redeem-country-'));try{const file=join(root,'42.yaml');await writeFile(file,Bun.YAML.stringify({version:1,enabled:false,user:{qq:'42'},profile:{id:1},...document}));await run(createProfileStore(root),join(root,'manual.json'),file);}finally{await rm(root,{recursive:true,force:true});}}
test('domestic selected UID uses fresh domestic roles and CookieToken without any international registration',()=>fixture({account:cn},async(profiles,journal)=>{
 let calls=0,writes=0;const transport:HoyoTransport=async(url,init)=>{calls++;expect(url.hostname).not.toContain('hoyolab');if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[cnRole]});expect(url.hostname).toBe('hk4e-api.mihoyo.com');expect(url.searchParams.get('uid')).toBe(cnRole.game_uid);expect(new Headers(init.headers).get('Cookie')).toContain('cookie_token=fixture');writes++;return ok({});};
 const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,transport);
 const reply=await command('#兑换码使用 CN_CODE',context);expect(reply).toContain('成功');expect(reply).not.toContain('国际服');expect(reply).not.toContain('HoYoLAB');expect(calls).toBe(2);expect(writes).toBe(1);
 expect(await command('#兑换码使用 CN_CODE',context)).toContain('已提交过');expect(writes).toBe(1);
}));
test('overseas-only verified account and mixed selected overseas role stay on overseas endpoints',async()=>{
 for(const account of [{},{...cn,current_uid:{gs:osRole.game_uid}}])await fixture({account,games:{os}},async(profiles,journal)=>{
 let writes=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{expect(url.hostname).not.toBe('api-takumi.mihoyo.com');if(url.hostname==='api-account-os.hoyolab.com')return ok({list:[osRole]});expect(url.hostname).toBe('public-operation-hk4e.hoyoverse.com');writes++;return ok({});});
 expect(await command('#兑换码使用 GLOBAL_CODE',context)).toContain('国际服');expect(writes).toBe(1);
 });
});
test('stale or unowned selected domestic UID never falls back to another role or an overseas account',()=>fixture({account:cn,games:{os}},async(profiles,journal)=>{
 let writes=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[{...cnRole,game_uid:'100000099'}]});writes++;throw Error('must not dispatch');});
 expect(await command('#兑换码使用 OWNED_ONLY',context)).toContain('#角色列表');expect(writes).toBe(0);
}));
test('domestic manual cooldown releases reservation and unknown dispatch remains reserved without internal retries',()=>fixture({account:cn},async(profiles,journal)=>{
 let writes=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[cnRole]});writes++;return writes===1?Response.json({retcode:-2016}):writes===2?ok({}):Promise.reject(Error('reset after send'));});
 expect(await command('#兑换码使用 COOL_CODE',context)).toContain('冷却');expect(writes).toBe(1);expect(await command('#兑换码使用 COOL_CODE',context)).toContain('成功');expect(writes).toBe(2);
 expect(await command('#兑换码使用 UNKNOWN_CODE',context)).toContain('未确认');expect(writes).toBe(3);expect(await command('#兑换码使用 UNKNOWN_CODE',context)).toContain('已提交过');expect(writes).toBe(3);
}));
test('own private scope, valid code and stable profile are required before domestic writes',()=>fixture({account:cn},async(profiles,journal,file)=>{
 let calls=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async()=>{calls++;return ok({list:[cnRole]});});
 for(const patch of [{message_type:'group'},{privateCredentialSignal:undefined},{user_id:0}])expect(await command('#兑换码使用 CODE',{...context,...patch} as CommandContext)).toContain('私聊');
 expect(await command('#兑换码使用 CODE',{...context,isDelegated:true})).toBeUndefined();expect(await command('#兑换码使用 CODE',{...context,message_type:'terminal'})).toBeUndefined();expect(await command('#兑换码使用 bad code',context)).toContain('#兑换码使用');expect(calls).toBe(0);
 let writes=0;const changed=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{if(url.hostname==='api-takumi.mihoyo.com'){const d=Bun.YAML.parse(await readFile(file,'utf8')) as any;d.marker='changed';await writeFile(file,Bun.YAML.stringify(d));return ok({list:[cnRole]});}writes++;return ok({});});
 expect(await changed('#兑换码使用 CODE',context)).toContain('档案已变更');expect(writes).toBe(0);
}));
test('placeholder selected role keeps its UID while fresh ownership supplies a missing region',async()=>{
 for(const game_roles of [{gs:[{uid:cnRole.game_uid}]},{}])await fixture({account:{...cn,game_roles}},async(profiles,journal)=>{
  let writes=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[cnRole]});expect(url.searchParams.get('uid')).toBe(cnRole.game_uid);expect(url.searchParams.get('region')).toBe('cn_gf01');writes++;return ok({});});
  expect(await command('#兑换码使用 OWNED_PLACEHOLDER',context)).toContain('成功');expect(writes).toBe(1);
 });
});
test('an overseas selection missing from the live account cannot fall back to another chosen role',()=>fixture({account:{},games:{os}},async(profiles,journal)=>{
 let writes=0;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{if(url.hostname==='api-account-os.hoyolab.com')return ok({list:[{...osRole,game_uid:'800000099'}]});writes++;return ok({});});
 expect(await command('#兑换码使用 OS_OWNED_ONLY',context)).toContain('#角色列表');expect(writes).toBe(0);
}));
test('manual domestic exchange renews a rejected CookieToken through the existing Stoken exchange before one retry',()=>fixture({account:cn},async(profiles,journal)=>{
 const cookies:string[]=[],refreshPaths:string[]=[];let grants=0;
 const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url,init)=>{
  if(url.pathname==='/account/auth/api/getLTokenBySToken'){refreshPaths.push(url.pathname);return ok({ltoken:'fresh-ltoken',uid:'123'});}
  if(url.pathname==='/auth/api/getCookieAccountInfoBySToken'){refreshPaths.push(url.pathname);return ok({cookie_token:'fresh-cookie',uid:'123'});}
  if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[cnRole]});
  expect(url.hostname).toBe('hk4e-api.mihoyo.com');grants++;cookies.push(new Headers(init.headers).get('Cookie')!);return Response.json({retcode:grants===1?-1071:0});
 });
 expect(await command('#兑换码使用 RENEW_CODE',context)).toContain('成功');expect(grants).toBe(2);expect(refreshPaths).toHaveLength(2);expect(cookies[0]).toContain('cookie_token=fixture');expect(cookies[1]).toContain('cookie_token=fresh-cookie');
 expect(await command('#兑换码使用 RENEW_CODE',context)).toContain('已提交过');expect(grants).toBe(2);
}),10_000);
test('manual rejected login releases its claim for relogin while an unknown renewed write stays reserved',async()=>{
 for(const uncertain of [false,true])await fixture({account:cn},async(profiles,journal,file)=>{
 let grants=0,relogged=false;const command=createManualRedeemCommand(profiles,journal,new AbortController().signal,async(url)=>{
  if(url.pathname==='/account/auth/api/getLTokenBySToken')return uncertain?ok({ltoken:'fresh-ltoken',uid:'123'}):Response.json({retcode:-100});
  if(url.pathname==='/auth/api/getCookieAccountInfoBySToken')return ok({cookie_token:'fresh-cookie',uid:'123'});
  if(url.hostname==='api-takumi.mihoyo.com')return ok({list:[cnRole]});
  grants++;if(relogged)return ok({});if(grants===1)return Response.json({retcode:-1071});throw Error('reset after renewed write');
 });
 const reply=await command('#兑换码使用 LOGIN_RECOVERY',context);expect(reply).toContain(uncertain?'未确认':'登录');expect(grants).toBe(uncertain?2:1);
 const doc=Bun.YAML.parse(await readFile(file,'utf8')) as any;doc.account.cookie='account_id=123; cookie_token=relogged';await writeFile(file,Bun.YAML.stringify(doc));relogged=true;
 const next=await command('#兑换码使用 LOGIN_RECOVERY',context);expect(next).toContain(uncertain?'已提交过':'成功');expect(grants).toBe(uncertain?2:2);
 });
},15_000);
