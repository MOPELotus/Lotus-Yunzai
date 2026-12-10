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
test("CLI rejects symlinked input file before submitting an action",async()=>{
 const root=await mkdtemp(join(tmpdir(),"icqq-cli-"));const c=createIcqqLoginController(root);const s=new AbortController();
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{const req=new Request(input,init);return(await c.handle(req,()=>c.authorizeLocal(req)))!;}) as typeof fetch;
 try{
 await c.onChallenge("main")({kind:"slider"},actions,s.signal);
 await writeFile(join(root,"input.json"),'{"ticket":"private"}',{mode:0o600});await symlink(join(root,"input.json"),join(root,"alias.json"));
 await expect(runIcqqLogin({root,args:["--instance=main","--action=submitSlider","--input-file="+join(root,"alias.json")],output:()=>{},request})).rejects.toThrow("icqq-login-private-file");
 }finally{await c.close();await rm(root,{force:true,recursive:true});}
});
