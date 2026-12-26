import {expect,test} from "bun:test";
import {mkdtemp,rm,writeFile,symlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createIcqqLoginController} from "../lib/adapters/icqq-login-control.ts";
import {runIcqqLogin} from "../scripts/icqq-login.ts";
const actions={submitSlider:async()=>{},sendSmsCode:async()=>{},submitSmsCode:async(_code:string)=>{},confirmQrCode:async()=>{}};
test("local CLI displays status and submits explicit hidden/file input without logging token",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-cli-"));const c=createIcqqLoginController(root);const s=new AbortController();const output:string[]=[];let code="";
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 try{
 await c.onChallenge("main")({kind:"device",phone:"***84"},{...actions,submitSmsCode:async(value)=>{code=value;}},s.signal);
 await runIcqqLogin({root,args:["--instance=main"],output:text=>output.push(text),request});
 expect(output.join()).not.toContain("token");expect(JSON.parse(output[0]!).kind).toBe("device");
 await expect(runIcqqLogin({root,args:["--instance=main","--url=http://remote.invalid"],output:()=>{},request})).rejects.toThrow("icqq-login-local-url");
 await runIcqqLogin({root,args:["--instance=main","--action=submitSmsCode"],input:async()=>'{"code":"123456"}',output:text=>output.push(text),request});
 expect(code).toBe("123456");expect(output.join()).not.toContain("123456");expect(output.join()).not.toContain("token");
 }finally{await c.close();await rm(root,{force:true,recursive:true});}
});
test.skipIf(process.platform === "win32")("CLI rejects symlinked input file before submitting an action",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-cli-"));const c=createIcqqLoginController(root);const s=new AbortController();
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 try{
 await c.onChallenge("main")({kind:"slider"},actions,s.signal);
 await writeFile(join(root,"input.json"),'{"ticket":"private"}',{mode:0o600});await symlink(join(root,"input.json"),join(root,"alias.json"));
 await expect(runIcqqLogin({root,args:["--instance=main","--action=submitSlider","--input-file="+join(root,"alias.json")],output:()=>{},request})).rejects.toThrow("icqq-login-private-file");
 }finally{await c.close();await rm(root,{force:true,recursive:true});}
});
test("CLI issues an origin-bound single-use remote link with local challenge authorization",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-cli-web-")),c=createIcqqLoginController(root),s=new AbortController(),life=new AbortController(),output:string[]=[];
 const {createIcqqLoginWeb}=await import("../lib/adapters/icqq-login-web.ts");
 const web=createIcqqLoginWeb(c,{signal:life.signal,publicBase:()=>undefined});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await web.issue(req,()=>c.authorizeLocal(req))??await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 try{
 await c.onChallenge("main")({kind:"slider"},actions,s.signal);
 await runIcqqLogin({root,args:["--instance=main","--action=webLink","--public-url=https://bot.example/"],output:text=>output.push(text),request});
 const link=new URL(JSON.parse(output[0]!).url);expect(link.origin).toBe("https://bot.example");expect(link.search).toBe("");expect(link.hash).toMatch(/^#ticket=[\w-]{43}$/u);
 expect(output.join()).not.toContain('"token"');
 await expect(runIcqqLogin({root,args:["--instance=main","--action=webLink","--public-url=http://remote.invalid/"],output:()=>{},request})).rejects.toThrow();
 }finally{web.close();await c.close();await rm(root,{force:true,recursive:true});}
});

test('CLI accepts a captured manual QQ slider callback without echoing its credentials',async()=>{
 const root=await mkdtemp(join(tmpdir(),'icqq-cli-callback-')),c=createIcqqLoginController(root),s=new AbortController();let submitted:unknown;
 const output:string[]=[];
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 try{
  await c.onChallenge('main')({kind:'slider'},{...actions,submitSlider:async(...values)=>{submitted=values;}},s.signal);
  await runIcqqLogin({root,args:['--instance=main','--action=submitSlider'],input:async()=>
   'jsbridge://onVerifyCAPTCHA?ticket=fixture-ticket&randstr=fixture-random&sid=fixture-sid',output:text=>output.push(text),request});
  expect(submitted).toEqual(['fixture-ticket','fixture-random','fixture-sid']);
  expect(output.join()).not.toContain('fixture-ticket');expect(output.join()).not.toContain('fixture-random');expect(output.join()).toContain('"accepted":true');
 }finally{await c.close();await rm(root,{recursive:true,force:true});}
});

test('CLI --open issues the one-use link to an isolated Android browser without printing its ticket',async()=>{
 const root=await mkdtemp(join(tmpdir(),'icqq-cli-open-')),c=createIcqqLoginController(root),s=new AbortController(),life=new AbortController(),output:string[]=[];
 const {createIcqqLoginWeb}=await import('../lib/adapters/icqq-login-web.ts');const web=createIcqqLoginWeb(c,{signal:life.signal,publicBase:()=>undefined});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await web.issue(req,()=>c.authorizeLocal(req))??await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 let opened:URL|undefined,profile='';
 try{
  await c.onChallenge('main')({kind:'slider'},actions,s.signal);
  await runIcqqLogin({root,args:['--instance=main','--action=webLink','--open','--public-url=https://bot.example/'],output:text=>output.push(text),request,
   openBrowser:async(url,directory)=>{opened=new URL(url);profile=directory;}});
  expect(opened?.origin).toBe('https://bot.example');expect(opened?.hash).toMatch(/^#ticket=[A-Za-z0-9_-]{43}$/u);
  expect(profile).toBe(join(root,'data/icqq/browser'));expect(JSON.parse(output[0]!).opened).toBe(true);
  expect(output.join()).not.toContain('ticket');expect(output.join()).not.toContain(opened!.hash.slice(8));
  await expect(runIcqqLogin({root,args:['--instance=main','--open'],output:()=>{},request})).rejects.toThrow('icqq-login-arguments');
 }finally{web.close();await c.close();await rm(root,{recursive:true,force:true});}
});
