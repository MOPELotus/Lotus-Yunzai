import {expect,test} from "bun:test";
import {qqbotModuleAllowed,qqbotModuleDecision,qqbotPublicBusinessModules} from "../lib/adapters/qqbot-module-policy.ts";
import {issueScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {protocolConversationKey} from "../lib/adapters/optional-protocol.ts";
const message={scope:{adapter:"qqbot",instance:"endpoint",account:"app"},conversation:{kind:"private" as const,id:"room"},actor:"openid",messageId:"message",parts:[]};
const context={protocolMessage:message,normalizedMessage:"#公开查询"};
test("audited public native modules are reachable without numeric or profile identity; unknown modules fail closed",()=>{
 for(const name of qqbotPublicBusinessModules)expect(qqbotModuleAllowed([name],context)).toBe(true);
 for(const name of ["@lotus-yunzai/group","@lotus-yunzai/execute","@lotus-yunzai/genshin","unreviewed"])expect(qqbotModuleAllowed([name],context)).toBe(false);
 expect(qqbotModuleAllowed(["@lotus-yunzai/weather"],{normalizedMessage:"#天气北京"})).toBe(false);
});
test("maintenance is explicit capability, never a numeric isMaster alias; statistics use the protocol namespace",()=>{
 let current=true;const signal=new AbortController().signal;
 const cap=issueScopedBusinessIdentity({protocolActor:message.actor,realmKey:"a".repeat(64),principal:"b".repeat(64),authRevision:"test",conversationKey:protocolConversationKey(message),storageOwnerKey:"qqbot_"+"b".repeat(64),dataRoot:"/var/tmp/policy-fixture",store:{} as never,current:()=>current,signal,permissions:["host-maintenance","game-settings"]});
 for(const [name,input] of [["atlas","#更新图鉴"],["guides","#强制更新配队资源"],["guides","#原神设置默认攻略2"],["media","#初始化工具环境"],["media","#注销微博服务端登录"],["media","#网易云历史日推"],["media","#历史日推下一页"],["meme","#表情设置"],["notice","#发布公告 内容"]]){
  const event={...context,normalizedMessage:input};
  expect(qqbotModuleAllowed([`@lotus-yunzai/${name}`],event)).toBe(false);
  expect(qqbotModuleAllowed([`@lotus-yunzai/${name}`],{...event,profileOwner:cap})).toBe(true);
 }
 expect(qqbotModuleDecision(["@lotus-yunzai/system"],{...context,normalizedMessage:"#状态 用户 42"}).kind).toBe("public");
 expect(qqbotModuleAllowed(["@lotus-yunzai/system"],{...context,normalizedMessage:"#版本"})).toBe(true);
 expect(qqbotModuleAllowed(["@lotus-yunzai/atlas"],{...context,profileOwner:{...cap}})).toBe(false);
 expect(qqbotModuleAllowed(["@lotus-yunzai/atlas"],{...context,normalizedMessage:"#重置图鉴",protocolMessage:{...message,actor:"other"},profileOwner:cap})).toBe(false);
 current=false;expect(qqbotModuleAllowed(["@lotus-yunzai/weather"],{...context,profileOwner:cap})).toBe(false);
});

test('execute policy requires the actual host-issued exact-message session and never numeric master or copied tokens',async()=>{
 const {createQqBotExecute}=await import('../lib/adapters/qqbot-execute.ts');
 let current=true;const signal=new AbortController().signal;
 const cap=issueScopedBusinessIdentity({protocolActor:message.actor,realmKey:'a'.repeat(64),principal:'b'.repeat(64),authRevision:'execute-policy',conversationKey:protocolConversationKey(message),storageOwnerKey:'qqbot_'+'b'.repeat(64),dataRoot:'/var/tmp/policy-execute-fixture',store:{} as never,current:()=>current,signal,permissions:['host-maintenance']});
 const manager=createQqBotExecute({signal,lockFile:async()=>({close(){}}),resolveScope:async()=>undefined,readMembers:async()=>({members:[],complete:true}),dispatch:async()=>false});
 const msg='#执行 本群 自己 #树脂';const event={...context,msg,normalizedMessage:msg,profileOwner:cap,isMaster:true,reply:async()=>true};
 try{
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],event)).toBe(false);
  const protocolExecute=manager.authorize(event as never,cap);expect(protocolExecute).toBeDefined();
  const bound={...event,protocolExecute};expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],bound)).toBe(true);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,protocolExecute:{...protocolExecute!}})).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,normalizedMessage:'#执行 本群 自己 #月账'})).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,protocolMessage:{...message,messageId:'another'}})).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,protocolMessage:{...message,actor:'another'}})).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,protocolMessage:{...message,conversation:{...message.conversation,id:'another'}}})).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...bound,isDelegated:true})).toBe(false);
  current=false;expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],bound)).toBe(false);current=true;
  manager.close();expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],bound)).toBe(false);
 }finally{manager.close();}
});

test('execute control allows only the exact real subject action and forged delegation cannot unlock public or management modules',async()=>{
 const {createQqBotExecute}=await import('../lib/adapters/qqbot-execute.ts');const signal=new AbortController().signal;
 const cap=issueScopedBusinessIdentity({protocolActor:message.actor,realmKey:'a'.repeat(64),principal:'b'.repeat(64),authRevision:'execute-policy-control',conversationKey:protocolConversationKey(message),storageOwnerKey:'qqbot_'+'b'.repeat(64),dataRoot:'/var/tmp/policy-execute-control-fixture',store:{} as never,current:()=>true,signal,permissions:[]});
 const manager=createQqBotExecute({signal,lockFile:async()=>({close(){}}),resolveScope:async()=>undefined,readMembers:async()=>({members:[],complete:true}),dispatch:async()=>false});
 const msg='#确认代操作 '+'a'.repeat(32),event={...context,msg,normalizedMessage:msg,profileOwner:cap,reply:async()=>true};
 try{
  const protocolExecute=manager.authorize(event as never,cap);expect(protocolExecute).toBeDefined();
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...event,protocolExecute})).toBe(true);
  expect(qqbotModuleAllowed(['@lotus-yunzai/execute'],{...event,protocolExecute,normalizedMessage:'#拒绝代操作 '+'a'.repeat(32)})).toBe(false);
  const forged={...event,isDelegated:true,protocolDelegation:{identity:cap,command:msg,signal,current:()=>true,verify:async()=>{}}};
  expect(qqbotModuleAllowed(['@lotus-yunzai/weather'],forged)).toBe(false);
  expect(qqbotModuleAllowed(['@lotus-yunzai/atlas'],{...forged,normalizedMessage:'#更新图鉴'})).toBe(false);
  expect(manager.authorize({...event,msg:'#执行 本群 自己 #树脂'} as never,cap)).toBeUndefined();
 }finally{manager.close();}
});
