import {test,expect} from "bun:test";
import {mkdtemp,mkdir,readFile,readdir,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createProfileStore} from "../packages/account/index.ts";
import {issueScopedBusinessIdentity,resolveGameCommandIdentity,isScopedBusinessIdentity,matchesScopedBusinessIdentity} from "../lib/scoped-business-identity.ts";
import {createQqBotProfileCommands,qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import type {ProtocolIncomingMessage,ProtocolReplyPart} from "../lib/adapters/optional-protocol.ts";
const principal="a".repeat(64),owner=`qqbot_${principal}`,realm="b".repeat(64);
const login={stuid:"1234567",stoken:"fixture-stoken",mid:"fixture-mid",credentials:{cookie:"ltuid=1234567; cookie_token=fixture-cookie; ltoken=fixture-ltoken",stokenCookie:"stuid=1234567; stoken=fixture-stoken",ltoken:"fixture-ltoken"},
 roles:{gs:[{uid:"100000001",region:"cn_gf01",nickname:"fixture",gameBiz:"hk4e_cn",chosen:true}],sr:[],zzz:[]}};
const message=(actor="private",group=false):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"main",platform:"qq",account:"app"},actor,conversation:{kind:group?"group":"private",transportKind:group?"group":"c2c",id:group?"group":"private"},messageId:"fixture",parts:[]});
test("opaque capabilities are unforgeable and keep storage owner, archive namespace and credential contexts consistent",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-scoped-business-"));const c=new AbortController();let active=true;
 try{
  const numeric=createProfileStore(join(root,"numeric"));expect(()=>createProfileStore(root,{scopedOwner:"../unsafe"})).toThrow();
  await expect(numeric.openLoginSlot(owner)).rejects.toThrow();
  const store=createProfileStore(join(root,"scoped"),{scopedOwner:owner,current:()=>active});
  const scope=issueScopedBusinessIdentity({protocolActor:"fixture",authRevision:"private",principal,conversationKey:"fixture-conversation",realmKey:realm,store,dataRoot:join(root,"scoped"),storageOwnerKey:owner,current:()=>active,signal:c.signal});
  expect(isScopedBusinessIdentity(scope)).toBe(true);expect(isScopedBusinessIdentity({...scope})).toBe(false);
  expect(resolveGameCommandIdentity({profileOwner:scope},numeric)?.owner).toBe(owner);
  expect(resolveGameCommandIdentity({user_id:123},numeric)?.owner).toBe("123");expect(resolveGameCommandIdentity({},numeric)).toBeUndefined();
  expect(()=>resolveGameCommandIdentity({profileOwner:{...scope},user_id:123},numeric)).toThrow();
  const slot=await scope.store.openLoginSlot(owner);expect(slot.qq).toBe(owner);await scope.store.saveLogin(slot,login);
  expect((await scope.store.requestContext(owner,1,"gs")).qq).toBe(owner);expect(await scope.store.listIds(owner)).toEqual([1]);
  expect((await scope.store.listCheckinProfiles()).every(row=>row.qq===owner)).toBe(true);
  expect(await readFile(join(root,"scoped",`${owner}.yaml`),"utf8")).toContain(`qq: ${owner}`);
  await expect(scope.store.describe("1",1)).rejects.toThrow();await expect(scope.store.describe(`qqbot_${"c".repeat(64)}`,1)).rejects.toThrow();
  active=false;expect(scope.current()).toBe(false);expect(scope.signal.aborted).toBe(true);await expect(scope.store.describe(owner,1)).rejects.toThrow();
  active=true;expect(scope.current()).toBe(false);expect(()=>resolveGameCommandIdentity({profileOwner:scope},numeric)).toThrow();
 }finally{c.abort();await rm(root,{recursive:true,force:true});}
});
test("scoped account write guard is rechecked after awaited verification, before publication",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-scoped-commit-"));let active=true;const signal=new AbortController().signal;
 try{
  const scoped=createProfileStore(root,{scopedOwner:owner,current:()=>active}),inspect=createProfileStore(root,{scopedOwner:owner});
  const slot=await scoped.openLoginSlot(owner);await scoped.saveLogin(slot,login);const before=await readFile(join(root,`${owner}.yaml`));
  const source=await scoped.checkinAccountContext(owner,1);
  await expect(scoped.clearLogin(owner,1,{revision:source.revision,signal,canCommit:()=>true,verify:async()=>{await Promise.resolve();active=false;}})).rejects.toThrow();
  expect(await readFile(join(root,`${owner}.yaml`))).toEqual(before);expect((await inspect.describe(owner,1)).loggedIn).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
});
test("QQBot resolves confirmed scoped profiles, migrates only private legacy owner and permanently revokes detached capabilities",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-scope-")),directory=join(root,"profiles"),p=message(),g=message("group-actor",true);const out:string[]=[];
 const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:"accepted" as const};};const signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory,login:async()=>login});
 try{
  const oldPath=join(directory,qqBotProfilePrincipal(p));await mkdir(oldPath,{recursive:true,mode:0o700});
  const legacy=createProfileStore(oldPath);await legacy.saveLogin(await legacy.openLoginSlot("1"),login);
  const scope=await h.resolveProfileScope(p,signal);expect(scope).toBeDefined();expect(scope!.owner).toBe(`qqbot_${qqBotProfilePrincipal(p)}`);
  expect((await scope!.store.describe(scope!.owner,1)).loggedIn).toBe(true);expect(await readdir(oldPath)).not.toContain("1.yaml");
  const publicGroup=(await h.resolveProfileScope(g,signal))!;expect(publicGroup.owner).not.toBe(scope!.owner);await expect(publicGroup.store.describe(publicGroup.owner,1)).rejects.toThrow();expect(await h.resolveProfileScope(g,signal,{requireLinked:true})).toBeUndefined();
  const pair=async(target=g)=>{await h(p,"#关联档案",signal,send);const code=out.at(-1)!.match(/[a-f0-9]{32}/u)![0];await h(target,`#关联档案 ${code}`,signal,send);await h(p,`#确认关联 ${code}`,signal,send);await h(p,`#确认关联 ${code}`,signal,send);};
  await pair();const linked=(await h.resolveProfileScope(g,signal))!;expect(linked.owner).toBe(scope!.owner);expect(linked.dataRoot).toBe(scope!.dataRoot);
  const anotherMessage={...p,messageId:"another-message"};expect(await h.resolveProfileScope(anotherMessage,signal)).toBe(scope);
  expect(linked.conversationKey).not.toBe(scope!.conversationKey);
  const anotherGroup={...g,conversation:{...g.conversation,id:"another-group"}};
  const publicOther=(await h.resolveProfileScope(anotherGroup,signal))!;expect(publicOther.owner).not.toBe(scope!.owner);await expect(publicOther.store.describe(publicOther.owner,1)).rejects.toThrow();
  await pair(anotherGroup);const secondGroup=(await h.resolveProfileScope(anotherGroup,signal))!;expect(secondGroup).not.toBe(linked);expect(secondGroup.owner).toBe(linked.owner);expect(secondGroup.conversationKey).not.toBe(linked.conversationKey);
  const other=(await h.resolveProfileScope(message("different"),signal))!;expect(other.owner).not.toBe(scope!.owner);expect(other.dataRoot).not.toBe(scope!.dataRoot);
  await h(p,`#解除关联 ${qqBotProfilePrincipal(g)}`,signal,send);expect(linked.signal.aborted).toBe(true);await expect(linked.store.describe(linked.owner,1)).rejects.toThrow();
  await pair();expect(linked.current()).toBe(false);const relinked=(await h.resolveProfileScope(g,signal))!;expect(relinked.current()).toBe(true);expect(relinked).not.toBe(linked);expect(relinked.authRevision).not.toBe(linked.authRevision);
  await h.withProfileScope(p,signal,async cap=>{expect(cap).toBe(scope!);});expect(await h.resolveProfileScope(p,signal)).toBe(scope);
  const restarted=(await h.resolveProfileScope(p,new AbortController().signal))!;expect(restarted).not.toBe(scope);expect(restarted.authRevision).toBe(scope!.authRevision);
  await h.close();expect(scope!.signal.aborted).toBe(true);expect(restarted.signal.aborted).toBe(true);expect(relinked.signal.aborted).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("revocation suppresses an already pending profile read and reflected method access remains guarded",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-scoped-pending-"));let active=true;
 try{
  const store=createProfileStore(root,{scopedOwner:owner,current:()=>active});await store.saveLogin(await store.openLoginSlot(owner),login);
  const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const controlled={...store,describe:async(...args:Parameters<typeof store.describe>)=>{const value=await store.describe(...args);ready.resolve();await release.promise;return value;}};
  const scope=issueScopedBusinessIdentity({protocolActor:"fixture",authRevision:"private",principal,conversationKey:"fixture-conversation",realmKey:realm,store:controlled,dataRoot:root,storageOwnerKey:owner,current:()=>active,signal:new AbortController().signal});
  const pending=scope.store.describe(owner,1);await ready.promise;active=false;release.resolve();await expect(pending).rejects.toThrow();
  const reflected=Object.getOwnPropertyDescriptor(scope.store,"describe")!.value as typeof store.describe;
  await expect(reflected(owner,1)).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
});

test("profile scope cache shares concurrent messages and evicts the least recently used live scope",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-scope-lru-"));const signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory:join(root,"profiles")});
 try{
  const first=message("first"),second=message("second");
  const [a,b]=await Promise.all([h.resolveProfileScope(first,signal),h.resolveProfileScope({...first,messageId:"next"},signal)]);expect(a).toBe(b);
  const old=(await h.resolveProfileScope(second,signal))!;
  for(let i=0;i<510;i++)await h.resolveProfileScope(message(`warm-${i}`),signal);
  expect(await h.resolveProfileScope(first,signal)).toBe(a);
  await h.resolveProfileScope(message("evict"),signal);expect(old.signal.aborted).toBe(true);expect(a!.current()).toBe(true);
  const replacement=await h.resolveProfileScope(second,signal);expect(replacement).not.toBe(old);expect(replacement!.current()).toBe(true);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
},20_000);

test("cached capability abort also stops an already pending account write before publication",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-scope-abort-write-"));const signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory:join(root,"profiles")});
 try{
  const cap=(await h.resolveProfileScope(message(),signal))!;await cap.store.saveLogin(await cap.store.openLoginSlot(cap.owner),login);
  const file=join(cap.dataRoot,`${cap.owner}.yaml`),before=await readFile(file),source=await cap.store.checkinAccountContext(cap.owner,1);
  await expect(cap.store.clearLogin(cap.owner,1,{revision:source.revision,signal,canCommit:()=>true,verify:async()=>cap.abort()})).rejects.toThrow();
  expect(await readFile(file)).toEqual(before);expect(await h.resolveProfileScope(message(),signal)).not.toBe(cap);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("scoped operator grants come only from issuer policy, are copied immutably, and expire with the capability",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-scope-permissions-"));const signal=new AbortController().signal;
 const store=createProfileStore(root,{scopedOwner:owner}),permissions:("game-settings"|"host-maintenance")[]=["game-settings"];
 try{
  const cap=issueScopedBusinessIdentity({protocolActor:"fixture",authRevision:"private",realmKey:realm,principal,conversationKey:"fixture",store,dataRoot:root,storageOwnerKey:owner,current:()=>true,signal,permissions});
  expect(cap.allows("game-settings")).toBe(true);expect(cap.allows("host-maintenance")).toBe(false);permissions.push("host-maintenance");expect(cap.allows("host-maintenance")).toBe(false);
  expect(resolveGameCommandIdentity({user_id:123},store)!.allows("game-settings")).toBe(false);
  expect(()=>resolveGameCommandIdentity({profileOwner:{...cap,allows:()=>true},user_id:123},store)).toThrow();
  cap.abort();expect(cap.allows("game-settings")).toBe(false);
  let grant=false;const h=createQqBotProfileCommands({directory:join(root,"profiles"),permissions:()=>grant?["game-settings"]:[]});
  try{
   const forged={...message(),isMaster:true,role:"owner",permissions:["game-settings"]};
   const regular=(await h.resolveProfileScope(forged,signal))!;expect(regular.allows("game-settings")).toBe(false);
   grant=true;const operator=(await h.resolveProfileScope(message(),signal))!;expect(operator).not.toBe(regular);expect(regular.signal.aborted).toBe(true);expect(operator.allows("game-settings")).toBe(true);
   grant=false;const revoked=(await h.resolveProfileScope(message(),signal))!;expect(revoked).not.toBe(operator);expect(operator.allows("game-settings")).toBe(false);expect(revoked.allows("game-settings")).toBe(false);
  }finally{await h.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});

test("explicit group operator authority does not require or inherit a linked game account",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-unbound-operator-"));const signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),permissions:m=>m.actor==="operator"?["game-settings"]:[]});
 try{
  const group=message("operator",true),cap=(await h.resolveProfileScope(group,signal))!;
  expect(cap).toBeDefined();expect(cap.allows("game-settings")).toBe(true);expect(cap.principal).toBe(qqBotProfilePrincipal(group));expect(cap.authRevision).toBe("unlinked");
  await expect(cap.store.describe(cap.owner,1)).rejects.toThrow();
  const privateCap=(await h.resolveProfileScope(message("operator"),signal))!;expect(privateCap.owner).not.toBe(cap.owner);
  const ordinary=(await h.resolveProfileScope(message("ordinary",true),signal))!;expect(ordinary.allows("game-settings")).toBe(false);expect(ordinary.owner).not.toBe(cap.owner);await expect(ordinary.store.describe(ordinary.owner,1)).rejects.toThrow();
  expect(await h.resolveProfileScope({...group,messageId:"second"},signal)).toBe(cap);
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});

test("an authentic capability cannot be replayed by another actor or protocol realm in the same group",async()=>{
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-actor-proof-")),signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),permissions:()=>["host-maintenance"]});
 try{
  const origin=message("operator-one",true),cap=(await h.resolveProfileScope(origin,signal))!;
  expect(cap.protocolActor).toBe(origin.actor);expect(matchesScopedBusinessIdentity(cap,origin)).toBe(true);
  for(const other of [{...origin,actor:"operator-two"},{...origin,scope:{...origin.scope,account:"other-app"}},{...origin,conversation:{...origin.conversation,parentId:"other-parent"}}]){
   expect(matchesScopedBusinessIdentity(cap,other)).toBe(false);expect(()=>resolveGameCommandIdentity({profileOwner:cap,protocolMessage:other},cap.store)).toThrow();
  }
 }finally{await h.close();await rm(root,{recursive:true,force:true});}
});
