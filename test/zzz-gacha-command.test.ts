import {test,expect} from 'bun:test';
import {createModule} from '../plugins/zzz/index.ts';
import {lockFile} from '../lib/file-lock.ts';
test('ZZZ registers all pool record aliases and profile suffixes',async()=>{
 const {fallbackFeatures,fallback}=createModule({signal:new AbortController().signal,lockFile});
 for(const command of ['抽卡','全部','角色','代理人','武器','音擎','常驻','邦布','角色回响','音擎回响','武器回响']){
  for(const normalizedMessage of [`%${command}记录2`,`#绝区零${command}记录2`]){
   const context={normalizedMessage,reply(){}};
   expect(await fallbackFeatures(context)).toEqual(['[gacha] 抽卡记录']);
   expect(await fallback(normalizedMessage,context)).toBeString();
  }
 }
});

test('expired tuning Cookie and rejected SToken renewal request a new scan without rendering or changing the archive',async()=>{
 const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');
 const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const directory=await mkdtemp(join(tmpdir(),'lotus-zzz-expired-command-'));
 const saved=Bun.env.LOTUS_PROFILE_DIR;Bun.env.LOTUS_PROFILE_DIR=directory;
 const abort=new AbortController();
 try{
  const file=join(directory,'42.yaml');
  const original=Bun.YAML.stringify({user:{qq:'42'},profile:{id:1},account:{
   cookie:'account_id=42;cookie_token=fixture-expired',stoken:'v2_fixture-expired',stuid:'42',mid:'fixture-mid',
   stoken_cookie:'stuid=42;stoken=v2_fixture-expired;mid=fixture-mid',
   game_roles:{zzz:[{uid:'199999997',region:'prod_gf_cn',game_biz:'nap_cn'}]},current_uid:{zzz:'199999997'},
  },device:{id:'fixture-device',fp:'fixture-fp',android_version:'14'}});
  await writeFile(file,original);const routes:string[]=[];
  const {fallback}=createModule({signal:abort.signal,lockFile,hoyoTransport:async url=>{
   routes.push(url.pathname);
   if(!['/event/nap_gacha_record/api/zzz/index','/account/ma-cn-session/app/exchange'].includes(url.pathname))throw Error('unexpected route');
   return Response.json({retcode:-100,message:'fixture expired'});
  }});
  const normalizedMessage='#绝区零更新抽卡记录';
  const result=await fallback(normalizedMessage,{normalizedMessage,user_id:42,reply(){}});
  expect(result).toBeString();expect(result).toContain('#扫码登录1');expect(result).toContain('无法自动续期');
  expect(routes).toEqual(['/event/nap_gacha_record/api/zzz/index','/account/ma-cn-session/app/exchange']);
  expect(await readFile(file,'utf8')).toBe(original);
 }finally{
  abort.abort();if(saved===undefined)delete Bun.env.LOTUS_PROFILE_DIR;else Bun.env.LOTUS_PROFILE_DIR=saved;
  await rm(directory,{recursive:true,force:true});
 }
});
