import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createQqBotOperatorPermissions, parseQqBotOperatorPrincipals } from "../lib/adapters/qqbot-operator-policy.ts";
import { loadConfiguredOptionalProtocols, parseOptionalProtocolSettings } from "../lib/adapters/optional-protocol-config.ts";
import { createQqBotGateway, parseQqBotConfig } from "../adapters/qqbot/index.ts";
import type { ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
const message:ProtocolIncomingMessage={scope:{adapter:"qqbot",platform:"qq",instance:"main",account:"123"},conversation:{kind:"group",transportKind:"group",id:"opaque-group"},actor:"opaque-actor",messageId:"incoming",parts:[]};
const row={scene:"group" as const,actorId:message.actor,conversationId:message.conversation.id,permissions:["game-settings" as const]};
test("QQBot operator grants match exact trusted app, instance, scene, actor and conversation",()=>{
 const permissions=createQqBotOperatorPermissions([{instance:"main",appId:"123",principals:[row]}]);
 expect(permissions(message)).toEqual(["game-settings"]);
 for(const key of ["adapter","platform","instance","account"] as const)expect(permissions({...message,scope:{...message.scope,[key]:"other"}})).toEqual([]);
 expect(permissions({...message,actor:"other"})).toEqual([]);
 expect(permissions({...message,conversation:{...message.conversation,id:"other"}})).toEqual([]);
 expect(permissions({...message,conversation:{...message.conversation,transportKind:"dm",kind:"private"}})).toEqual([]);
 expect(permissions({...message,conversation:{...message.conversation,kind:"private"}})).toEqual([]);
 expect(createQqBotOperatorPermissions([])({...message,isMaster:true,roles:["admin"]} as ProtocolIncomingMessage)).toEqual([]);
 const source=[{...row,permissions:["game-settings" as const]}];const immutable=createQqBotOperatorPermissions([{instance:"main",appId:"123",principals:source}]);source[0]!.actorId="other";source[0]!.permissions.length=0;
 expect(immutable(message)).toEqual(["game-settings"]);
});
test("QQBot policy validates bounded exact principals and requires non-c2c conversation scopes",()=>{
 for(const invalid of [null,{},[{}],[{...row,conversationId:undefined}],[{...row,permissions:["admin"]}],[{...row,isMaster:true}],[{...row,actorId:" "}],[{...row,permissions:["game-settings","game-settings"]}],[{...row,scene:"guild"}],Array.from({length:129},()=>row)])expect(()=>parseQqBotOperatorPrincipals(invalid)).toThrow();
 expect(parseQqBotOperatorPrincipals(undefined)).toEqual([]);
 const c2c=createQqBotOperatorPermissions([{instance:"main",appId:"123",principals:[{scene:"c2c",actorId:message.actor,permissions:["host-maintenance"]}]}]);
 const privateMessage={...message,conversation:{kind:"private" as const,transportKind:"c2c",id:message.actor}};
 expect(c2c(privateMessage)).toEqual(["host-maintenance"]);expect(c2c({...privateMessage,conversation:{...privateMessage.conversation,id:"other"}})).toEqual([]);
 const guild=createQqBotOperatorPermissions([{instance:"main",appId:"123",principals:[{...row,scene:"guild",parentId:"guild"}]}]);
 const channel={...message,conversation:{kind:"channel" as const,transportKind:"guild",id:row.conversationId,parentId:"guild"}};
 expect(guild(channel)).toEqual(["game-settings"]);expect(guild({...channel,conversation:{...channel.conversation,parentId:"other"}})).toEqual([]);
 const dm=createQqBotOperatorPermissions([{instance:"main",appId:"123",principals:[{...row,scene:"dm"}]}]);
 expect(dm({...message,conversation:{...message.conversation,kind:"private",transportKind:"dm"}})).toEqual(["game-settings"]);
 expect(()=>parseOptionalProtocolSettings("qqbot",{enable:true,instances:{main:{appId:"123",operatorPrincipals:[{...row,conversationId:undefined}]}}})).toThrow();
});
test("configured operator policy stays in host and never reaches QQBot SDK config",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-operator-"));let parsedSdk:Record<string,unknown>|undefined;
 try{
  await mkdir(join(root,"config/optional-protocols"),{recursive:true});
  await writeFile(join(root,"config/optional-protocols/qqbot.yaml"),JSON.stringify({enable:true,instances:{main:{appId:"123",appSecret:"synthetic-secret",transport:"webhook",operatorPrincipals:[row]}}}));
  const loaded=await loadConfiguredOptionalProtocols(pathToFileURL(root+"/"),{signal:new AbortController().signal,loadModule:async()=>({parseQqBotConfig:(input:unknown)=>{parsedSdk=input as Record<string,unknown>;return parseQqBotConfig(input);},createQqBotGateway}) as never});
  expect(parsedSdk).toBeDefined();expect(parsedSdk).not.toHaveProperty("operatorPrincipals");
  expect(loaded.qqBotOperatorPermissions?.(message)).toEqual(["game-settings"]);expect(loaded.qqBotOperatorPermissions?.({...message,actor:"other"})).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
