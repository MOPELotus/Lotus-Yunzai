import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "node:crypto";
import { runIcqqLogin } from "../scripts/icqq-login.ts";
import { copyHost, disableMemberPrewarm } from "./host-fixture.ts";
import { webhookKeys } from "../adapters/qqbot/webhook.ts";

test("isolated full host boots optional QQBot, verifies Webhook and sends actual command output through fake platform",async()=>{
  const root=await mkdtemp(join(tmpdir(),"lotus-host-optional-"));
  let host:Bun.Subprocess|undefined; let output="";let errors="";
  try{
    await copyHost(root);disableMemberPrewarm(root);
    await mkdir(join(root,"adapters/qqbot"),{recursive:true});
    for(const name of ["outgoing.ts","index.ts","protocol.ts","protocol-values.ts","notices.ts","host.ts","gateway.ts","api.ts","rich-content.ts","rendered-attachments.ts","webhook.ts","members.ts","scope-operations.ts","group-operations.ts","guild-operations.ts","guild-mute-grants.ts","guild-discovery.ts","moderation-grants.ts","package.json"])
      await cp(new URL("../adapters/qqbot/"+name,import.meta.url),join(root,"adapters/qqbot",name));
    await mkdir(join(root,"config/optional-protocols"),{recursive:true});
    await writeFile(join(root,"config/optional-protocols/qqbot.yaml"),JSON.stringify({enable:true,instances:{fixture:{appId:"123",appSecret:"fixture-only-secret",transport:"webhook"}}}));
    await writeFile(join(root,"mock-platform.ts"),`
      import {appendFile} from 'node:fs/promises';
      globalThis.fetch=async(input,init)=>{
        const url=String(input);
        if(url.includes('getAppAccessToken'))return Response.json({access_token:'fixture-access-token',expires_in:7200});
        if(url.startsWith('https://api.sgroup.qq.com/v2/groups/') || url.startsWith('https://api.bot.qq.com/v2/groups/')){
          await appendFile(${JSON.stringify(join(root,"outbound.jsonl"))},JSON.stringify(JSON.parse(String(init?.body)))+'\\n');
          return Response.json({id:'fixture-provider-id'});
        }
        throw new Error('non-fixture-network-disabled');
      };
    `);
    host=Bun.spawn([process.execPath,"--preload","./mock-platform.ts","app.ts"],{cwd:root,stdin:"pipe",stdout:"pipe",stderr:"pipe",
      env:{PATH:process.env.PATH,LOTUS_HTTP_PORT:"0",LOTUS_LISTEN_HOST:"127.0.0.1"}});
    const read=async(stream:ReadableStream<Uint8Array>,append:(s:string)=>void)=>{for await(const chunk of stream)append(new TextDecoder().decode(chunk));};
    const stdout=read(host.stdout as ReadableStream<Uint8Array>,s=>output+=s);
    const stderr=read(host.stderr as ReadableStream<Uint8Array>,s=>errors+=s);
    for(let i=0;i<250&&!output.includes("Lotus-Yunzai 已启动。");i++){
      if(host.exitCode!==null)throw new Error(`fixture-host-exited: ${output.slice(-1800)} ${errors.slice(-1800)}`);
      await Bun.sleep(20);
    }
    expect(output).toContain("Lotus-Yunzai 已启动。");
    const endpoint=output.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0];expect(endpoint).toBeDefined();
    const raw=JSON.stringify({op:0,t:"GROUP_AT_MESSAGE_CREATE",d:{id:"fixture-incoming",timestamp:new Date().toISOString(),group_openid:"fixture-group",author:{member_openid:"fixture-user"},content:"#帮助"}});
    const timestamp=String(Math.floor(Date.now()/1000));
    const signature=sign(null,Buffer.from(timestamp+raw),webhookKeys("fixture-only-secret").privateKey).toString("hex");
    const response=await fetch(endpoint+"/adapters/qqbot/fixture/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":"123","x-signature-timestamp":timestamp,"x-signature-ed25519":signature}});
    expect(response.status).toBe(200);
    let outbound="";
    for(let i=0;i<100&&!outbound;i++){outbound=await readFile(join(root,"outbound.jsonl"),"utf8").catch(()=>"");if(!outbound)await Bun.sleep(10);}
    expect(outbound).toContain("www.lotusshared.cn/yunzai/");
    expect(outbound).not.toContain("fixture-only-secret");
    expect((await fetch(endpoint+"/panel/api/adapters/icqq/login/test")).status).toBe(401);
    host.kill("SIGTERM");
    await Promise.race([host.exited,Bun.sleep(5000).then(()=>{if(host?.exitCode===null)host.kill("SIGKILL");})]);
    await Promise.all([stdout,stderr]);
    expect(output+errors).not.toContain("fixture-only-secret");
  }finally{if(host?.exitCode===null){host.kill("SIGKILL");await host.exited;}await rm(root,{recursive:true,force:true});}
},15000);

test("isolated full host starts synthetic ICQQ login, receives native event and returns through common QQ command pipeline",async()=>{
  const root=await mkdtemp(join(tmpdir(),"lotus-host-icqq-"));let host:Bun.Subprocess|undefined;let output="";let errors="";
  try{
    await copyHost(root);disableMemberPrewarm(root);
    const adapter=join(root,"adapters/icqq");await mkdir(adapter,{recursive:true});
    await cp(new URL("../adapters/icqq/src",import.meta.url),join(adapter,"src"),{recursive:true});
    await writeFile(join(adapter,"package.json"),JSON.stringify({name:"@lotus-yunzai/adapter-icqq",type:"module"}));
    const fake=join(adapter,"node_modules/@icqqjs/icqq");await mkdir(fake,{recursive:true});
    await writeFile(join(fake,"package.json"),JSON.stringify({name:"@icqqjs/icqq",version:"1.14.0",type:"module",main:"index.js"}));
    await writeFile(join(fake,"index.js"),`
      import {EventEmitter} from 'node:events';import {appendFile} from 'node:fs/promises';
      export class Converter {text(){} image(){} face(){}}
      class Client extends EventEmitter{
        uin=0;online=false;nickname='fixture';
        isOnline(){return this.online;}
        async login(account){this.uin=account;this.emit('system.login.qrcode',Buffer.from([137,80,78,71]));}
        async qrcodeLogin(){const account=this.uin;this.online=true;this.emit('system.online');
          setTimeout(()=>{if(this.online)this.emit('message',{self_id:account,user_id:50002,message_id:'opaque-sdk-incoming',message_type:'private',sub_type:'friend',
            sender:{user_id:50002,nickname:'fixture-user'},message:[{type:'text',text:'#帮助'}],raw_message:'#帮助',time:Math.floor(Date.now()/1000),seq:1,rand:2});
            if(this.online)this.emit('request',{self_id:account,post_type:'request',request_type:'friend',sub_type:'add',user_id:50003,flag:'fixture-request-flag',comment:'fixture'});},150);
        }
        terminate(){this.online=false;}
        getFriendList(){return new Map([[50002,{user_id:50002,nickname:'fixture-user'}]]);}
        getGroupList(){return new Map();}
        async setFriendAddRequest(flag,approve,remark){await appendFile(${JSON.stringify(join(root,"icqq-approved.jsonl"))},JSON.stringify({flag,approve})+'\\n');return true;}
        async getGroupInfo(){return {};}
        async getGroupMemberInfo(){return {};}
        pickFriend(){return {sendMsg:async parts=>{await appendFile(${JSON.stringify(join(root,"icqq-outbound.jsonl"))},JSON.stringify(parts)+'\\n');return {message_id:'opaque-sdk-receipt'};}};}
        pickGroup(){throw new Error('unexpected-group-send');}
      }
      export const createClient=()=>new Client();
    `);
    await mkdir(join(root,"config/optional-protocols"),{recursive:true});
    await writeFile(join(root,"config/optional-protocols/icqq.yaml"),JSON.stringify({enable:true,instances:{fixture:{account:"50001",loginTimeoutMs:5000}}}));
    await writeFile(join(root,"config/other.yaml"),"autoFriend: 1\n");
    await writeFile(join(root,"disable-network.ts"),"globalThis.fetch=async()=>{throw new Error('fixture-network-disabled');};\n");
    host=Bun.spawn([process.execPath,"--preload","./disable-network.ts","app.ts"],{cwd:root,stdin:"pipe",stdout:"pipe",stderr:"pipe",
      env:{PATH:process.env.PATH,LOTUS_HTTP_PORT:"0",LOTUS_LISTEN_HOST:"127.0.0.1"}});
    const read=async(stream:ReadableStream<Uint8Array>,append:(s:string)=>void)=>{for await(const chunk of stream)append(new TextDecoder().decode(chunk));};
    const stdout=read(host.stdout as ReadableStream<Uint8Array>,s=>output+=s);const stderr=read(host.stderr as ReadableStream<Uint8Array>,s=>errors+=s);
    for(let i=0;i<200;i++){
      const challenges=await readdir(join(root,"data/icqq/login")).catch(()=>[]);
      if(output.includes("Lotus-Yunzai 已启动。") && challenges.length)break;
      if(host.exitCode!==null)throw new Error(`fixture-icqq-challenge-exited: ${errors.slice(-1500)}`);
      await Bun.sleep(20);
    }
    const endpoint=output.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0];expect(endpoint).toBeDefined();
    const loginOutput:string[]=[];
    await runIcqqLogin({root,args:["--instance=fixture",`--url=${endpoint}`],output:line=>loginOutput.push(line)});
    expect(loginOutput.join("")).toContain('"kind":"qrcode"');
    expect(loginOutput.join("")).not.toContain('"token"');
    expect(await readFile(join(root,"icqq-outbound.jsonl"),"utf8").catch(()=>"")).toBe("");
    await runIcqqLogin({root,args:["--instance=fixture",`--url=${endpoint}`,"--action=confirmQrCode"],output:line=>loginOutput.push(line)});
    let outbound="";
    for(let i=0;i<300&&!outbound;i++){
      if(host.exitCode!==null)throw new Error(`fixture-icqq-host-exited: ${output.slice(-1500)} ${errors.slice(-1500)}`);
      outbound=await readFile(join(root,"icqq-outbound.jsonl"),"utf8").catch(()=>"");if(!outbound)await Bun.sleep(20);
    }
    expect(output).toContain("Lotus-Yunzai 已启动。");
    expect(outbound).toContain("www.lotusshared.cn/yunzai/");
    expect(errors).not.toContain("阶段：login");
    let approved=""; for(let i=0;i<400&&!approved;i++){approved=await readFile(join(root,"icqq-approved.jsonl"),"utf8").catch(()=>"");if(!approved)await Bun.sleep(10);}
    expect(approved).toContain('"approve":true');
    host.kill("SIGTERM");await Promise.race([host.exited,Bun.sleep(5000).then(()=>{if(host?.exitCode===null)host.kill("SIGKILL");})]);
    await Promise.all([stdout,stderr]);
  }finally{if(host?.exitCode===null){host.kill("SIGKILL");await host.exited;}await rm(root,{recursive:true,force:true});}
},15000);
