import {test,expect} from "bun:test";
import {mkdtemp,rm,readFile,lstat,readdir,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createQqBotProfileCommands,qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import {createQqBotGroupProfiles} from "../lib/adapters/qqbot-group-profiles.ts";
import type {ProtocolIncomingMessage,ProtocolReplyPart} from "../lib/adapters/optional-protocol.ts";
const message=(actor:string,group=false,id="group"):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"fixture",account:"app"},actor,conversation:{kind:group?"group":"private",transportKind:group?"group":"c2c",id:group?id:`private-${actor}`},messageId:"fixture",parts:[]});
const login=(uid:string)=>({stuid:"1234567",stoken:"fixture-stoken",mid:"fixture-mid",credentials:{cookie:"ltuid=1234567; cookie_token=fixture-secret; ltoken=fixture-ltoken",stokenCookie:"stuid=1234567; stoken=fixture-stoken",ltoken:"fixture-ltoken"},roles:{gs:[{uid,region:"cn_gf01",gameBiz:"hk4e_cn",nickname:"fixture",chosen:true}],sr:[],zzz:[]}});
async function fixture(operator=false){
 const root=await mkdtemp(join(tmpdir(),"lotus-qqbot-group-profiles-")),signal=new AbortController().signal;
 const h=createQqBotProfileCommands({directory:join(root,"profiles"),permissions:m=>operator&&m.actor==="member-one"?["game-settings"]:[]}),out:string[]=[];
 const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:"accepted" as const};};
 const pair=async(p:ProtocolIncomingMessage,g:ProtocolIncomingMessage)=>{await h(p,"#关联档案",signal,send);const code=out.at(-1)!.match(/[a-f0-9]{32}/u)![0];await h(g,`#关联档案 ${code}`,signal,send);await h(p,`#确认关联 ${code}`,signal,send);await h(p,`#确认关联 ${code}`,signal,send);};
 const p1=message("private-one"),p2=message("private-two"),g1=message("member-one",true),g2=message("member-two",true);
 const a=(await h.resolveProfileScope(p1,signal))!,b=(await h.resolveProfileScope(p2,signal))!;
 await a.store.saveLogin(await a.store.openLoginSlot(a.owner),login("100000001"));await b.store.saveLogin(await b.store.openLoginSlot(b.owner),login("100000002"));
 await pair(p1,g1);await pair(p2,g2);const scope=(await h.resolveProfileScope(g1,signal))!;
 return{root,signal,h,pair,p1,p2,g1,g2,a,b,scope,send,async close(){await h.close();await rm(root,{recursive:true,force:true});}};
}
test("server members yield only associated public selected roles, with coalesced membership checks and live role/link revocation",async()=>{
 const f=await fixture();let reads=0,clock=0;let members=[{actor:"member-one"},{actor:"member-two"},{actor:"unlinked"}];const resolved:string[]=[];
 const provider=createQqBotGroupProfiles({origin:f.g1,profileScope:f.scope,signal:f.signal,stateDirectory:join(f.root,"group-state"),clock:()=>clock,
 readMembers:async()=>{reads++;return{members,complete:true};},resolveScope:async(origin,signal,requirements)=>{resolved.push(origin.actor);return f.h.resolveProfileScope(origin,signal,requirements);}});
 try{
  const rows=(await provider.list("gs"))!;expect(rows.map(row=>row.role.uid)).toEqual(["100000001","100000002"]);expect(provider.complete).toBe(true);expect(reads).toBe(2);
  expect(JSON.stringify(rows)).not.toContain("fixture-secret");expect(rows.every(row=>!("store"in row)&&!("account"in row))).toBe(true);expect(resolved).not.toContain("private-two");
  await Promise.all(rows.map(row=>row.verify()));expect(reads).toBe(2);
  const role=await f.b.store.roleCatalog(f.b.owner,1);await f.b.store.saveRoles(f.b.owner,1,role.revision,login("100000003").roles);
  await expect(rows[1]!.verify()).rejects.toThrow();
  const latest=(await provider.list("gs"))!;expect(latest[1]!.role.uid).toBe("100000003");
  await f.h(f.p2,`#解除关联 ${qqBotProfilePrincipal(f.g2)}`,f.signal,f.send);expect(latest[1]!.current()).toBe(false);await expect(latest[1]!.verify()).rejects.toThrow();
  expect((await provider.list("gs"))!.map(row=>row.owner)).toEqual([f.scope.owner]);
  await f.pair(f.p2,f.g2);const restored=(await provider.list("gs"))!;members=[{actor:"member-one"}];clock=2000;await expect(restored[1]!.verify()).rejects.toThrow();
  expect(reads).toBeGreaterThan(1);expect(restored[1]!.current()).toBe(false);
 }finally{await f.close();}
});
test("group visibility is shared by conversation, persisted privately, and each member changes only their own owner",async()=>{
 const f=await fixture();const stateDirectory=join(f.root,"group-state"),readMembers=async()=>({members:[{actor:"member-one"},{actor:"member-two"}],complete:true});
 const make=(origin:ProtocolIncomingMessage,profileScope:typeof f.scope)=>createQqBotGroupProfiles({origin,profileScope,signal:f.signal,stateDirectory,readMembers,resolveScope:f.h.resolveProfileScope});
 try{
  const first=make(f.g1,f.scope),other=make(f.g2,(await f.h.resolveProfileScope(f.g2,f.signal))!);expect(first.stateKey).toBe(other.stateKey);
  expect(await first.setVisibility("gs",false)).toBe(true);expect((await other.list("gs"))!.map(row=>row.owner)).toEqual([f.b.owner]);
  expect(await other.isVisible("gs",f.a.owner)).toBe(false);expect(await other.setVisibility("gs",false)).toBe(true);expect(await first.list("gs")).toEqual([]);
  expect(await first.setVisibility("gs",true)).toBe(true);expect((await first.list("gs"))!.map(row=>row.owner)).toEqual([f.a.owner]);
  const file=join(stateDirectory,first.stateKey,"visibility.json"),saved=JSON.parse(await readFile(file,"utf8"));expect(saved.games.gs).toEqual({[f.a.owner]:true,[f.b.owner]:false});expect((await lstat(file)).mode&0o777).toBe(0o600);
  expect(await make(f.g1,f.scope).isVisible("gs",f.b.owner)).toBe(false);
 }finally{await f.close();}
});

test("group feature switches require explicit operator permission and preserve self-visibility preferences",async()=>{
 const f=await fixture(true);const readMembers=async()=>({members:[{actor:"member-one"},{actor:"member-two"}],complete:true});
 const make=(origin:ProtocolIncomingMessage,scope:typeof f.scope)=>createQqBotGroupProfiles({origin,profileScope:scope,signal:f.signal,stateDirectory:join(f.root,"shared-state"),readMembers,resolveScope:f.h.resolveProfileScope});
 try{
  const operator=make(f.g1,f.scope),member=make(f.g2,(await f.h.resolveProfileScope(f.g2,f.signal))!);
  expect(await member.groupEnabled("zzz","shiyu")).toBe(true);expect(await member.setGroupEnabled("zzz",false,"shiyu")).toBe(false);
  expect(await operator.setGroupEnabled("zzz",false,"shiyu")).toBe(true);expect(await member.groupEnabled("zzz","shiyu")).toBe(false);expect(await member.groupEnabled("zzz","deadly")).toBe(true);
  expect(await member.setVisibility("zzz",false)).toBe(true);expect(await operator.groupEnabled("zzz","shiyu")).toBe(false);expect(await operator.isVisible("zzz",f.b.owner)).toBe(false);
  expect(await operator.setGroupEnabled("zzz",true,"../unsafe")).toBe(false);
 }finally{await f.close();}
});
test("guild membership provenance and partial coverage stay explicit; cross-realm snapshots are refused",async()=>{
 const f=await fixture();
 try{
  const origin:ProtocolIncomingMessage={...f.g1,conversation:{kind:"channel",transportKind:"guild",id:"channel",parentId:"guild"}};await f.pair(f.p1,origin);
  const cap=(await f.h.resolveProfileScope(origin,f.signal))!;
  const provider=createQqBotGroupProfiles({origin,profileScope:cap,signal:f.signal,stateDirectory:join(f.root,"group-state"),resolveScope:f.h.resolveProfileScope,
   readMembers:async()=>({members:[{actor:origin.actor}],complete:false,membership:{kind:"guild",id:"guild"},scope:origin.scope,conversation:origin.conversation})});
  expect((await provider.list("gs"))!).toHaveLength(1);expect(provider.complete).toBe(false);expect(provider.membership).toEqual({kind:"guild",id:"guild"});
  const wrong=createQqBotGroupProfiles({origin,profileScope:cap,signal:f.signal,stateDirectory:join(f.root,"group-state"),resolveScope:f.h.resolveProfileScope,
   readMembers:async()=>({members:[{actor:origin.actor}],complete:true,scope:{...origin.scope,account:"different-app"}})});
  await expect(wrong.list("gs")).rejects.toThrow();
 }finally{await f.close();}
});

test("large unlinked server rosters do not mint private profiles or evict the initiating capability",async()=>{
 const f=await fixture();
 try{
  const before=(await readdir(join(f.root,"profiles"))).sort();
  const provider=createQqBotGroupProfiles({origin:f.g1,profileScope:f.scope,signal:f.signal,stateDirectory:join(f.root,"group-state"),resolveScope:f.h.resolveProfileScope,
   readMembers:async()=>({members:[{actor:f.g1.actor},...Array.from({length:700},(_,i)=>({actor:`unlinked-${i}`}))],complete:true})});
  expect((await provider.list("gs"))!).toHaveLength(1);expect(f.scope.current()).toBe(true);expect((await readdir(join(f.root,"profiles"))).sort()).toEqual(before);
 }finally{await f.close();}
});

test("public roster distinguishes owned selected roles from manual UIDs and never exports private credential revisions",async()=>{
 const f=await fixture();const provider=createQqBotGroupProfiles({origin:f.g1,profileScope:f.scope,signal:f.signal,stateDirectory:join(f.root,"group-state"),resolveScope:f.h.resolveProfileScope,
  readMembers:async()=>({members:[{actor:f.g1.actor},{actor:f.g2.actor}],complete:true})});
 try{
  const rows=(await provider.list("gs"))!;expect(rows.every(row=>row.roleOwned)).toBe(true);
  const old=rows.find(row=>row.owner===f.a.owner)!,catalog=await f.a.store.roleCatalog(f.a.owner,1);expect(old.revision).not.toBe(catalog.revision);expect(JSON.stringify(old)).not.toContain(catalog.revision);expect(old).not.toHaveProperty("privateRevision");
  await f.a.store.saveRefreshedCredentials(f.a.owner,1,catalog.revision,{cookie:"ltuid=1234567; cookie_token=refreshed-secret; ltoken=refreshed-ltoken",ltoken:"refreshed-ltoken",stokenCookie:"stuid=1234567; stoken=fixture-stoken"});
  await expect(old.verify()).rejects.toThrow();const refreshed=(await provider.list("gs"))!.find(row=>row.owner===f.a.owner)!;expect(refreshed.roleOwned).toBe(true);expect(refreshed.revision).toBe(old.revision);
  const manualPath=join(f.b.dataRoot,`${f.b.owner}.yaml`),manual=Bun.YAML.parse(await readFile(manualPath,"utf8")) as any;manual.account.current_uid.gs="100000099";await writeFile(manualPath,Bun.YAML.stringify(manual));
  const handEntered=(await provider.list("gs"))!.find(row=>row.owner===f.b.owner)!;expect(handEntered.role.uid).toBe("100000099");expect(handEntered.roleOwned).toBe(false);
  expect(JSON.stringify(handEntered)).not.toContain("fixture-secret");expect(handEntered).not.toHaveProperty("store");
 }finally{await f.close();}
});
test("rebinding another account and manually selecting its old UID cannot revive an earlier ownership proof",async()=>{
 const f=await fixture();const provider=createQqBotGroupProfiles({origin:f.g1,profileScope:f.scope,signal:f.signal,stateDirectory:join(f.root,"group-state"),resolveScope:f.h.resolveProfileScope,
  readMembers:async()=>({members:[{actor:f.g1.actor}],complete:true})});
 try{
  const old=(await provider.list("gs"))![0]!;expect(old.roleOwned).toBe(true);await f.a.store.clearLogin(f.a.owner,1);await expect(old.verify()).rejects.toThrow();
  const loggedOut=(await provider.list("gs"))![0]!;expect(loggedOut.role.uid).toBe(old.role.uid);expect(loggedOut.roleOwned).toBe(false);
  const changed={...login("100000009"),stuid:"7654321",credentials:{cookie:"ltuid=7654321; cookie_token=new-secret; ltoken=new-ltoken",stokenCookie:"stuid=7654321; stoken=fixture-stoken",ltoken:"new-ltoken"}};
  await f.a.store.saveLogin(await f.a.store.openLoginSlot(f.a.owner),changed);
  const path=join(f.a.dataRoot,`${f.a.owner}.yaml`),document=Bun.YAML.parse(await readFile(path,"utf8")) as any;document.account.current_uid.gs=old.role.uid;await writeFile(path,Bun.YAML.stringify(document));
  const rebound=(await provider.list("gs"))![0]!;expect(rebound.role.uid).toBe(old.role.uid);expect(rebound.roleOwned).toBe(false);await expect(old.verify()).rejects.toThrow();expect(rebound.revision).not.toBe(old.revision);
 }finally{await f.close();}
});
