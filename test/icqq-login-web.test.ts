import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIcqqLoginController } from "../lib/adapters/icqq-login-control.ts";
import { createIcqqLoginWeb, icqqLoginPublicBase, icqqVerificationUrl } from "../lib/adapters/icqq-login-web.ts";
const noop=async()=>{};
const defaults={submitSlider:noop,sendSmsCode:noop,submitSmsCode:noop,confirmQrCode:noop};
const origin="https://bot.example",privatePath=origin+"/panel/api/adapters/icqq/login/main/web-link";
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),"lotus-icqq-web-"));let now=1000;const controller=createIcqqLoginController(root,{clock:()=>now}),lifecycle=new AbortController();
 const web=createIcqqLoginWeb(controller,{signal:lifecycle.signal,publicBase:()=>new URL(origin),clock:()=>now,lifetimeMs:30_000});
 const issue=async(authorized=true)=>web.issue(new Request(privatePath,{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}),()=>authorized);
 const command=async(path:string,body:unknown,headers:Record<string,string>={})=>web.handle(new Request(path,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json",...headers},body:JSON.stringify(body)}));
 const redeem=async()=>{const issued=await issue();expect(issued?.status).toBe(200);const link=new URL((await issued!.json()).url);const url=origin+link.pathname;const ticket=link.hash.slice(8);
  const response=await command(url+"redeem",{ticket});expect(response?.status).toBe(200);const cookie=response!.headers.get("set-cookie")!.split(";")[0]!;const state=await response!.json();return{url,ticket,cookie,state,link};};
 return{root,controller,lifecycle,web,issue,command,redeem,now:()=>now,advance:(ms:number)=>{now+=ms;},async close(){web.close();lifecycle.abort();await controller.close();await rm(root,{recursive:true,force:true});}};
}
test("anonymous shell exposes no login material, one-use fragment exchange is origin-bound and concurrent replay-safe",async()=>{
 const f=await fixture(),signal=new AbortController();
 try{
  await f.controller.onChallenge("main")({kind:"qrcode",image:Uint8Array.of(137,80,78,71)},defaults,signal.signal);
  expect((await f.issue(false))?.status).toBe(401);
  const issued=await f.issue(),link=new URL((await issued!.json()).url),url=origin+link.pathname,ticket=link.hash.slice(8);
  expect(link.search).toBe("");expect(link.hash).toMatch(/^#ticket=[\w-]{43}$/u);
  const shell=await f.web.handle(new Request(url));expect(shell?.status).toBe(200);const html=await shell!.text();expect(html).not.toContain(ticket);expect(html).not.toContain("generation");
  expect((await f.command(url+"redeem",{ticket},{Origin:"https://evil.example"}))?.status).toBe(403);
  const results=await Promise.all([f.command(url+"redeem",{ticket}),f.command(url+"redeem",{ticket})]);expect(results.map(r=>r!.status).sort()).toEqual([200,410]);
  const success=results.find(r=>r!.status===200)!;const meta=await success!.json();expect(meta).not.toHaveProperty("token");
  const cookies=success!.headers.get("set-cookie")!;expect(cookies).toContain("HttpOnly");expect(cookies).toContain("Secure");expect(cookies).toContain("SameSite=Strict");expect(cookies).toContain(`Path=${link.pathname}`);
  expect((await f.web.handle(new Request(url+"state")))?.status).toBe(401);
  expect((await f.web.handle(new Request(url+"image",{headers:{Cookie:cookies.split(";")[0]!}})))?.headers.get("cache-control")).toContain("no-store");
 }finally{await f.close();}
});
test("remote SMS actions require cookie CSRF and exact generation and are never automatically replayed",async()=>{
 const f=await fixture(),signal=new AbortController();let sends=0,codes:string[]=[];
 try{
  await f.controller.onChallenge("main")({kind:"device",phone:"***0000"},{...defaults,sendSmsCode:async()=>{sends++;},submitSmsCode:async code=>{codes.push(code);}},signal.signal);
  const g=await f.redeem(),payload={generation:g.state.generation,action:"sendSmsCode"};
  expect((await f.command(g.url+"action",payload,{Cookie:g.cookie}))?.status).toBe(403);
  expect((await f.command(g.url+"action",payload,{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf,Origin:"https://evil.example"}))?.status).toBe(401);
  expect((await f.command(g.url+"action",{...payload,generation:"stale"},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(409);
  expect(sends).toBe(0);
  expect((await f.command(g.url+"action",payload,{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(200);
  expect((await f.command(g.url+"action",payload,{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(409);expect(sends).toBe(1);
  expect((await f.command(g.url+"action",{generation:g.state.generation,action:"submitSmsCode",code:"123456"},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(200);expect(codes).toEqual(["123456"]);
 }finally{await f.close();}
});
test("one redeemed attempt follows challenge transitions while stale actions, new links and completion revoke access",async()=>{
 const f=await fixture(),first=new AbortController(),second=new AbortController(),attemptId="12345678-1234-1234-1234-123456789abc";let resumes=0;
 try{
  await f.controller.onChallenge("main")({kind:"qrcode",attemptId,image:Uint8Array.of(1)},defaults,first.signal);
  const g=await f.redeem();first.abort("icqq-login-replaced");
  expect((await(await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))!.json()).state).toBe("transitioning");
  await f.controller.onChallenge("main")({kind:"auth",attemptId,url:"https://accounts.qq.com/login/attack",device:{guid:"fixture"}},{...defaults,resumeAuth:async()=>{resumes++;second.abort("icqq-login-complete");}},second.signal);
  const current=await(await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))!.json();expect(current.kind).toBe("auth");expect(current.device).toEqual({guid:"fixture"});expect(current.generation).not.toBe(g.state.generation);
  expect((await f.command(g.url+"action",{action:"resumeAuth",generation:g.state.generation},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(409);expect(resumes).toBe(0);
  const result=await f.command(g.url+"action",{action:"resumeAuth",generation:current.generation},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf});expect(result?.status).toBe(200);expect(await result!.json()).toMatchObject({state:"complete",accepted:true});expect(resumes).toBe(1);
  expect((await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))?.status).toBe(410);
 }finally{await f.close();}
 const other=await fixture(),s=new AbortController();try{await other.controller.onChallenge("main")({kind:"device"},defaults,s.signal);const g=await other.redeem();await other.issue();expect((await other.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))?.status).toBe(410);}finally{await other.close();}
});
test("cancel and expiry revoke links and bounded input rejects untrusted verification URLs",async()=>{
 const f=await fixture(),s=new AbortController();let cancellations=0;
 try{
  await f.controller.onChallenge("main")({kind:"device",url:"javascript:alert(1)"},{...defaults,cancelLogin:async()=>{cancellations++;s.abort("icqq-login-cancelled");}},s.signal);
  const g=await f.redeem();expect(g.state.url).toBeUndefined();
  const result=await f.command(g.url+"action",{action:"cancelLogin",generation:g.state.generation},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf});expect(await result!.json()).toMatchObject({state:"cancelled"});expect(cancellations).toBe(1);
  expect((await f.web.handle(new Request(g.url+"image",{headers:{Cookie:g.cookie}})))?.status).toBe(410);
 }finally{await f.close();}
 const expired=await fixture(),s2=new AbortController();try{await expired.controller.onChallenge("main")({kind:"device",expiresAt:expired.now()+30000},defaults,s2.signal);const g=await expired.redeem();expired.advance(30001);expect((await expired.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))?.status).toBe(410);}finally{await expired.close();}
 for(const value of ["http://public.example/","https://example.com/path","https://u:p@example.com/","https://example.com/?secret=1"])expect(icqqLoginPublicBase(value)).toBeUndefined();
 for(const value of ["javascript:alert(1)","https://accounts.qq.com.evil.example/","https://qq.com@evil.example/","file:///etc/passwd","https://accounts.qq.com:8443/"])expect(icqqVerificationUrl(value)).toBeUndefined();
});
test("oversized bodies, rate exhaustion and authorization loss cannot reach an SDK action",async()=>{
 const f=await fixture(),s=new AbortController();let sends=0;
 try{
  await f.controller.onChallenge("main")({kind:"device"},{...defaults,sendSmsCode:async()=>{sends++;}},s.signal);
  const g=await f.redeem();
  const oversized=await f.command(g.url+"action",{generation:g.state.generation,action:"sendSmsCode",code:"x".repeat(9000)},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf});expect(oversized?.status).toBe(400);expect(sends).toBe(0);
  const statuses=[];for(let i=0;i<11;i++)statuses.push((await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))?.status);
  expect(statuses).toContain(429);expect(sends).toBe(0);
  f.advance(1100);s.abort("icqq-login-failed");
  expect(await(await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))!.json()).toMatchObject({state:"failed"});
  expect((await f.command(g.url+"action",{generation:g.state.generation,action:"sendSmsCode"},{Cookie:g.cookie,"X-Lotus-CSRF":g.state.csrf}))?.status).toBe(410);expect(sends).toBe(0);
 }finally{await f.close();}
});

test("redeemed browser session follows each bounded challenge beyond the first window and offers QQ verification QR",async()=>{
 const f=await fixture(),first=new AbortController(),second=new AbortController(),attemptId="12345678-1234-1234-1234-123456789abc";let resumes=0;
 try{
  await f.controller.onChallenge("main")({kind:"slider",attemptId,expiresAt:f.now()+300000},defaults,first.signal);
  const g=await f.redeem();f.advance(299000);first.abort("icqq-login-replaced");
  await f.controller.onChallenge("main")({kind:"device",attemptId,expiresAt:f.now()+300000,url:"https://accounts.qq.com/safe/verify?fixture=1"},{...defaults,resumeAuth:async()=>{resumes++;}},second.signal);
  f.advance(2000);
  const result=await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})),state=await result!.json();
  expect(result?.status).toBe(200);expect(state.kind).toBe("device");expect(state.availableActions).toContain("resumeAuth");
  expect(state.expiresAt).toBe(600000);expect(result?.headers.get("set-cookie")).toContain("Max-Age=298");
  expect((await f.web.handle(new Request(g.url+"verification-qr")))?.status).toBe(401);
  const qr=await f.web.handle(new Request(g.url+"verification-qr",{headers:{Cookie:g.cookie}}));
  expect(qr?.status).toBe(200);expect(qr?.headers.get("content-type")).toBe("image/svg+xml");expect(await qr!.text()).toContain("<svg");expect(resumes).toBe(0);
  expect((await f.command(g.url+"action",{generation:state.generation,action:"resumeAuth"},{Cookie:g.cookie,"X-Lotus-CSRF":state.csrf}))?.status).toBe(200);expect(resumes).toBe(1);
  f.advance(298000);expect((await f.web.handle(new Request(g.url+"state",{headers:{Cookie:g.cookie}})))?.status).toBe(410);
 }finally{await f.close();}
});
