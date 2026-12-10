import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, stat, rm, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createIcqqLoginController } from "../lib/adapters/icqq-login-control.ts";
const path = "http://localhost/panel/api/adapters/icqq/login/main";
const noop = async () => {};
const actions = { submitSlider: noop, sendSmsCode: noop, submitSmsCode: noop, confirmQrCode: noop };

test("private challenge only available with operator auth, files600, exact action and replay isolation", async () => {
 const root = await mkdtemp(join(tmpdir(),"icqq-login-")); const controller=createIcqqLoginController(root);const signal=new AbortController();
 let confirmations=0;
 try {
  await controller.onChallenge("main")({kind:"qrcode",image:new Uint8Array([1,2,3])},{...actions,confirmQrCode:async()=>{confirmations++;}},signal.signal);
  expect((await controller.handle(new Request(path),()=>false))?.status).toBe(401);
  const meta=await (await controller.handle(new Request(path),()=>true))!.json();
  const dirs=await readdir(join(root,"data/icqq/login"));expect(dirs).toHaveLength(1);
  expect((await stat(join(root,"data/icqq/login",dirs[0]!,"challenge.json"))).mode & 0o777).toBe(0o600);
  expect((await readFile(join(root,"data/icqq/login",dirs[0]!,"qr.png"))).length).toBe(3);
  expect((await controller.handle(new Request(path+"/image"),()=>true))?.headers.get("cache-control")).toBe("no-store");
  const post=(data:unknown)=>controller.handle(new Request(path,{method:"POST",body:JSON.stringify(data)}),()=>true);
  expect((await post({...meta,action:"confirmQrCode"}))?.status).toBe(400); // Metadata isn't an accepted action body.
  const payload={generation:meta.generation,token:meta.token,action:"confirmQrCode"};
  expect((await post({...payload,token:"x".repeat(64)}))?.status).toBe(409);
  expect((await post(payload))?.status).toBe(200);expect(confirmations).toBe(1);
  expect((await post(payload))?.status).toBe(409);
  await controller.onChallenge("main")({kind:"device"},actions,signal.signal);
  expect((await post(payload))?.status).toBe(409);
  signal.abort();await controller.close();
  expect(await readdir(join(root,"data/icqq/login"))).toEqual([]);
 } finally {await controller.close();await rm(root,{recursive:true,force:true});}
});

test("bounded actions reject wrong kind, overlap, malformed and stale cancelled sessions", async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-login-"));const c=createIcqqLoginController(root);const s=new AbortController();
 let finish:()=>void=()=>{};let sends=0;
 try{
 await c.onChallenge("main")({kind:"device"},{...actions,sendSmsCode:async()=>{sends++;await new Promise<void>(r=>{finish=r;});}},s.signal);
 const meta=await(await c.handle(new Request(path),()=>true))!.json();
 const post=(action:string,extra={})=>c.handle(new Request(path,{method:"POST",body:JSON.stringify({generation:meta.generation,token:meta.token,action,...extra})}),()=>true);
 expect((await post("confirmQrCode"))?.status).toBe(400);
 expect((await c.handle(new Request(path,{method:"POST",body:"x".repeat(9000)}),()=>true))?.status).toBe(400);
 const first=post("sendSmsCode");while(!sends)await new Promise(r=>setTimeout(r,1));
 expect((await post("submitSmsCode",{code:"123456"}))?.status).toBe(409);
 s.abort();finish();expect((await first)?.status).toBe(409);
 expect((await c.handle(new Request(path),()=>true))?.status).toBe(404);
 }finally{await c.close();await rm(root,{recursive:true,force:true});}
});

test("challenge persistence refuses symlinked private roots and invalid instance names",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-login-"));const outside=await mkdtemp(join(tmpdir(),"icqq-outside-"));const c=createIcqqLoginController(root);
 try{expect(()=>c.onChallenge("../oops")).toThrow();await symlink(outside,join(root,"data"));
 await expect(c.onChallenge("main")({kind:"device"},actions,new AbortController().signal)).rejects.toThrow("icqq-login-private-path");
 expect(await readdir(outside)).toEqual([]);
 }finally{await c.close();await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});

test("local token requires exact instance and stops authorizing on cancellation",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-login-"));const c=createIcqqLoginController(root);const s=new AbortController();
 try{
 await c.onChallenge("main")({kind:"device"},actions,s.signal);
 const meta=await(await c.handle(new Request(path),()=>true))!.json();
 const req=(url=path,token=meta.token)=>new Request(url,{headers:{"X-Lotus-Icqq-Login-Token":token}});
 expect(c.authorizeLocal(req())).toBe(true);
 expect(c.authorizeLocal(req(path.replace("main","other")))).toBe(false);
 expect(c.authorizeLocal(req(path,"0".repeat(64)))).toBe(false);
 s.abort();expect(c.authorizeLocal(req())).toBe(false);
 }finally{await c.close();await rm(root,{recursive:true,force:true});}
});
