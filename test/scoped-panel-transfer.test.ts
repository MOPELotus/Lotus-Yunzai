import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "../packages/account/index.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
import { createPanelTransferCommand, matchPanelTransferCommand, type TransferContext } from "../lib/panel-transfer-command.ts";
import { createPanelTransferReceiver, createPanelTransferSource, type PanelTransferOwner } from "../lib/panel-transfer.ts";
const origin="https://panel.example.invalid", principal="a".repeat(64), qq=`qqbot_${principal}`, uid="123450001";
const message:ProtocolIncomingMessage={scope:{adapter:"qqbot",instance:"fixture",account:"fixture-app"},conversation:{kind:"private",id:"opaque-user"},actor:"opaque-user",messageId:"opaque-incoming",parts:[]};
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),"lotus-scoped-transfer-")); const controller=new AbortController(); let valid=true;
 const store=createProfileStore(root,{scopedOwner:qq,current:()=>valid});
 const issue=(realmKey="b".repeat(64),permissions:readonly "game-settings"[]=[],conversationKey=protocolConversationKey(message))=>issueScopedBusinessIdentity({principal,protocolActor:message.actor,storageOwnerKey:qq,realmKey,conversationKey,authRevision:"fixture-revision",dataRoot:root,store,current:()=>valid,signal:controller.signal,permissions});
 const cap=issue(),owner:PanelTransferOwner={game:"gs",qq,uid,profileOwner:cap};
 const source=createPanelTransferSource({publicOrigin:origin,signal:controller.signal});let requests=0;
 const receive=createPanelTransferReceiver({peers:[origin],async transport(url,init){requests++;return source.serve(new Request(url,init))!;}});
 return{root,controller,cap,owner,issue,source,receive,get requests(){return requests;},revoke:()=>{valid=false;},close:async()=>{controller.abort();await rm(root,{recursive:true,force:true});}};
}
test("authenticated opaque private owner exports and imports real fixture bytes without numeric IDs",async()=>{
 const f=await fixture();try{
  let writes=0,code="";const payload=Uint8Array.of(4,8,15,16,23,42);
  const run=createPanelTransferCommand("gs",f.controller.signal,async(owner,profileId,signal)=>{
   expect(owner).toBe(qq);expect(profileId).toBe(2);expect(signal.aborted).toBe(false);
   return{uid,async verify(){},async read(){return payload;},async write(bytes){expect([...bytes]).toEqual([...payload]);writes++;return{state:"saved",added:1};}};
  });
  const context:TransferContext={profileOwner:f.issue("b".repeat(64),["game-settings"]),protocolMessage:message,message_type:"private",panelTransfer:{source:f.source,receive:f.receive,exportLevel:2,importLevel:2},reply:async(text)=>{code=/LPT1\.[A-Za-z0-9_.-]+/u.exec(text)![0];return true;}};
  const exporting=matchPanelTransferCommand("#导出面板数据 档案2")!;
  expect(await run(exporting,context)).toEqual([]);
  const importing=matchPanelTransferCommand(`#导入面板数据 ${code} 档案2`)!;
  expect(await run(importing,context)).toContain("已导入 1");expect(writes).toBe(1);
  expect(await run(importing,context)).toContain("已完成");expect(writes).toBe(1);
 }finally{await f.close();}
});
test("opaque transfer rejects forged capabilities, numeric fallback, mismatched private conversation and unauthorized operators",async()=>{
 const f=await fixture();try{
  let binds=0;const run=createPanelTransferCommand("gs",f.controller.signal,async()=>{binds++;throw Error("must not bind");});
  const parsed=matchPanelTransferCommand("#导出面板数据")!;
  const context:TransferContext={profileOwner:f.cap,protocolMessage:message,message_type:"private",panelTransfer:{source:f.source,receive:f.receive,exportLevel:2,importLevel:2},reply:async()=>true,isBotMaster:()=>true};
  expect(await run(parsed,context)).toContain("仅供当前");
  expect(await run(parsed,{...context,profileOwner:{...f.cap},self_id:1,user_id:2,privateCredentialSignal:f.controller.signal})).toContain("好友私聊");
  expect(await run(parsed,{...context,protocolMessage:{...message,conversation:{kind:"private",id:"another-user"}}})).toContain("好友私聊");
  expect(await run(parsed,{...context,protocolMessage:{...message,conversation:{kind:"group",id:"group"}}})).toContain("好友私聊");
  expect(await run(parsed,{...context,protocolMessage:{...message,actor:"another-actor"}})).toContain("好友私聊");
  expect(binds).toBe(0);
  expect(f.source.offer({...f.owner,profileOwner:undefined},Uint8Array.of(1))).toBeUndefined();
  expect(f.source.offer({...f.owner,qq:"12345"},Uint8Array.of(1))).toBeUndefined();
  const code=f.source.offer(f.owner,Uint8Array.of(1))!;
  expect((await f.receive(code,{...f.owner,profileOwner:f.issue("c".repeat(64))},f.controller.signal)).state).toBe("expired");
  expect((await f.receive(code,{...f.owner,profileOwner:f.issue("b".repeat(64),[],"another-private-conversation")},f.controller.signal)).state).toBe("expired");
  expect((await f.receive(code,{game:"gs",qq:"12345",uid},f.controller.signal)).state).toBe("expired");
 }finally{await f.close();}
});
test("revocation invalidates published code and denies acknowledgement of previously read bytes",async()=>{
 const f=await fixture();try{
  const code=f.source.offer(f.owner,Uint8Array.of(1,2))!;
  const claim=await f.receive(code,f.owner,f.controller.signal);expect(claim.state).toBe("ready");
  if(claim.state!=="ready")throw Error("missing claim");const requests=f.requests;
  f.revoke();expect(await claim.acknowledge(f.controller.signal)).toBe(false);expect(f.requests).toBe(requests);
  // A replacement authority cannot resurrect the source's revoked transfer record.
  const newController=new AbortController();const replacement=issueScopedBusinessIdentity({principal,protocolActor:message.actor,storageOwnerKey:qq,realmKey:"b".repeat(64),conversationKey:protocolConversationKey(message),authRevision:"new-revision",dataRoot:f.root,store:createProfileStore(f.root,{scopedOwner:qq}),current:()=>true,signal:newController.signal});
  expect((await f.receive(code,{...f.owner,profileOwner:replacement},newController.signal)).state).toBe("expired");newController.abort();
 }finally{await f.close();}
});
test("revocation during asynchronous archive bind or read prevents code publication",async()=>{
 for(const stage of ["bind","read"] as const){const f=await fixture();try{
  let replies=0,writes=0;const run=createPanelTransferCommand("gs",f.controller.signal,async()=>{
   if(stage==="bind")f.revoke();return{uid,async verify(){},async read(){f.revoke();return Uint8Array.of(1);},async write(){writes++;return{state:"saved",added:1};}};
  });
  const result=await run(matchPanelTransferCommand("#导出面板数据")!,{profileOwner:f.cap,protocolMessage:message,message_type:"private",panelTransfer:{source:f.source,receive:f.receive,exportLevel:1,importLevel:1},reply:async()=>{replies++;return true;}});
  expect(result).toBeUndefined();expect(replies).toBe(0);expect(writes).toBe(0);
 }finally{await f.close();}}
});
test("revocation while fetching cancels receipt delivery before bytes escape",async()=>{
 const f=await fixture();try{
  const code=f.source.offer(f.owner,Uint8Array.of(7))!;
  const receive=createPanelTransferReceiver({peers:[origin],async transport(url,init){const response=f.source.serve(new Request(url,init))!;f.revoke();return response;}});
  expect((await receive(code,f.owner,f.controller.signal)).state).toBe("unavailable");
 }finally{await f.close();}
});
