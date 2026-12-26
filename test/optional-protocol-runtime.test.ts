import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sign } from "node:crypto";
import { CommandRegistry } from "../lib/commands.ts";
import { parseOptionalProtocolSettings, loadConfiguredOptionalProtocols } from "../lib/adapters/optional-protocol-config.ts";
import { startOptionalProtocols } from "../lib/adapters/optional-protocol-runtime.ts";
import { createOptionalProtocolDispatcher, optionalProtocolReplyParts } from "../lib/adapters/optional-protocol-dispatch.ts";
import type { RecallOwnReply } from "../lib/messages.ts";
import type { ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
import { createQqBotGateway, parseQqBotConfig } from "../adapters/qqbot/index.ts";
import { webhookKeys } from "../adapters/qqbot/webhook.ts";

const incoming = (text = "#帮助"): ProtocolIncomingMessage => ({ scope: { adapter: "qqbot", instance: "test", platform: "qq", account: "123" },
  conversation: { kind: "group", transportKind: "group", id: "opaque-group" }, actor: "opaque-user", messageId: "opaque-msg",
  parts: [{ type: "text", text }] });

test("optional configuration never imports disabled SDKs and validates isolated selections", async () => {
  expect(parseOptionalProtocolSettings("icqq", undefined)).toEqual([]);
  expect(parseOptionalProtocolSettings("icqq", {enable: false})).toEqual([]);
  expect(() => parseOptionalProtocolSettings("icqq", {enable: true, instances: {"../x": {}}})).toThrow();
  const root = await mkdtemp(join(tmpdir(), "lotus-opt-config-"));
  try {
    await mkdir(join(root,"config/optional-protocols"), {recursive:true});
    await writeFile(join(root,"config/optional-protocols/icqq.yaml"), 'enable: false\n');
    let imports = 0;
    expect(await loadConfiguredOptionalProtocols(pathToFileURL(root+"/"), {signal:new AbortController().signal,
      loadModule: async () => {imports++; throw new Error("must-not-import");}})).toEqual({gateways:[],icqq:[]});
    expect(imports).toBe(0);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("optional adapter compatibility settings reach the SDK without logging in", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-opt-compat-"));
  try {
    await mkdir(join(root,"config/optional-protocols"), {recursive:true});
    const file = join(root,"config/optional-protocols/icqq.yaml");
    await writeFile(file, "enable: true\ninstances:\n  main:\n    account: '123456'\n    loginTimeoutMs: 1800000\n    markdown:\n      mode: mix\n      button: separate\n      appid: 123\n");
    const result = await loadConfiguredOptionalProtocols(pathToFileURL(root+"/"), {signal:new AbortController().signal});
    expect(result.icqq[0]?.markdown).toEqual({mode:"mix",button:"separate",appid:123});
    await writeFile(file, "enable: true\ninstances:\n  main:\n    account: '123456'\n    loginTimeoutMs: 1800001\n");
    await expect(loadConfiguredOptionalProtocols(pathToFileURL(root+"/"), {signal:new AbortController().signal})).rejects.toThrow("optional-protocol:icqq:load-failed");
    await writeFile(file, "enable: true\ninstances:\n  main:\n    account: '123456'\n    markdown:\n      mode: invalid\n");
    await expect(loadConfiguredOptionalProtocols(pathToFileURL(root+"/"), {signal:new AbortController().signal})).rejects.toThrow("optional-protocol:icqq:load-failed");
    const node = {type:"node" as const,messages:[[{type:"face" as const,id:"14"}]]};
    expect(optionalProtocolReplyParts([node, {type:"face",id:14}])).toEqual([node,{type:"face",id:"14"}]);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("scoped command dispatcher denies numeric identity inheritance and only serves explicit public modules", async () => {
  const commands = new CommandRegistry(); let reads = 0;
  commands.registerModule({name:"@lotus-yunzai/account",commands:{"#登录":()=>{reads++;return "private";}}});
  commands.registerModule({name:"@lotus-yunzai/guides",commands:{"#公开":(_argument,context)=>{
    expect(context.user_id).toBeUndefined(); expect(context.self_id).toBeUndefined(); expect(context.group_id).toBeUndefined();
    expect(context.isMaster).toBe(false); expect(context.message_type).toBe("group"); return "public";
  }}});
  const sent: unknown[] = []; const c=new AbortController(); const dispatch=createOptionalProtocolDispatcher(commands,()=>true);
  const send=async(parts: unknown)=>{sent.push(parts);return {status:"accepted" as const,messageId:"opaque"};};
  await dispatch(incoming("#公开"),c.signal,send);
  expect(sent[0]).toEqual([{type:"text",text:"public"}]);
  await dispatch(incoming("#登录"),c.signal,send);expect(reads).toBe(0);
  expect(JSON.stringify(sent)).not.toContain('"private"');
  c.abort();await dispatch(incoming(),c.signal,send);expect(sent).toHaveLength(2);
  expect(optionalProtocolReplyParts({type:"image",file:"/etc/passwd"})).toBeUndefined();
  expect(optionalProtocolReplyParts({type:"image",file:new Uint8Array([1,2])})?.[0]?.type).toBe("image");
});

test("real QQBot signed Webhook passes runtime, host command dispatch and synthetic API receipt without live login",async()=>{
  const apiCalls: string[]=[];
  const request = (async (input: string|URL|Request, init?:RequestInit) => {
    const url=String(input);apiCalls.push(url);
    if(url.includes("getAppAccessToken"))return Response.json({access_token:"fake-access-token",expires_in:7200});
    if(url.includes("/v2/groups/")){
      expect(JSON.parse(String(init?.body)).content).toContain("https://www.lotusshared.cn/yunzai/");
      return Response.json({id:"opaque-sent"});
    }
    throw new Error("unexpected mock route");
  }) as typeof fetch;
  const config=parseQqBotConfig({instance:"test",appId:"123",appSecret:"published-test-secret",transport:"webhook"});
  const gateway=createQqBotGateway(config,{request});
  const c=new AbortController();const commands=new CommandRegistry();const receipts:string[]=[];
  const runtime=startOptionalProtocols([{adapter:"qqbot",instance:"test",gateway}],{signal:c.signal,
    dispatch:createOptionalProtocolDispatcher(commands,()=>true),onReceipt:(_scope,r)=>receipts.push(r.status)});
  const raw=JSON.stringify({op:0,t:"GROUP_AT_MESSAGE_CREATE",d:{id:"opaque-message",timestamp:new Date().toISOString(),group_openid:"opaque-group",author:{member_openid:"opaque-user"},content:"#帮助"}});
  const timestamp=String(Math.floor(Date.now()/1000));
  const signature=sign(null,Buffer.from(timestamp+raw),webhookKeys(config.appSecret).privateKey).toString("hex");
  const make=()=>new Request("http://localhost/adapters/qqbot/test/webhook",{method:"POST",body:raw,
    headers:{"x-bot-appid":"123","x-signature-timestamp":timestamp,"x-signature-ed25519":signature}});
  try{
    expect((await runtime.handleWebhook(make()))?.status).toBe(200);
    for(let i=0;i<20&&!receipts.length;i++)await Bun.sleep(5);
    expect(receipts).toEqual(["accepted"]);
    expect((await runtime.handleWebhook(make()))?.status).toBe(200);
    await Bun.sleep(5);expect(receipts).toHaveLength(1);
    expect(apiCalls.some(url=>url.includes("/v2/groups/opaque-group/messages"))).toBe(true);
    expect((await runtime.handleWebhook(new Request("http://localhost/adapters/qqbot/other/webhook")))?.status).toBe(404);
  }finally{c.abort();await runtime.done;}
});


async function qqBotRuntimeFixture(postStatus=200, deleteStatus=204) {
  const calls:{path:string;method:string;body?:Record<string,unknown>}[]=[];
  const config=parseQqBotConfig({instance:"rich",appId:"321",appSecret:"synthetic-rich-secret",transport:"webhook"});
  const request=(async(input:URL|RequestInfo,init?:RequestInit)=>{
    const url=new URL(String(input));
    if(url.pathname.includes("getAppAccessToken"))return Response.json({access_token:"synthetic-rich-access",expires_in:7200});
    calls.push({path:url.pathname,method:init?.method??"GET",...(init?.body&&{body:JSON.parse(String(init.body))})});
    return init?.method==="DELETE"?new Response(null,{status:deleteStatus}):Response.json({id:"opaque-provider-receipt"},{status:postStatus});
  }) as typeof fetch;
  const gateway=createQqBotGateway(config,{request});const controller=new AbortController();
  const handles:RecallOwnReply[]=[];const receipts:string[]=[];const commands=new CommandRegistry();
  commands.registerModule({name:"@lotus-yunzai/guides",commands:{"#rich":(_argument,context)=>{
    expect(context.user_id).toBeUndefined();expect(context.message_id).toBeUndefined();
    return {type:"quoted",message:[{type:"markdown",content:"**Host rich reply**"},{type:"keyboard",rows:[{buttons:[
      {id:"next",label:"Next",action:{type:"command",data:"#next",permission:{type:"users",ids:["opaque-user"]}}}
    ]}]}],options:{onOwnReply:recall=>{handles.push(recall);}}};
  }}});
  const runtime=startOptionalProtocols([{adapter:"qqbot",instance:"rich",gateway}],{signal:controller.signal,
    dispatch:createOptionalProtocolDispatcher(commands,()=>true),onReceipt:(_scope,receipt)=>{receipts.push(receipt.status);}});
  const deliver=async(id="incoming",group="opaque-group")=>{
    const raw=JSON.stringify({op:0,t:"GROUP_AT_MESSAGE_CREATE",d:{id,timestamp:new Date().toISOString(),group_openid:group,author:{member_openid:"opaque-user"},content:"#rich"}});
    const ts=String(Math.floor(Date.now()/1000));
    return runtime.handleWebhook(new Request("http://localhost/adapters/qqbot/rich/webhook",{method:"POST",body:raw,headers:{"x-bot-appid":config.appId,
      "x-signature-timestamp":ts,"x-signature-ed25519":sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString("hex")}}));
  };
  const settled=async()=>{for(let i=0;i<100&&!receipts.length;i++)await Bun.sleep(2);await Bun.sleep(2);};
  return {calls,controller,gateway,handles,receipts,runtime,deliver,settled};
}

test("host Markdown/buttons reach real child REST and onOwnReply retains one-use opaque scoped recall",async()=>{
  const fixture=await qqBotRuntimeFixture();
  try{
    expect((await fixture.deliver())?.status).toBe(200);await fixture.settled();
    expect(fixture.receipts).toEqual(["accepted"]);expect(fixture.handles).toHaveLength(1);
    expect(fixture.calls[0]).toMatchObject({path:"/v2/groups/opaque-group/messages",method:"POST",body:{msg_type:2,msg_id:"incoming",
      markdown:{content:"**Host rich reply**"},keyboard:{content:{rows:[{buttons:[{id:"next",action:{type:2,data:"#next",permission:{type:0,specify_user_ids:["opaque-user"]}}}]}]}}}});
    const route={scope:{adapter:"qqbot",platform:"qq",instance:"rich",account:"321"},conversation:{kind:"group",transportKind:"group",id:"other-group"}} as const;
    expect(await fixture.gateway.recall(route,"opaque-provider-receipt",fixture.controller.signal)).toBe("unsupported");
    expect(await fixture.gateway.recall({...route,scope:{...route.scope,account:"999"},conversation:{...route.conversation,id:"opaque-group"}},"opaque-provider-receipt",fixture.controller.signal)).toBe("unsupported");
    expect(await Promise.all([fixture.handles[0]!(),fixture.handles[0]!()])).toEqual(["confirmed","confirmed"]);
    expect(fixture.calls.filter(call=>call.method==="DELETE")).toEqual([{path:"/v2/groups/opaque-group/messages/opaque-provider-receipt",method:"DELETE"}]);
  }finally{fixture.controller.abort();await fixture.runtime.done;}
});

test("host uncertain QQBot send never creates own-reply handle or retries, and uncertain recall is one-use",async()=>{
  const failed=await qqBotRuntimeFixture(503);
  try{
    await failed.deliver();await failed.settled();
    expect(failed.receipts).toEqual(["unknown"]);expect(failed.handles).toHaveLength(0);expect(failed.calls).toHaveLength(1);
    await failed.deliver();await Bun.sleep(5);expect(failed.calls).toHaveLength(1);
  }finally{failed.controller.abort();await failed.runtime.done;}
  const uncertain=await qqBotRuntimeFixture(200,503);
  try{
    await uncertain.deliver();await uncertain.settled();
    expect(await uncertain.handles[0]!()).toBe("unknown");expect(await uncertain.handles[0]!()).toBe("unknown");
    expect(uncertain.calls.filter(call=>call.method==="DELETE")).toHaveLength(1);
  }finally{uncertain.controller.abort();await uncertain.runtime.done;}
});

test("shutdown rejects captured QQBot own-reply handle before REST and removes Webhook route",async()=>{
  const fixture=await qqBotRuntimeFixture();
  try{
    await fixture.deliver();await fixture.settled();expect(fixture.handles).toHaveLength(1);
    fixture.controller.abort();await fixture.runtime.done;
    expect(await fixture.handles[0]!()).toBe("rejected");expect(fixture.calls.filter(call=>call.method==="DELETE")).toHaveLength(0);
    expect((await fixture.deliver("after-stop"))?.status).toBe(404);
  }finally{fixture.controller.abort();await fixture.runtime.done;}
});


test("configured QQBot loader injects only explicit per-instance interaction handlers without executing button data", async()=>{
  const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-hooks-"));const instances:string[]=[];const events:string[]=[];
  const dependencies:{instance:string;handler:unknown}[]=[];
  const handler=async()=>{events.push("unexpected-call");return 4 as const;};
  try{
    await mkdir(join(root,"config/optional-protocols"),{recursive:true});
    await writeFile(join(root,"config/optional-protocols/qqbot.yaml"),JSON.stringify({enable:true,instances:{enabled:{appId:"123",appSecret:"synthetic-hook",transport:"webhook",interactions:true},unhandled:{appId:"124",appSecret:"synthetic-other",transport:"webhook",interactions:true}}}));
    const loaded=await loadConfiguredOptionalProtocols(pathToFileURL(root+"/"),{signal:new AbortController().signal,
      onQqBotInteraction:instance=>{instances.push(instance);return instance==="enabled"?handler:undefined;},
      loadModule:async adapter=>{
        expect(String(adapter)).toBe("qqbot");
        return {parseQqBotConfig,createQqBotGateway:(config:ReturnType<typeof parseQqBotConfig>,deps:Parameters<typeof createQqBotGateway>[1])=>{
          dependencies.push({instance:config.instance,handler:deps?.onInteraction});
          return createQqBotGateway(config,deps);
        }} as never;
      }});
    expect(loaded.gateways).toHaveLength(2);expect(instances).toEqual(["enabled","unhandled"]);
    expect(dependencies).toEqual([{instance:"enabled",handler},{instance:"unhandled",handler:undefined}]);expect(events).toEqual([]);
  }finally{await rm(root,{recursive:true,force:true});}
});
