import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProfileStore } from "../packages/account/index.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { ownBusinessOperationSession, ownOperationSession } from "../lib/own-operation-session.ts";
import { createManualRedeemLedger } from "../lib/redeem-code-runner.ts";
const principal = "a".repeat(64), owner = `qqbot_${principal}`;

test("business operation sessions retain opaque account authority without QQ transport identifiers", async () => {
 const root = await mkdtemp(join(tmpdir(),"qqbot-common-identity-"));
 const c = new AbortController();
 const cap=issueScopedBusinessIdentity({protocolActor:"fixture",realmKey:"b".repeat(64),authRevision:"1".repeat(64),principal,conversationKey:"group:fixture",store:createProfileStore(root,{scopedOwner:owner}),dataRoot:root,storageOwnerKey:owner,current:()=>true,signal:c.signal});
 try {
  const scope=ownBusinessOperationSession({profileOwner:cap,message_type:"group"});
  expect(scope?.owner).toBe(owner);expect(scope?.user).toBe(owner);
  expect(scope).not.toHaveProperty("bot");expect(scope).not.toHaveProperty("group");
  expect(scope?.scope).toContain("group:fixture");
  expect(ownOperationSession({profileOwner:cap,message_type:"group"})).toBeUndefined();
  expect(ownBusinessOperationSession({profileOwner:{...cap},user_id:123,self_id:456,message_type:"private",privateCredentialSignal:c.signal})).toBeUndefined();
  c.abort();expect(ownBusinessOperationSession({profileOwner:cap,message_type:"group"})).toBeUndefined();
 } finally { await rm(root,{recursive:true,force:true}); }
});

test("manual redemption ledger does not publish a staged claim after authority is revoked",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-common-ledger-"));const file=join(root,"journal.json");let revoked=false;
 const ledger=createManualRedeemLedger(file,{current:()=>{
  if(readdirSync(root).some(name=>name.endsWith(".tmp")))revoked=true;
  return !revoked;
 }});
 try{
  await expect(ledger.claim("123","planet",{uid:"100001",region:"prod_gf_cn"},"fixture_code")).rejects.toThrow("redeem-ledger-scope-revoked");
  expect(revoked).toBe(true);expect(existsSync(file)).toBe(false);expect((await readdir(root)).some(name=>name.endsWith(".tmp"))).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test("revocation prevents finish and release and preserves the reservation against accidental resubmission",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-common-ledger-finish-"));const file=join(root,"journal.json");const c=new AbortController();
 try{
  const ledger=createManualRedeemLedger(file,{signal:c.signal});
  const claim=await ledger.claim("123","gs",{uid:"100001",region:"cn_gf01"},"fixture_code");expect(claim).toBeDefined();
  const before=await readFile(file,"utf8");c.abort();
  await expect(claim!.finish("succeeded")).rejects.toThrow();await expect(claim!.release()).rejects.toThrow();
  expect(await readFile(file,"utf8")).toBe(before);
  expect(await createManualRedeemLedger(file).claim("123","gs",{uid:"100001",region:"cn_gf01"},"FIXTURE_CODE")).toBeUndefined();
 }finally{await rm(root,{recursive:true,force:true});}
});

import { protocolConversationKey, type ProtocolIncomingMessage } from '../lib/adapters/optional-protocol.ts';
import { createQqBotCommonBusiness } from '../lib/adapters/qqbot-common-business.ts';
import { lockFile } from '../lib/file-lock.ts';
import type { MessageFallbackContext } from '../lib/commands.ts';

test('common registry constructs without requests and gates automatic enrollment on durable delivery', async () => {
 const root=await mkdtemp(join(tmpdir(),'qqbot-common-registry-'));let requests=0,registered=0;
 const store=createProfileStore(join(root,'profiles'),{scopedOwner:owner});
 await store.saveLogin(await store.openLoginSlot(owner),{stuid:'1234567',stoken:'fixture-token',mid:'fixture-mid',credentials:{
  cookie:'ltuid=1234567; cookie_token=fixture-cookie; ltoken=fixture-ltoken',stokenCookie:'stuid=1234567; stoken=fixture-token',ltoken:'fixture-ltoken'},
  roles:{gs:[{uid:'100000001',region:'cn_gf01',nickname:'fixture',gameBiz:'hk4e_cn',chosen:true}],sr:[],zzz:[]}});
 const c=new AbortController();
 const incoming:ProtocolIncomingMessage={scope:{adapter:'qqbot',instance:'fixture',account:'fixture'},conversation:{kind:'private',id:'fixture'},actor:'fixture',messageId:'fixture',parts:[]};
 const scope=issueScopedBusinessIdentity({protocolActor:"fixture",realmKey:'b'.repeat(64),authRevision:'fixture-revision',principal,conversationKey:protocolConversationKey(incoming),
  store,dataRoot:root,storageOwnerKey:owner,current:()=>true,signal:c.signal});
 const business=createQqBotCommonBusiness({profileScope:scope,signal:c.signal,lockFile,transport:async()=>{requests++;throw Error('unexpected network');}});
 const text='#开启原神自动兑换';
 const context:MessageFallbackContext={profileOwner:scope,protocolMessage:incoming,message_type:'private',normalizedMessage:text,isMaster:false,isBotMaster:()=>false,reply:()=>true};
 try {
  expect(requests).toBe(0);
  const impersonated={...context,protocolMessage:{...incoming,actor:'other-actor'},normalizedMessage:'#登录列表'};
  expect(await business.dispatch('#登录列表',impersonated)).toBeUndefined();
  expect(await business.dispatchNamed('#签到状态',{...impersonated,normalizedMessage:'#签到状态'})).toBeUndefined();
  expect(await business.dispatch('#登录列表',{...context,normalizedMessage:'#登录列表',protocolMessage:{...incoming,conversation:{kind:'private',id:'other-conversation'}}})).toBeUndefined();
  expect(String(await business.dispatch('#登录列表',{...context,normalizedMessage:'#登录列表'}))).toContain('档案 1');
  expect(requests).toBe(0);
  await business.dispatch(text,context);
  expect((await scope.store.previewRedeemSettings(owner,1)).enabled).toBe(false);
  const delivered={...context,protocolDelivery:{available:true,subscribe:async(task:{scope?:string})=>{expect(task.scope).toBe('principal');registered++;return true;},unsubscribe:async()=>true}};
  await business.dispatch(text,delivered);
  expect(registered).toBe(1);expect((await scope.store.previewRedeemSettings(owner,1)).enabled).toBe(true);
  expect(requests).toBe(0);
  expect(await business.dispatch('#设置通知群聊',{...delivered,normalizedMessage:'#设置通知群聊'})).toContain('已关联群');
  expect(registered).toBe(1);
  expect(business.modules.some(module=>'protocolTasks' in module)).toBe(true);
  const groupIncoming:ProtocolIncomingMessage={...incoming,conversation:{kind:'group',id:'fixture-group'}};
  const groupScope=issueScopedBusinessIdentity({protocolActor:"fixture",realmKey:'b'.repeat(64),authRevision:'fixture-revision',principal,conversationKey:protocolConversationKey(groupIncoming),
    store,dataRoot:root,storageOwnerKey:owner,current:()=>true,signal:c.signal});
  const groupBusiness=createQqBotCommonBusiness({profileScope:groupScope,signal:c.signal,lockFile,transport:async()=>{throw Error('unexpected network');}});
  try {
    const groupContext={...delivered,profileOwner:groupScope,protocolMessage:groupIncoming,message_type:'group' as const,normalizedMessage:'#绑定通知群',
      protocolDelivery:{...delivered.protocolDelivery,describe:async()=>({kind:'group' as const,owned:true})}};
    expect(await groupBusiness.dispatch('#绑定通知群',groupContext)).toContain('当前群聊');
    expect(registered).toBe(3);
    expect(await groupBusiness.dispatch('#签到状态',{...groupContext,normalizedMessage:'#签到状态'})).toContain('通知目标：群聊');
    expect(groupContext).not.toHaveProperty('group_id');
  }finally{groupBusiness.close();}

  expect(await business.dispatch('#登录列表',{...context,profileOwner:{...scope},normalizedMessage:'#登录列表'})).toBeUndefined();
  business.close();expect(await business.dispatch('#登录列表',context)).toBeUndefined();
 }finally{business.close();await rm(root,{recursive:true,force:true});}
});
