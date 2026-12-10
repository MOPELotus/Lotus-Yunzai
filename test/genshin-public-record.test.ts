import {expect,test} from "bun:test";
import {createHoyoClient} from "../packages/hoyo-client/index.ts";
import type {ProfileRequestContext} from "../packages/account/index.ts";
const caller={qq:"42",profileId:1,revision:"fixture-v1",game:"gs",account:{cookie:"ltuid=42;ltoken=caller-only"},device:{id:"fixture",fp:"fixture"},role:{uid:"100000042",region:"cn_gf01",gameBiz:"hk4e_cn",nickname:"caller",chosen:true}} as ProfileRequestContext;
const target={uid:"500000043",region:"cn_qd01",gameBiz:"hk4e_cn"};
test("public Genshin panel and tarot readers use only caller credentials and explicit target role",async()=>{
 const original=structuredClone(caller);let requests=0,verified=0;
 const client=createHoyoClient(async(url,init)=>{
  requests++;expect(new Headers(init.headers).get("cookie")).toBe(caller.account.cookie);
  const body=typeof init.body==="string"?JSON.parse(init.body):{};
  expect(url.searchParams.get("role_id")??body.role_id).toBe(target.uid);
  expect(url.searchParams.get("server")??body.server).toBe(target.region);
  expect(url.href).not.toContain(caller.role.uid);
  return Response.json({retcode:0,data:url.pathname.endsWith("role_combat")?{tarot_card_state:{fixture:true}}:{list:[]}});
 });
 const opts={async verifyTarget(){verified++;}};
 expect(await client.fetchPublicGenshinPanel(caller,target,opts)).toMatchObject({avatars:[],revision:caller.revision});
 expect(await client.fetchPublicGenshinTarotCollection(caller,target,opts)).toMatchObject({collection:{fixture:true},revision:caller.revision});
 expect(requests).toBe(2);expect(verified).toBeGreaterThan(4);expect(caller).toEqual(original);
});
test("public Genshin privacy responses do not renew caller or make an anonymous fallback request",async()=>{
 for(const retcode of [10101,10102]){
  let requests=0,renewals=0;
  const client=createHoyoClient(async()=>{requests++;return Response.json({retcode,message:"private"});},{profiles:{async accountContext(){return caller;}} as never,async exchange(){renewals++;throw Error("not allowed");}});
  for(const read of [client.fetchPublicGenshinPanel,client.fetchPublicGenshinTarotCollection])await expect(read(caller,target)).rejects.toMatchObject({retcode});
  expect(requests).toBe(2);expect(renewals).toBe(0);
 }
});
test("public Genshin target guard rejects withdrawn target and mismatched service region",async()=>{
 let requested=0;
 const client=createHoyoClient(async()=>{requested++;return Response.json({retcode:0,data:{list:[]}});});
 await expect(client.fetchPublicGenshinPanel(caller,target,{async verifyTarget(){throw Error("withdrawn");}})).rejects.toThrow("withdrawn");
 expect(requested).toBe(0);
 expect(()=>client.fetchPublicGenshinPanel(caller,{...target,gameBiz:"hk4e_global",region:"os_asia"})).toThrow();
});
test("public overseas Genshin reads remain in HoYoLab caller realm and never use CN Cookie",async()=>{
 const source={...caller,role:{...caller.role,uid:"800000042",region:"os_asia",gameBiz:"hk4e_global"},international:{cookie:"ltuid_v2=81;ltoken_v2=overseas-only",passportCookie:"",language:"zh-cn",deviceId:"fixture",accountId:"81",realm:"SG",game:"gs"}} as ProfileRequestContext;
 const role={uid:"700000043",region:"os_euro",gameBiz:"hk4e_global"};let requests=0;
 const client=createHoyoClient(async(url,init)=>{requests++;expect(url.hostname).toBe("sg-public-api.hoyolab.com");expect(new Headers(init.headers).get("cookie")).toBe(source.international!.cookie);const body=typeof init.body==="string"?JSON.parse(init.body):{};expect(url.searchParams.get("role_id")??body.role_id).toBe(role.uid);return Response.json({retcode:0,data:url.pathname.endsWith("role_combat")?{tarot_card_state:{fixture:true}}:{list:[]}});});
 expect(await client.fetchPublicGenshinPanel(source,role)).toMatchObject({avatars:[]});
 expect(await client.fetchPublicGenshinTarotCollection(source,role)).toMatchObject({collection:{fixture:true}});expect(requests).toBe(2);
});
test("withdrawal after public character list prevents the second detail request",async()=>{
 let allowed=true,requests=0;
 const client=createHoyoClient(async()=>{requests++;allowed=false;return Response.json({retcode:0,data:{list:[{id:10000042}]}});});
 await expect(client.fetchPublicGenshinPanel(caller,target,{async verifyTarget(){if(!allowed)throw Error("withdrawn");}})).rejects.toThrow("withdrawn");expect(requests).toBe(1);
});
