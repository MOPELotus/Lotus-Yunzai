import {expect,test} from "bun:test";
import {mkdtemp,readdir,rm,symlink,mkdir,readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createQqBotProfileCommands,qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import type {ProtocolIncomingMessage,ProtocolReplyPart} from "../lib/adapters/optional-protocol.ts";
const message=(actor="actor",transport="c2c"):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"main",platform:"qq",account:"app"},actor,
 conversation:{kind:transport==="group"?"group":"private",transportKind:transport,id:"conversation"},messageId:"msg",parts:[]});
const result={stuid:"1234567",stoken:"fixture-stoken",mid:"fixture-mid",credentials:{cookie:"ltuid=1234567; cookie_token=fixture-cookie; ltoken=fixture-ltoken",stokenCookie:"stuid=1234567; stoken=fixture-stoken",ltoken:"fixture-ltoken"},
roles:{gs:[{uid:"100000001",region:"cn_gf01",nickname:"test",level:60,gameBiz:"hk4e_cn",chosen:true}],sr:[],zzz:[],hyg:[{uid:"100000002",region:"prod_gf_cn",nickname:"planet",level:1,gameBiz:"hyg_cn",chosen:true}]}};
test("opaque profiles isolate app, instance, actor and unproven identity domains; login/role selection/delete use private store",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-profile-"));const output:string[]=[];let logins=0;
 const send=async(parts:readonly ProtocolReplyPart[])=>{output.push(JSON.stringify(parts));return{status:"accepted" as const};};
 try{
  const handle=createQqBotProfileCommands({directory:join(root,"profiles"),login:async()=>{logins++;return result;},notes:async()=>"体力 120/200"});
  const c=new AbortController();const m=message();
  expect(qqBotProfilePrincipal(m)).not.toBe(qqBotProfilePrincipal(message("actor","group")));
  const dm=message("actor","dm");expect(qqBotProfilePrincipal({...dm,conversation:{...dm.conversation,parentId:"guild-one"}}))
    .not.toBe(qqBotProfilePrincipal({...dm,conversation:{...dm.conversation,parentId:"guild-two"}}));
  expect(qqBotProfilePrincipal(m)).not.toBe(qqBotProfilePrincipal({...m,scope:{...m.scope,account:"another"}}));
  await handle(message("actor","group"),"#扫码登录",c.signal,send);expect(logins).toBe(0);
  await handle(m,"#扫码登录",c.signal,send);expect(logins).toBe(1);expect(output.at(-1)).toContain("登录成功");
  await handle(m,"#档案",c.signal,send);expect(output.at(-1)).toContain("100000001");
  await handle(message("other"),"#档案",c.signal,send);expect(output.at(-1)).not.toContain("100000001");
  await handle(m,"#绑定原神 100000002",c.signal,send);expect(output.at(-1)).toContain("不属于");
  await handle(m,"#绑定原神 100000001",c.signal,send);expect(output.at(-1)).toContain("已切换");
  await handle(m,"#绑定星布谷地 100000002",c.signal,send);expect(output.at(-1)).toContain("已切换");
  await handle(m,"#绑定星布谷地 100000003",c.signal,send);expect(output.at(-1)).toContain("不属于");
  await handle(m,"#体力",c.signal,send);expect(output.at(-1)).toContain("120/200");
  expect(output.join("")).not.toContain("fixture-cookie");
  const file=join(root,"profiles",qqBotProfilePrincipal(m),`qqbot_${qqBotProfilePrincipal(m)}.yaml`);expect(await readFile(file,"utf8")).toContain("fixture-cookie");
  await handle(m,"#删除登录",c.signal,send);await handle(m,"#档案",c.signal,send);expect(output.at(-1)).toContain("未登录");
 }finally{await rm(root,{recursive:true,force:true});}
});
test("cancellation prevents pending login save and symlinked namespace never traversed",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-cancel-"));const c=new AbortController();const ready=Promise.withResolvers<void>();let release!:()=>void;
 const out:string[]=[];const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:"accepted" as const};};
 try{
  const h=createQqBotProfileCommands({directory:join(root,"profiles"),login:async()=>{ready.resolve();await new Promise<void>(r=>release=r);return result;}});
  const pending=h(message(),"#登录",c.signal,send);await ready.promise;c.abort();release();await pending;
  expect(await readdir(join(root,"profiles",qqBotProfilePrincipal(message())))).toEqual([]);
  await mkdir(join(root,"outside"));await symlink(join(root,"outside"),join(root,"linked"));
  const bad=createQqBotProfileCommands({directory:join(root,"linked"),login:async()=>result});
  await bad(message(),"#登录",new AbortController().signal,send);expect(await readdir(join(root,"outside"))).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
test("confirmed group identity reads only linked private profile; unconfirmed actor stays isolated",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-linked-profiles-"));const out:string[]=[];const c=new AbortController();
 const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:"accepted" as const};};
 let block=false;const ready=Promise.withResolvers<void>();let release!:()=>void;
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),login:async()=>result,notes:async (p,_id,_signal,owner)=>{if(block){ready.resolve();await new Promise<void>(r=>release=r);}return (await p.describe(owner,1)).loggedIn?"bound-note":"not-bound";}});
 try{
  const p=message(),g=message("groupactor","group");
  await h(p,"#登录",c.signal,send);await h(p,"#关联档案",c.signal,send);
  const code=out.at(-1)!.match(/[a-f0-9]{32}/u)![0];
  await h(g,`#关联档案 ${code}`,c.signal,send);await h(p,`#确认关联 ${code}`,c.signal,send);await h(p,`#确认关联 ${code}`,c.signal,send);
  await h(g,"#体力",c.signal,send);expect(out.at(-1)).toContain("bound-note");
  block=true;const pending=h(g,"#体力",c.signal,send);await ready.promise;
  await h(p,`#解除关联 ${qqBotProfilePrincipal(g)}`,c.signal,send);const count=out.length;release();await pending;
  expect(out).toHaveLength(count);
  await h(message("othergroupactor","group"),"#档案",c.signal,send);expect(out.at(-1)).not.toContain("100000001");
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
test("default QR login executes create, poll, exchange, catalog and persistence; default notes use scoped transport",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-default-login-"));const routes:string[]=[];const output:string[]=[];const recalled:string[]=[];
 let rendered=0;let notes=0;let poll=0;
 const transport=async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(String(input));routes.push(url.pathname);const ok=(data:unknown)=>Response.json({retcode:0,data});
  if(url.pathname.endsWith("/createQRLogin"))return ok({ticket:"fixture-ticket",url:"https://user.mihoyo.com/login-platform/mobile.html?tk=fixture-ticket"});
  if(url.pathname.endsWith("/queryQRLoginStatus")){poll++;return ok({status:"Confirmed",user_info:{aid:"1234567",mid:"fixture-mid"},tokens:[{token_type:1,token:"v2_fixture-stoken"}]});}
  if(url.pathname.endsWith("/exchange")){const body=JSON.parse(String(init?.body));return ok({aid:"1234567",token:{token:`v2_fixture-${body.dst_token_type}`}});}
  if(url.pathname.endsWith("/getUserGameRolesByCookie"))return ok({list:[{game_biz:"hk4e_cn",game_uid:"100000001",region:"cn_gf01",nickname:"旅行者",level:60}]});
  if(url.pathname.endsWith("/getFp"))return ok({code:200,device_fp:"a1b2c3d4e5f67"});
  if(url.pathname.endsWith("/dailyNote")){
   notes++;expect(new Headers(init?.headers).get("cookie")).toContain("cookie_token_v2=");expect(url.searchParams.get("role_id")).toBe("100000001");
   return ok({current_resin:120,max_resin:200,resin_recovery_time:"0"});
  }
  throw new Error("Unexpected fixture route");
 };
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),transport,renderQRCode:async(url,id)=>{
  rendered++;expect(url).toContain("fixture-ticket");expect(id).toBe(1);return{png:new Uint8Array([137,80,78,71])};
 }});
 const send=Object.assign(async(parts:readonly ProtocolReplyPart[])=>{output.push(JSON.stringify(parts));return{status:"accepted" as const,messageId:"qr-receipt"};},
 {recall:async(id:string)=>{recalled.push(id);return "confirmed" as const;}});
 try{
  await h(message(),"#登录",new AbortController().signal,send);
  expect(rendered).toBe(1);expect(poll).toBe(1);expect(recalled).toEqual(["qr-receipt"]);expect(output.at(-1)).toContain("登录成功");
  expect(routes.filter(r=>r.endsWith("/exchange")).length).toBeGreaterThan(0);
  expect(await readFile(join(root,"profiles",qqBotProfilePrincipal(message()),`qqbot_${qqBotProfilePrincipal(message())}.yaml`),"utf8")).toContain("100000001");
  await h(message(),"#原神体力",new AbortController().signal,send);
  expect(notes).toBe(1);expect(output.at(-1)).toContain("原神 体力 120/200");expect(output.join("")).not.toContain("v2_fixture");
  await h(message(),"#档案",new AbortController().signal,send);expect(output.at(-1)).toContain("原神 旅行者");
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
},10_000);

test("initialization failure can recover and concurrent namespace creation is safe",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-init-race-"));const path=join(root,"nested","profiles");const outside=join(root,"outside");
 const output:string[]=[];const send=async(parts:readonly ProtocolReplyPart[])=>{output.push(JSON.stringify(parts));return{status:"accepted" as const};};
 const h=createQqBotProfileCommands({directory:path,login:async()=>result});
 const other=createQqBotProfileCommands({directory:path,login:async()=>result});
 try{
  await mkdir(join(root,"nested"));await mkdir(outside);await symlink(outside,path);
  await h(message(),"#登录",new AbortController().signal,send);expect(output.at(-1)).not.toContain("登录成功");
  await rm(path);
  await Promise.all([h(message(),"#登录",new AbortController().signal,send),other(message("another"),"#登录",new AbortController().signal,send)]);
  expect(output.filter(s=>s.includes("登录成功"))).toHaveLength(2);
 }finally{await h.close();await other.close();await rm(root,{recursive:true,force:true});}
});

test("default QR cancellation recalls image and does not poll or save credentials",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-default-cancel-"));const c=new AbortController();let calls=0;const recalled:string[]=[];
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),transport:async()=>{calls++;return Response.json({retcode:0,data:{ticket:"fixture",url:"https://user.mihoyo.com/login-platform/mobile.html?tk=fixture"}});},renderQRCode:async()=>({png:new Uint8Array([137,80,78,71])})});
 const send=Object.assign(async(parts:readonly ProtocolReplyPart[])=>{if(parts.some(p=>p.type==="image"))setTimeout(()=>c.abort(),5);return{status:"accepted" as const,messageId:"qr"};},
  {recall:async(id:string)=>{recalled.push(id);return "confirmed" as const;}});
 try{
  await h(message(),"#登录",c.signal,send);expect(calls).toBe(1);expect(recalled).toEqual(["qr"]);
  expect(await readdir(join(root,"profiles",qqBotProfilePrincipal(message())))).toEqual([]);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});


test("repeated early initialization failures recover on the same instance under concurrent retry",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-init-retry-")),path=join(root,"profiles"),outside=join(root,"outside");
 let logins=0;const h=createQqBotProfileCommands({directory:path,login:async()=>{logins++;return result;}});
 const send=async()=>({status:"accepted" as const});const signal=new AbortController().signal;
 try{
  await mkdir(outside);await symlink(outside,path);
  for(let i=0;i<3;i++)await Promise.all([h(message("first"),"#登录",signal,send),h(message("second"),"#登录",signal,send)]);
  expect(logins).toBe(0);await rm(path);
  await Promise.all([h(message("first"),"#登录",signal,send),h(message("second"),"#登录",signal,send)]);
  expect(logins).toBe(2);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("corrupt revocation journals remain blocked after the file is removed",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-init-corrupt-")),path=join(root,"profiles"),journal=join(path,".revocations");
 let logins=0;const h=createQqBotProfileCommands({directory:path,login:async()=>{logins++;return result;}});
 const send=async()=>({status:"accepted" as const}),signal=new AbortController().signal;
 try{
  await mkdir(journal,{recursive:true,mode:0o700});const file=join(journal,"0".repeat(64)+".json");await writeFile(file,"{",{mode:0o600});
  await h(message(),"#登录",signal,send);expect(logins).toBe(0);await rm(file);
  await Promise.all([h(message(),"#登录",signal,send),h(message("second"),"#登录",signal,send)]);expect(logins).toBe(0);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
