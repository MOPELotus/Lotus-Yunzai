import {expect,test} from "bun:test";
import {cp,mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {sign} from "node:crypto";
import {copyHost,disableMemberPrewarm} from "./host-fixture.ts";
import {webhookKeys} from "../adapters/qqbot/webhook.ts";

/** Full isolated app path: plugin enablement -> scoped factory -> SDK grant -> durable task. */
test("isolated host confirms, persists, restores and cancels a native QQBot guild mute schedule without live writes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-host-guild-schedule-")),secret="synthetic-guild-schedule-secret",outbound=join(root,"outbound.jsonl"),requests=join(root,"requests.jsonl"),cron="0 0 0 1 1 *";
 let processHandle:Bun.Subprocess|undefined;const logs:{output:string;errors:string}[]=[];
 async function boot(){
  const log={output:"",errors:""};logs.push(log);
  const host=Bun.spawn([process.execPath,"--preload","./mock-platform.ts","app.ts"],{cwd:root,stdin:"pipe",stdout:"pipe",stderr:"pipe",env:{PATH:process.env.PATH,LOTUS_HTTP_PORT:"0",LOTUS_LISTEN_HOST:"127.0.0.1"}});processHandle=host;
  const read=async(stream:ReadableStream<Uint8Array>,append:(text:string)=>void)=>{for await(const chunk of stream)append(new TextDecoder().decode(chunk));};
  const readers=[read(host.stdout as ReadableStream<Uint8Array>,text=>log.output+=text),read(host.stderr as ReadableStream<Uint8Array>,text=>log.errors+=text)];
  for(let i=0;i<350&&!log.output.includes("Lotus-Yunzai 已启动。");i++){if(host.exitCode!==null)throw Error(`isolated-schedule-host-exited: ${log.output.slice(-2200)} ${log.errors.slice(-2200)}`);await Bun.sleep(20);}
  expect(log.output).toContain("Lotus-Yunzai 已启动。");const endpoint=log.output.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0];expect(endpoint).toBeDefined();
  return{host,log,endpoint:endpoint!,async stop(){if(host.exitCode===null)host.kill("SIGTERM");await Promise.race([host.exited,Bun.sleep(4000).then(()=>{if(host.exitCode===null)host.kill("SIGKILL");})]);await host.exited;await Promise.all(readers);}};
 }
 let sequence=0;
 async function lines(path:string){return(await readFile(path,"utf8").catch(()=>"")).split("\n").filter(Boolean).map(line=>JSON.parse(line) as Record<string,unknown>);}
 async function command(endpoint:string,text:string){
  const previous=(await lines(outbound)).length,raw=JSON.stringify({op:0,t:"AT_MESSAGE_CREATE",id:`event/${++sequence}`,d:{id:`message/${sequence}`,timestamp:new Date().toISOString(),guild_id:"guild-native",channel_id:"channel-native",author:{id:"operator-native"},content:text}}),timestamp=String(Math.floor(Date.now()/1000)),signature=sign(null,Buffer.from(timestamp+raw),webhookKeys(secret).privateKey).toString("hex");
  expect((await fetch(endpoint+"/adapters/qqbot/fixture/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":"123","x-signature-timestamp":timestamp,"x-signature-ed25519":signature}})).status).toBe(200);
  for(let i=0;i<600;i++){const sent=await lines(outbound);if(sent.length>previous)return String(sent.at(-1)!.content);if(processHandle?.exitCode!==null)throw Error("fixture-host-stopped-before-reply");await Bun.sleep(10);}
  throw Error(`isolated-schedule-command-no-reply: ${text}; stdout=${logs.at(-1)?.output.slice(-6500)}; stderr=${logs.at(-1)?.errors.slice(-2000)}; requests=${JSON.stringify(await lines(requests))}`);
 }
 const token=(reply:string)=>{const value=/#确认频道定时 ([a-f0-9]{12})/u.exec(reply)?.[1];expect(value).toBeDefined();return value!;};
 const jobs=async()=>{const directory=join(root,"data/qqbot-tasks"),files=(await readdir(directory).catch(()=>[])).filter(name=>name.endsWith(".json"));return Promise.all(files.map(async name=>({path:join(directory,name),data:JSON.parse(await readFile(join(directory,name),"utf8"))as Record<string,unknown>})));};
 try{
  await copyHost(root);disableMemberPrewarm(root);const adapter=join(root,"adapters/qqbot");await mkdir(adapter,{recursive:true});
  for(const name of await readdir(new URL("../adapters/qqbot/",import.meta.url)))if(name==="package.json"||name.endsWith(".ts")&&!name.endsWith(".test.ts"))await cp(new URL("../adapters/qqbot/"+name,import.meta.url),join(adapter,name));
  const group=join(root,"plugins/group");await mkdir(group,{recursive:true});await writeFile(join(group,"package.json"),JSON.stringify({name:"@lotus-yunzai/group",type:"module",lotusYunzai:{entry:"./index.ts"}}));await writeFile(join(group,"index.ts"),'export default {commands:{}};\n');
  await mkdir(join(root,"config/optional-protocols"),{recursive:true});await writeFile(join(root,"config/optional-protocols/qqbot.yaml"),JSON.stringify({enable:true,instances:{fixture:{appId:"123",appSecret:secret,transport:"webhook",guild:"public",guildDirect:true,members:true,proactive:["guild"],scopeOperations:["guild.self","guild.member","guild.mute-all"],operatorPrincipals:[{scene:"guild",actorId:"operator-native",conversationId:"channel-native",parentId:"guild-native",permissions:["host-maintenance"]}]}}}));
  await writeFile(join(root,"mock-platform.ts"),`
   import {appendFile} from 'node:fs/promises';
   globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input));if(url.pathname.includes('getAppAccessToken'))return Response.json({access_token:'synthetic-only-token',expires_in:7200});
    if(!['api.bot.qq.com','api.sgroup.qq.com'].includes(url.hostname))throw Error('non-fixture-network-disabled');
    const method=init?.method??'GET';await appendFile(${JSON.stringify(requests)},JSON.stringify({path:url.pathname,method})+'\\n');
    if(url.pathname==='/users/@me')return Response.json({id:'bot-native',username:'Synthetic Bot',bot:true});
    if(url.pathname.startsWith('/guilds/guild-native/members/')){const id=decodeURIComponent(url.pathname.slice('/guilds/guild-native/members/'.length));if(!['operator-native','bot-native'].includes(id))throw Error('unexpected-member-id');return Response.json({user:{id,username:id,bot:id==='bot-native'},roles:['2']});}
    if(url.pathname==='/channels/channel-native/messages'&&method==='POST'){const body=JSON.parse(String(init?.body));await appendFile(${JSON.stringify(outbound)},JSON.stringify(body)+'\\n');return Response.json({id:'reply-'+Date.now()});}
    if(url.pathname==='/guilds/guild-native/mute'&&method==='PATCH')throw Error('fixture-must-not-run-a-scheduled-write');
    throw Error('unexpected-fixture-path:'+method+':'+url.pathname);
   };
  `);
  let run=await boot();
  const prompt=await command(run.endpoint,`#设置定时禁言 ${cron}`);expect(prompt).toContain("确认频道定时");expect(await jobs()).toHaveLength(0);
  expect(await command(run.endpoint,"#确认频道定时 "+token(prompt))).toContain("已启用");
  const saved=await jobs();expect(saved).toHaveLength(1);const job=saved[0]!.data;expect(job.scope).toBe("guild-singleton");expect(job.type).toBe("qqbot.guild-mute-schedule");expect(job.key).toBe("guild-mute:on");expect((await stat(saved[0]!.path)).mode&0o777).toBe(0o600);
  const payload=job.payload as Record<string,unknown>,grant=payload.grant as Record<string,unknown>;expect(payload.cron).toBe(cron);expect(grant.actor).toBe("operator-native");expect(grant.seconds).toBe(86400);expect(typeof grant.token).toBe("string");expect(grant.token).not.toBe("synthetic-only-token");expect(grant.conversation).toMatchObject({kind:"channel",transportKind:"guild",id:"channel-native",parentId:"guild-native"});
  const journals=[...new Bun.Glob("**/guild-schedule/**/*.json").scanSync({cwd:join(root,"data"),onlyFiles:true})];expect(journals).toHaveLength(1);const journal=join(root,"data",journals[0]!);expect(JSON.parse(await readFile(journal,"utf8")).entries.on).toMatchObject({cron,enabled:true,active:true});expect((await stat(journal)).mode&0o777).toBe(0o600);
  expect(await command(run.endpoint,"#定时禁言任务")).toContain(cron);await run.stop();
  run=await boot();expect(await command(run.endpoint,"#定时禁言任务")).toContain(cron);expect(await jobs()).toHaveLength(1);
  const cancel=await command(run.endpoint,"#取消定时禁言");expect(cancel).toContain("确认频道定时");expect(await jobs()).toHaveLength(1);expect(await command(run.endpoint,"#确认频道定时 "+token(cancel))).toContain("已取消");expect(await jobs()).toHaveLength(0);expect(await command(run.endpoint,"#定时禁言任务")).toContain("暂无");expect(JSON.parse(await readFile(journal,"utf8")).entries.on).toBeUndefined();
  const wire=await lines(requests);expect(wire.some(row=>row.path==="/users/@me")).toBe(true);expect(wire.some(row=>row.path==="/guilds/guild-native/members/operator-native")).toBe(true);expect(wire.some(row=>row.path==="/guilds/guild-native/members/bot-native")).toBe(true);expect(wire.filter(row=>row.method==="PATCH")).toHaveLength(0);
  await run.stop();expect(logs.map(log=>log.output+log.errors).join("\n")).not.toContain(secret);
 }finally{if(processHandle?.exitCode===null){processHandle.kill("SIGKILL");await processHandle.exited;}await rm(root,{recursive:true,force:true});}
},25_000);
