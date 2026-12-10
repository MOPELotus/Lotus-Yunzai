import {test,expect} from "bun:test";
import {Database} from "bun:sqlite";
import {mkdtemp,mkdir,chmod,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createQqBotProfileCommands,qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import type {ProtocolIncomingMessage,ProtocolReplyPart} from "../lib/adapters/optional-protocol.ts";
const message=(actor:string,group=true,id="group"):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"fixture",account:"app"},actor,conversation:{kind:group?"group":"private",transportKind:group?"group":"c2c",id:group?id:actor},messageId:"event",parts:[]});
const login={stuid:"1234567",stoken:"fixture-stoken",mid:"fixture-mid",credentials:{cookie:"ltuid=1234567; cookie_token=fixture-secret; ltoken=fixture-ltoken",stokenCookie:"stuid=1234567; stoken=fixture-stoken",ltoken:"fixture-ltoken"},roles:{gs:[{uid:"100000001",region:"cn_gf01",gameBiz:"hk4e_cn",nickname:"fixture",chosen:true}],sr:[],zzz:[]}};
const signal=new AbortController().signal;
function pairing(h:ReturnType<typeof createQqBotProfileCommands>){
 const out:string[]=[];const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:"accepted" as const};};
 const claim=async(p:ProtocolIncomingMessage,g:ProtocolIncomingMessage)=>{await h(p,"#关联档案",signal,send);const code=out.at(-1)!.match(/[a-f0-9]{32}/u)![0];await h(g,`#关联档案 ${code}`,signal,send);return code;};
 return{send,out,claim,async pair(p:ProtocolIncomingMessage,g:ProtocolIncomingMessage){const code=await claim(p,g);await h(p,`#确认关联 ${code}`,signal,send);await h(p,`#确认关联 ${code}`,signal,send);}};
}
test("member and bot removal revoke only targeted raw authorizations and persist epochs across restart with event deduplication",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-raw-revoke-"));let h=createQqBotProfileCommands({directory:root});
 const a=message("a"),b=message("b"),elsewhere=message("a",true,"other"),crossApp={...a,scope:{...a.scope,account:"other-app"}};
 try{
  const cap=(await h.resolveProfileScope(a,signal))!,peer=(await h.resolveProfileScope(b,signal))!,other=(await h.resolveProfileScope(elsewhere,signal))!,foreign=(await h.resolveProfileScope(crossApp,signal))!;
  expect(await h.revokeProtocolScope(a.scope,a.conversation,a.actor,{eventId:"member-remove-one"})).toBe(true);
  expect(cap.signal.aborted).toBe(true);expect(peer.current()).toBe(true);expect(other.current()).toBe(true);expect(foreign.current()).toBe(true);
  const renewed=(await h.resolveProfileScope(a,signal))!;expect(renewed.authRevision).not.toBe(cap.authRevision);expect(await h.resolveProfileScope(a,signal,{requireLinked:true})).toBeUndefined();
  const revision=renewed.authRevision;await h.close();h=createQqBotProfileCommands({directory:root});
  const restored=(await h.resolveProfileScope(a,signal))!,survivor=(await h.resolveProfileScope(elsewhere,signal))!,second=(await h.resolveProfileScope(b,signal))!;
  expect(restored.authRevision).toBe(revision);expect(await h.revokeProtocolScope(a.scope,a.conversation,a.actor,{eventId:"member-remove-one"})).toBe(false);expect(restored.current()).toBe(true);
  await h.revokeProtocolScope(a.scope,a.conversation,undefined,{eventId:"bot-remove-one"});expect(restored.signal.aborted).toBe(true);expect(second.signal.aborted).toBe(true);expect(survivor.current()).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
test("removing a member invalidates pending confirmations; friend deletion revokes outward links while preserving private credentials",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-linked-revoke-"));const h=createQqBotProfileCommands({directory:root}),p=message("private-a",false),q=message("private-b",false),g=message("member-a"),gOther=message("member-a",true,"other"),peer=message("member-b");const flow=pairing(h);
 try{
  const owner=(await h.resolveProfileScope(p,signal))!,otherOwner=(await h.resolveProfileScope(q,signal))!;
  await owner.store.saveLogin(await owner.store.openLoginSlot(owner.owner),login);await otherOwner.store.saveLogin(await otherOwner.store.openLoginSlot(otherOwner.owner),login);
  await flow.pair(p,g);await flow.pair(p,gOther);await flow.pair(q,peer);
  const linked=(await h.resolveProfileScope(g,signal))!,independent=(await h.resolveProfileScope(gOther,signal))!,other=(await h.resolveProfileScope(peer,signal))!;
  const pendingGroup=message("pending-member"),code=await flow.claim(p,pendingGroup);
  await h.revokeProtocolScope(pendingGroup.scope,pendingGroup.conversation,pendingGroup.actor,{eventId:"pending-remove"});await h(p,`#确认关联 ${code}`,signal,flow.send);expect(flow.out.at(-1)).toContain("无效");
  await h.revokeProtocolScope(g.scope,g.conversation,g.actor,{eventId:"member-remove"});expect(linked.current()).toBe(false);expect(independent.current()).toBe(true);expect(other.current()).toBe(true);expect(owner.current()).toBe(true);
  expect(await h.resolveProfileScope(g,signal,{requireLinked:true})).toBeUndefined();await flow.pair(p,g);const relinked=(await h.resolveProfileScope(g,signal))!;expect(relinked.authRevision).not.toBe(linked.authRevision);
  const file=join(owner.dataRoot,`${owner.owner}.yaml`),before=await readFile(file);
  await h.revokeProtocolScope(p.scope,p.conversation,p.actor,{eventId:"friend-delete"});expect(owner.signal.aborted).toBe(true);expect(independent.signal.aborted).toBe(true);expect(relinked.signal.aborted).toBe(true);expect(other.current()).toBe(true);expect(await readFile(file)).toEqual(before);
  const fresh=(await h.resolveProfileScope(p,signal))!;expect((await fresh.store.describe(fresh.owner,1)).loggedIn).toBe(true);expect(await h.resolveProfileScope(gOther,signal,{requireLinked:true})).toBeUndefined();
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
test("guild and channel removal respect real parent membership and actor boundaries",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-guild-revoke-")),h=createQqBotProfileCommands({directory:root});
 const channel=(actor:string,id:string,guild="guild"):ProtocolIncomingMessage=>({...message(actor),conversation:{kind:"channel",transportKind:"guild",id,parentId:guild}});
 const a=channel("member-a","one"),aTwo=channel("member-a","two"),b=channel("member-b","one"),outside=channel("member-a","else","other-guild");
 try{
  const caps=await Promise.all([a,aTwo,b,outside].map(m=>h.resolveProfileScope(m,signal)));
  await h.revokeProtocolGuild(a.scope,"guild",a.actor,{eventId:"guild-member-remove"});expect(caps[0]!.signal.aborted).toBe(true);expect(caps[1]!.signal.aborted).toBe(true);expect(caps[2]!.current()).toBe(true);expect(caps[3]!.current()).toBe(true);
  const restored=(await h.resolveProfileScope(a,signal))!,second=(await h.resolveProfileScope(aTwo,signal))!;
  await h.revokeProtocolScope(a.scope,a.conversation,undefined,{eventId:"channel-delete"});expect(restored.signal.aborted).toBe(true);expect(caps[2]!.signal.aborted).toBe(true);expect(second.current()).toBe(true);
  await h.revokeProtocolGuild(a.scope,"guild",undefined,{eventId:"guild-delete"});expect(second.signal.aborted).toBe(true);expect(caps[3]!.current()).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
test("legacy links are revoked lazily by their actual conversation without deleting unrelated links",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-legacy-revoke-"));await mkdir(root,{recursive:true,mode:0o700});const p=message("private",false),a=message("member",true,"one"),b=message("member",true,"two");
 const path=join(root,"links.sqlite"),db=new Database(path);db.exec("CREATE TABLE links(alias TEXT PRIMARY KEY,realm TEXT NOT NULL,owner TEXT NOT NULL,group_id TEXT NOT NULL)");
 const realm=JSON.stringify([a.scope.adapter,a.scope.instance,a.scope.platform??null,a.scope.account]);
 for(const m of [a,b])db.query("INSERT INTO links VALUES(?,?,?,?)").run(qqBotProfilePrincipal(m),realm,qqBotProfilePrincipal(p),m.conversation.id);db.close();await chmod(path,0o600);
 let h=createQqBotProfileCommands({directory:root});
 try{
  await h.revokeProtocolScope(a.scope,a.conversation,undefined,{eventId:"legacy-bot-remove"});expect(await h.resolveProfileScope(a,signal,{requireLinked:true})).toBeUndefined();
  expect((await h.resolveProfileScope(b,signal,{requireLinked:true}))!.owner).toBe(`qqbot_${qqBotProfilePrincipal(p)}`);
  const fresh=(await h.resolveProfileScope(a,signal))!.authRevision;await h.close();h=createQqBotProfileCommands({directory:root});expect((await h.resolveProfileScope(a,signal))!.authRevision).toBe(fresh);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
test("manual binding then unlinking cannot restore the earlier raw public authorization revision",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-binding-epoch-"));let h=createQqBotProfileCommands({directory:root});const p=message("private",false),g=message("member"),flow=pairing(h);
 try{
  const raw=(await h.resolveProfileScope(g,signal))!;await flow.pair(p,g);const linked=(await h.resolveProfileScope(g,signal))!;
  await h(p,`#解除关联 ${qqBotProfilePrincipal(g)}`,signal,flow.send);const next=(await h.resolveProfileScope(g,signal))!;expect(next.authRevision).not.toBe(raw.authRevision);expect(next.authRevision).not.toBe(linked.authRevision);
  const revision=next.authRevision;await h.close();h=createQqBotProfileCommands({directory:root});expect((await h.resolveProfileScope(g,signal))!.authRevision).toBe(revision);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("type-absent channel deletion persists a guild/channel projection and leaves other real channels authorized",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-channel-projection-"));let h=createQqBotProfileCommands({directory:root});
 const p=message("private",false),a:ProtocolIncomingMessage={...message("member"),conversation:{kind:"channel",transportKind:"guild",id:"one",parentId:"guild"}},b={...a,conversation:{...a.conversation,id:"two"}};const flow=pairing(h);
 try{
  await flow.pair(p,a);await flow.pair(p,b);const first=(await h.resolveProfileScope(a,signal))!,other=(await h.resolveProfileScope(b,signal))!;
  // Only actual notice fields are needed; no fabricated conversation or assumed channel type enters this API.
  expect(await h.revokeProtocolChannel(a.scope,"guild","one",{eventId:"channel-delete-without-type"})).toBe(true);expect(first.signal.aborted).toBe(true);expect(other.current()).toBe(true);expect(await h.resolveProfileScope(a,signal,{requireLinked:true})).toBeUndefined();
  const replacement=(await h.resolveProfileScope(a,signal))!;expect(replacement.authRevision).not.toBe(first.authRevision);const revision=replacement.authRevision;
  await h.close();h=createQqBotProfileCommands({directory:root});const restored=(await h.resolveProfileScope(a,signal))!,second=(await h.resolveProfileScope(b,signal,{requireLinked:true}))!;
  expect(restored.authRevision).toBe(revision);expect(second.owner).toBe(`qqbot_${qqBotProfilePrincipal(p)}`);
  expect(await h.revokeProtocolChannel(a.scope,"guild","one",{eventId:"channel-delete-without-type"})).toBe(false);expect(restored.current()).toBe(true);expect(second.current()).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("failed epoch writes abort live scopes immediately, retain a private retry journal and recover before restart authorization",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-revoke-failure-"));let h=createQqBotProfileCommands({directory:root});const a=message("a"),b=message("b");let lock:Database|undefined;
 try{
  const cap=(await h.resolveProfileScope(a,signal))!,other=(await h.resolveProfileScope(b,signal))!;
  lock=new Database(join(root,"links.sqlite"));lock.exec("BEGIN IMMEDIATE");
  const pending=h.revokeProtocolScope(a.scope,a.conversation,a.actor,{eventId:"write-failure"});
  await expect(pending).rejects.toThrow();expect(cap.signal.aborted).toBe(true);expect(other.current()).toBe(true);
  const journal=await import('node:fs/promises').then(fs=>fs.readdir(join(root,'.revocations')));expect(journal.filter(name=>name.endsWith('.json'))).toHaveLength(1);
  expect(await h.resolveProfileScope(a,signal)).toBeUndefined();
  await h.close();h=createQqBotProfileCommands({directory:root});
  let restoredWhileLocked=false;try{restoredWhileLocked=!!await h.resolveProfileScope(a,signal);}catch{}expect(restoredWhileLocked).toBe(false);
  await h.close();lock.exec("ROLLBACK");lock.close();lock=undefined;
  h=createQqBotProfileCommands({directory:root});const restored=(await h.resolveProfileScope(a,signal))!;expect(restored).toBeDefined();expect(restored.authRevision).not.toBe(cap.authRevision);
  expect(await h.revokeProtocolScope(a.scope,a.conversation,a.actor,{eventId:"write-failure"})).toBe(false);expect(restored.current()).toBe(true);
  expect(await import('node:fs/promises').then(fs=>fs.readdir(join(root,'.revocations')))).toEqual([]);
 }finally{if(lock){lock.exec("ROLLBACK");lock.close();}await h.close();await rm(root,{recursive:true,force:true});}
},20_000);

test('confirmed alias enumeration requires the exact manager-issued capability and never exposes other owners or realms',async()=>{
 const root=await mkdtemp(join(tmpdir(),'lotus-qqbot-confirmed-alias-')),h=createQqBotProfileCommands({directory:root}),p=pairing(h);
 const privateA=message('private-a',false),privateB=message('private-b',false),a=message('a'),another=message('alias-a',true,'other'),b=message('b');
 try{
  await p.pair(privateA,a);await p.pair(privateA,another);await p.pair(privateB,b);
  const cap=(await h.resolveProfileScope(a,signal))!,aliases=await h.confirmedAliases(cap,signal);expect(aliases.map(x=>x.actor).sort()).toEqual(['a','alias-a']);expect(aliases.every(x=>!('store'in x)&&!('owner'in x))).toBe(true);
  expect(await h.confirmedAliases({...cap},signal)).toEqual([]);
  const target=aliases.find(x=>x.actor==='alias-a')!;expect((await target.resolveIdentity(signal))!.owner).toBe(cap.owner);
  await h(privateA,`#解除关联 ${qqBotProfilePrincipal(another)}`,signal,p.send);expect(target.current()).toBe(false);await expect(target.resolveIdentity(signal)).rejects.toThrow();expect(cap.current()).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
