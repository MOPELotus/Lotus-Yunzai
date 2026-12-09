import {expect,test,spyOn} from 'bun:test';
import {readStarRailGacha} from '../packages/hoyo-client/starrail-gacha.ts';
const source={game:'sr',role:{uid:'123456789',region:'prod_gf_cn',gameBiz:'hkrpg_cn'},account:{cookie:'cookie_token=private-cookie'},device:{id:'private-device'}} as any;
for(const mode of ['connection','http','api','parse']as const)test(`starrail gacha diagnostics retain ${mode} stage without credentials`,async()=>{
 const warn=spyOn(console,'warn').mockImplementation(()=>{});
 try{
 await expect(readStarRailGacha(source,async(url)=>{
  if(mode==='connection')throw Error('private-cookie '+url.href);
  if(mode==='http')return Response.json({message:'private-cookie'},{status:403});
  if(url.pathname.endsWith('/account'))return Response.json({retcode:0},{headers:{'Set-Cookie':'e_hkrpg_token=private-token;Path=/'}});
  if(mode==='api')return Response.json({retcode:1034,message:'private-cookie'});
  return Response.json({retcode:0,data:{items:'invalid-private-cookie'}});
 },{intervalMs:0})).rejects.toBeInstanceOf(Error);
 expect(warn).toHaveBeenCalledTimes(1);
 const detail=warn.mock.calls[0]![1] as any;
 expect(detail.stage).toBe(mode);
 expect(detail.retcode).toBe(mode==='api'?1034:mode==='parse'?0:null);
 expect(detail.status).toBe(mode==='connection'?null:mode==='http'?403:200);
 const serialized=JSON.stringify(warn.mock.calls);
 for(const value of ['123456789','private-cookie','private-token','private-device','badge_uid','?'])expect(serialized).not.toContain(value);
 }finally{warn.mockRestore();}
});
test('diagnostic sink failure preserves original request failure',async()=>{
 const warn=spyOn(console,'warn').mockImplementation(()=>{throw Error('sink failed');});
 try{await expect(readStarRailGacha(source,async()=>Response.json({retcode:1034}),{})).rejects.toMatchObject({code:'api',retcode:1034});}finally{warn.mockRestore();}
});

test('starrail requests avoid pooled connections and retain only allowlisted network codes',async()=>{
 const warn=spyOn(console,'warn').mockImplementation(()=>{});
 try{
  await expect(readStarRailGacha(source,async(_url,init)=>{
   expect(init.keepalive).toBe(false);
   throw Object.assign(Error('private-cookie'),{code:'ECONNRESET'});
  },{})).rejects.toMatchObject({code:'transport',cause:{code:'ECONNRESET'}});
  expect((warn.mock.calls[0]![1]as any).networkCode).toBe('ECONNRESET');
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private-cookie');
 }finally{warn.mockRestore();}
});
