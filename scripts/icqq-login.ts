import { lstat, realpath, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

const actions = new Set(["confirmQrCode", "sendSmsCode", "submitSmsCode", "submitSlider"]);
const instances = /^[a-z][a-z0-9-]{0,47}$/u;
const uuid = /^[a-f0-9-]{36}$/u;
async function privateFile(path: string) {
 const info = await lstat(path);
 if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) || info.size > 8192 || await realpath(path) !== path) throw new Error("icqq-login-private-file");
 return JSON.parse(await readFile(path,"utf8")) as Record<string,unknown>;
}
export interface LoginCliOptions {
 root: string;
 args: readonly string[];
 output: (text: string) => void;
 input?: () => Promise<string>;
 request?: typeof fetch;
}
/** Local operator helper; no login, challenge or write action is initiated without explicit selection. */
export async function runIcqqLogin(options: LoginCliOptions) {
 const args = new Map<string,string>();
 for (const value of options.args) {
  const match=/^--(instance|action|url|input-file)=(.+)$/u.exec(value);
  if (!match || args.has(match[1]!)) throw new Error("icqq-login-arguments");
  args.set(match[1]!,match[2]!);
 }
 const instance=args.get("instance"); const action=args.get("action");
 if (!instance || !instances.test(instance) || (action!==undefined && !actions.has(action))) throw new Error("icqq-login-arguments");
 const base=resolve(options.root,"data/icqq/login");
 const baseInfo=await lstat(base);
 if(!baseInfo.isDirectory() || baseInfo.isSymbolicLink() || (baseInfo.mode & 0o077) || await realpath(base)!==base)throw new Error("icqq-login-private-path");
 const candidates=[];
 for(const name of await readdir(base)){
  if(!uuid.test(name))continue;
  const directory=join(base,name);const info=await lstat(directory);
  if(!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || await realpath(directory)!==directory)continue;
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
   input=JSON.parse(text) as Record<string,unknown>;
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
