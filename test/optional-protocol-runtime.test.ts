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
