import { expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "../packages/account/index.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { mayManageGameSettings, gameSettingsContextCurrent } from "../lib/scoped-game-settings.ts";
import { createGameCharacterAliasCommands, matchGameCharacterAliasCommand } from "../lib/game-character-aliases.ts";
import { createArkCustomRankSessions } from "../lib/ark-custom-rank.ts";
import { createArkRankCommand, matchArkRankCommand } from "../lib/ark-custom-rank-command.ts";
import { lockFile } from "../lib/file-lock.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
const principal="a".repeat(64), owner=`qqbot_${principal}`;
const message:ProtocolIncomingMessage={scope:{adapter:"qqbot",instance:"main",account:"app"},conversation:{kind:"group",id:"group-opaque"},actor:"actor-opaque",messageId:"incoming",parts:[]};
async function fixture() {
 const root=await mkdtemp(join(tmpdir(),"lotus-game-settings-"));let active=true;
 const store=createProfileStore(root,{scopedOwner:owner,current:()=>active});
 const issue=(permissions:readonly "game-settings"[]=[])=>issueScopedBusinessIdentity({principal,protocolActor:message.actor,authRevision:"fixture-revision",storageOwnerKey:owner,realmKey:"b".repeat(64),conversationKey:protocolConversationKey(message),dataRoot:root,store,current:()=>active,signal:new AbortController().signal,permissions});
 return{root,issue,revoke:()=>{active=false;},close:()=>rm(root,{recursive:true,force:true})};
}
test("game settings require explicit authenticated operator capability; forged masters cannot fall back",async()=>{
 const f=await fixture();try{
  const ordinary=f.issue(),operator=f.issue(["game-settings"]);
  expect(mayManageGameSettings({profileOwner:ordinary,user_id:1,isBotMaster:()=>true})).toBe(false);
  expect(mayManageGameSettings({profileOwner:{...operator},user_id:1,isBotMaster:()=>true})).toBe(false);
  expect(mayManageGameSettings({profileOwner:operator})).toBe(true);
  expect(mayManageGameSettings({profileOwner:operator,protocolMessage:message})).toBe(true);
  const otherActor={...message,actor:"another-actor"};
  expect(mayManageGameSettings({profileOwner:operator,protocolMessage:otherActor,user_id:1,isBotMaster:()=>true})).toBe(false);
  expect(gameSettingsContextCurrent({profileOwner:operator,protocolMessage:otherActor})).toBe(false);
  expect(gameSettingsContextCurrent({profileOwner:operator,protocolMessage:{...message,conversation:{...message.conversation,id:"another-group"}}})).toBe(false);
  expect(mayManageGameSettings({protocolMessage:message,user_id:1,isBotMaster:()=>true})).toBe(false);
  expect(mayManageGameSettings({profileOwner:operator,isDelegated:true})).toBe(false);
  const run=createGameCharacterAliasCommands(lockFile,new AbortController().signal,f.root,{resourceRoot:process.cwd()});
  const intent=matchGameCharacterAliasCommand("*别名设置 希儿 测试蝴蝶")!;
  expect(await run(intent,{profileOwner:ordinary})).toContain("主人");
  expect(await run(intent,{profileOwner:operator,protocolMessage:otherActor})).toBeUndefined();
  expect(await run(intent,{profileOwner:operator,protocolMessage:message})).toContain("已添加");
  const saved=await readFile(join(f.root,"config/character-aliases/alias_sr.cfg"),"utf8");expect(saved).toContain("测试蝴蝶");
  f.revoke();expect(await run(intent,{profileOwner:operator})).toBeUndefined();
  expect(await readFile(join(f.root,"config/character-aliases/alias_sr.cfg"),"utf8")).toBe(saved);
 }finally{await f.close();}
});
test("opaque Ark rank records require actual delivered ID, conversation, actor and current capability",async()=>{
 const f=await fixture();try{
  const scope=f.issue(["game-settings"]),context={profileOwner:scope,protocolMessage:message};const sessions=createArkCustomRankSessions();
  let fetched=0;const image={type:"image" as const,file:Uint8Array.of(1)};
  const run=createArkRankCommand("sr",new AbortController().signal,{resolveCharacter:async()=>({id:1102,name:"希儿"}),renderRank:async()=>image,renderPanel:async()=>image},{sessions,readToken:async()=>"fixture-token",fetchRank:async()=>({queryId:"a".repeat(32),title:"rank",rows:[{uid:"12****678",score:1,talent:{},sets:{}}]}),fetchPanel:async()=>{fetched++;return{snapshot:{}};}});
  const reply=await run(matchArkRankCommand("*自定义希儿排行 等级=80")!,context);
  expect(typeof reply==="object" && "type" in reply ? reply.type : undefined).toBe("protocol-delivery");if(typeof reply!=="object" || !("type" in reply) || reply.type!=="protocol-delivery")throw Error("missing receipt callback");
  const receipt={id:"rank:opaque:001",actor:message.actor,scope:message.scope,conversation:message.conversation,conversationKey:scope.conversationKey};
  const quoted={...context,protocolMessage:{...message,replyTo:receipt.id}};
  await reply.onDelivered({...receipt,actor:"other"});expect(sessions.find(quoted)).toBeUndefined();
  await reply.onDelivered({...receipt,conversationKey:"other"});expect(sessions.find(quoted)).toBeUndefined();
  await reply.onDelivered(receipt);expect(sessions.find(quoted)?.authorizedBy).toBe(owner);
  expect(sessions.find({...quoted,protocolMessage:{...quoted.protocolMessage,actor:"other"}})).toBeUndefined();
  expect(await run(matchArkRankCommand("*排行面板1")!,quoted)).toEqual(image);expect(fetched).toBe(1);
  f.revoke();expect(await run(matchArkRankCommand("*排行面板1")!,quoted)).toBeDefined();expect(fetched).toBe(1);expect(sessions.find(quoted)).toBeUndefined();
 }finally{await f.close();}
});
