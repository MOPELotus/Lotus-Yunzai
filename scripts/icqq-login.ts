import { lstat, realpath, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { hasPublicMode, samePath } from "../lib/private-path.ts";
import { parseSliderResult } from "../web/icqq-login/slider-result.js";
import { openIcqqLoginBrowser } from "../lib/adapters/icqq-login-browser.ts";

const actions = new Set(["confirmQrCode", "sendSmsCode", "submitSmsCode", "submitSlider", "resumeAuth", "cancelLogin", "webLink"]);
const instances = /^[a-z][a-z0-9-]{0,47}$/u;
const uuid = /^[a-f0-9-]{36}$/u;
async function privateFile(path: string) {
 const info = await lstat(path);
 if (!info.isFile() || info.isSymbolicLink() || hasPublicMode(info) || info.size > 8192 || !samePath(await realpath(path), path)) throw new Error("icqq-login-private-file");
 return JSON.parse(await readFile(path,"utf8")) as Record<string,unknown>;
}
export interface LoginCliOptions {
 root: string;
 args: readonly string[];
 output: (text: string) => void;
 input?: () => Promise<string>;
 request?: typeof fetch;
 openBrowser?: typeof openIcqqLoginBrowser;
}
/** Local operator helper; no login, challenge or write action is initiated without explicit selection. */
export async function runIcqqLogin(options: LoginCliOptions) {
 const args = new Map<string,string>();
 for (const value of options.args) {
  if(value==="--open"){
   if(args.has("open"))throw new Error("icqq-login-arguments");
   args.set("open","true");continue;
  }
  const match=/^--(instance|action|url|input-file|public-url)=(.+)$/u.exec(value);
  if (!match || args.has(match[1]!)) throw new Error("icqq-login-arguments");
  args.set(match[1]!,match[2]!);
 }
 const instance=args.get("instance"); const action=args.get("action");
 if (!instance || !instances.test(instance) || (action!==undefined && !actions.has(action))) throw new Error("icqq-login-arguments");
 if(args.has("public-url")&&action!=="webLink")throw new Error("icqq-login-arguments");
 if(args.has("open")&&action!=="webLink")throw new Error("icqq-login-arguments");
 const base=resolve(options.root,"data/icqq/login");
 const baseInfo=await lstat(base);
 if(!baseInfo.isDirectory() || baseInfo.isSymbolicLink() || hasPublicMode(baseInfo) || !samePath(await realpath(base),base))throw new Error("icqq-login-private-path");
 const candidates=[];
 for(const name of await readdir(base)){
  if(!uuid.test(name))continue;
  const directory=join(base,name);const info=await lstat(directory);
  if(!info.isDirectory() || info.isSymbolicLink() || hasPublicMode(info) || !samePath(await realpath(directory),directory))continue;
  const value=await privateFile(join(directory,"challenge.json")).catch(()=>undefined);
  if(value?.instance===instance && value.generation===name && typeof value.token==="string" && /^[a-f0-9]{64}$/u.test(value.token)) candidates.push({value,directory,mtime:info.mtimeMs});
 }
 candidates.sort((a,b)=>b.mtime-a.mtime);
 const selected=candidates[0];if(!selected)throw new Error("icqq-login-no-challenge");
 const {value,directory}=selected;
 const origin=new URL(args.get("url")??"http://127.0.0.1:2536");
 if(!["http:","https:"].includes(origin.protocol) || !["127.0.0.1","[::1]","localhost"].includes(origin.hostname) || origin.username || origin.password || origin.pathname!=="/" || origin.search || origin.hash)throw new Error("icqq-login-local-url");
 const endpoint=new URL(`/panel/api/adapters/icqq/login/${instance}`,origin);
 const request=options.request??fetch;
 const headers={"X-Lotus-Icqq-Login-Token":value.token as string};
 const current=await request(endpoint,{headers,redirect:"error",signal:AbortSignal.timeout(10_000)});
 if(!current.ok)throw new Error(`icqq-login-http:${current.status}`);
 const meta=await current.json() as Record<string,unknown>;
 if(meta.generation!==value.generation)throw new Error("icqq-login-stale");
 if(action==="webLink"){
  const publicUrl=args.get("public-url");
  if(publicUrl){const u=URL.parse(publicUrl);if(!u||u.username||u.password||u.pathname!=="/"||u.search||u.hash||u.protocol!=="https:"&&!(u.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(u.hostname)))throw new Error("icqq-login-public-url");}
  const issued=await request(new URL(endpoint.href+"/web-link"),{method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify(publicUrl?{publicUrl}:{}),redirect:"error",signal:AbortSignal.timeout(10_000)});
  if(!issued.ok)throw new Error(`icqq-login-http:${issued.status}`);
  const result=await issued.json() as Record<string,unknown>;const link=typeof result.url==="string"?URL.parse(result.url):null;
  if(!link||link.username||link.password||link.search||!/^\/icqq-login\/[a-f0-9]{32}\/$/u.test(link.pathname)||!/^#ticket=[A-Za-z0-9_-]{43}$/u.test(link.hash)||link.protocol!=="https:"&&!(link.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(link.hostname)))throw new Error("icqq-login-invalid-link");
  if(publicUrl&&link.origin!==new URL(publicUrl).origin)throw new Error("icqq-login-invalid-link");
  if(args.has("open")){
   await (options.openBrowser??openIcqqLoginBrowser)(link.href,resolve(options.root,"data/icqq/browser"));
   options.output(JSON.stringify({instance,opened:true,expiresAt:result.expiresAt}));return;
  }
  options.output(JSON.stringify({instance,url:link.href,expiresAt:result.expiresAt}));return;
 }
 if(!action){
  options.output(JSON.stringify({instance,generation:value.generation,kind:meta.kind,url:meta.url,phone:meta.phone,
   ...(meta.hasImage?{qrPath:join(directory,"qr.png")}:{})}));return;
 }
 let input:Record<string,unknown>={};
 if(action==="submitSmsCode" || action==="submitSlider"){
  const inputPath=args.get("input-file");
  if(inputPath)input=await privateFile(resolve(inputPath));
  else {
   if(!options.input)throw new Error("icqq-login-input-required");
   const text=await options.input();if(Buffer.byteLength(text)>8192)throw new Error("icqq-login-input-size");
   try { input=action==="submitSlider" ? parseSliderResult(text) : JSON.parse(text) as Record<string,unknown>; }
   catch { throw new Error("icqq-login-input"); }
  }
  if(!input || typeof input!=="object" || Array.isArray(input) || Object.keys(input).some(key=>!["code","ticket","randstr","sid"].includes(key)))throw new Error("icqq-login-input");
 }
 const result=await request(endpoint,{method:"POST",headers:{...headers,"Content-Type":"application/json"},redirect:"error",signal:AbortSignal.timeout(30_000),
  body:JSON.stringify({...input,generation:value.generation,token:value.token,action})});
 if(!result.ok)throw new Error(`icqq-login-http:${result.status}`);
 options.output(JSON.stringify({instance,action,accepted:true}));
}
async function hiddenInput(){
 process.stderr.write("input-json> ");
 const hidden=new Writable({write(_chunk,_encoding,done){done();}});
 const reader=createInterface({input:process.stdin,output:hidden,terminal:!!process.stdin.isTTY});
 try{return await reader.question("");}finally{reader.close();process.stderr.write("\n");}
}
if(import.meta.main){
 try{await runIcqqLogin({root:fileURLToPath(new URL("../",import.meta.url)),args:process.argv.slice(2),output:console.log,input:hiddenInput});}
 catch(error){console.error(error instanceof Error && /^icqq-login-[a-z-]+(?::\d+)?$/u.test(error.message)?error.message:"icqq-login-failed");process.exitCode=1;}
}
