import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "@lotus-yunzai/account";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { createGameProfileDefaults } from "../lib/game-profile-defaults.ts";
import { createGameProfileCommands, matchGameProfileCommand } from "../lib/game-profile-commands.ts";
import { createCheckinScheduleStore } from "../lib/checkin-schedule-store.ts";
import { generateCheckinSchedulePlan, parseCheckinSchedulePlan, checkinScheduleClock } from "../lib/checkin-schedule-plan.ts";
import { createCheckinScheduler } from "../lib/checkin-scheduler.ts";
import { createCheckinScheduleRuntime } from "../lib/checkin-schedule-runtime.ts";
import { createProfileHoyoClient } from "@lotus-yunzai/hoyo-client";
import { gameCheckinCommands, namedCheckinCommand } from "../lib/game-checkin-commands.ts";
import { createCheckinAudit } from "../lib/checkin-audit.ts";
import { lockFile } from "../lib/file-lock.ts";

const principal = "a".repeat(64), owner = `qqbot_${principal}`, foreign = `qqbot_${"c".repeat(64)}`;
async function fixture(run: (f: {root:string; scope:ReturnType<typeof issueScopedBusinessIdentity>; revoke:()=>void}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-scoped-checkin-"));
  const c = new AbortController(); let active = true;
  try {
    const directory = join(root, "profiles"); await mkdir(directory);
    for (const id of [1, 2]) await writeFile(join(directory, `${owner}${id === 1 ? "" : "-"+id}.yaml`), Bun.YAML.stringify({
      enabled: true, user: {qq:owner}, profile: {id}, device: {id:"fixture-device", fp:"fixture-fp"},
      account: {stuid:String(1000+id), cookie:`account_id=${1000+id};cookie_token=fixture`, stoken:"fixture", current_uid:{gs:"100000042"},
        game_roles:{gs:[{uid:"100000042",game_biz:"hk4e_cn",region:"cn_gf01"}]}},
      games:{cn:{enable:false},os:{enable:false}}, mihoyobbs:{enable:false},
    }));
    const scope=issueScopedBusinessIdentity({protocolActor:"fixture",realmKey:"b".repeat(64), authRevision:"fixture-auth", principal, conversationKey:"private:fixture", storageOwnerKey:owner,
      dataRoot:root, store:createProfileStore(directory,{scopedOwner:owner,current:()=>active}), current:()=>active, signal:c.signal});
    await run({root,scope,revoke:()=>{active=false;}});
  } finally {c.abort(); await rm(root,{recursive:true,force:true});}
}

test("opaque defaults select and list the owner's game profiles, reject other owners and revoke before atomic publication",()=>fixture(async({root,scope,revoke})=>{
  const defaults=createGameProfileDefaults(join(root,"defaults"),scope.store,lockFile,{profileScope:scope});
  const command=createGameProfileCommands(scope.store,defaults,{profileScope:scope});
  const session={user:owner,signal:scope.signal,isCurrent:scope.current};
  expect(await command(matchGameProfileCommand("#切换档案2")!,session)).toContain("切换为 2");
  expect(await defaults.read(owner)).toEqual({gs:2});
  expect(await command(matchGameProfileCommand("#当前档案")!,{...session,user:foreign})).toBeUndefined();
  expect(await defaults.read(foreign)).toEqual({});
  const file=join(root,"defaults",owner,"1.json"), before=await readFile(file,"utf8");
  const delayed=createGameProfileDefaults(join(root,"defaults"),scope.store,async(...args)=>{const lock=await lockFile(...args);revoke();return lock;},{profileScope:scope});
  const selected=await scope.store.requestSelectedContext(owner,1,"gs");
  await expect(delayed.select("gs",1,selected.role.uid,selected.revision,session)).rejects.toThrow();
  expect(await readFile(file,"utf8")).toBe(before);
}));

test("opaque schedule namespaces reject numeric, foreign, and default parser access; revoked updates preserve the previous plan",()=>fixture(async({root,scope,revoke})=>{
  const date=checkinScheduleClock().date;
  const store=createCheckinScheduleStore(join(root,"plans"),[],{scopedOwner:{owner,current:scope.current,signal:scope.signal}});
  const plan=generateCheckinSchedulePlan({date,profiles:[{qq:owner,enabled:true}],scopedOwner:owner});
  expect(()=>parseCheckinSchedulePlan(plan)).toThrow();
  expect(()=>generateCheckinSchedulePlan({date,profiles:[{qq:"42",enabled:true}],scopedOwner:owner})).toThrow();
  expect(()=>parseCheckinSchedulePlan(plan,{scopedOwner:foreign})).toThrow();
  await store.update(date,()=>({plan,result:undefined}));
  expect((await store.read(date))?.entries[0]?.qq).toBe(owner);
  const before=await readFile(join(root,"plans",date+".json"),"utf8");
  await expect(store.update(date,current=>{revoke();return{plan:{...current!,entries:[]},result:undefined};})).rejects.toThrow();
  expect(await readFile(join(root,"plans",date+".json"),"utf8")).toBe(before);
}));

test("opaque scheduled execution and tomorrow planning reuse the standard runtime without a numeric QQ",()=>fixture(async({root,scope})=>{
  const date=checkinScheduleClock().date, now=Date.parse(date+"T23:59:00+08:00");
  const store=createCheckinScheduleStore(join(root,"plans"),[],{scopedOwner:{owner,current:scope.current,signal:scope.signal}});
  let runs=0;
  const profiles=[{qq:owner,profileId:1,enabled:true,schedule:{mode:"fixed" as const,time:"00:00"}}];
  const runtime=createCheckinScheduleRuntime({store,scopedOwner:owner,config:{mode:"fixed"},listProfiles:async()=>profiles,signal:scope.signal,
    now:()=>now,runProfile:async entry=>{expect(entry.qq).toBe(owner);runs++;return{status:"complete",ok:true,stage:"checkin"};}});
  try {
    const scheduler=createCheckinScheduler({store,scopedOwner:owner,config:{mode:"fixed"},listProfiles:async()=>profiles,now:()=>now,
      runProfile:async entry=>{expect(entry.qq).toBe(owner);runs++;return{status:"complete",ok:true,stage:"checkin"};}});
    expect((await scheduler.tick(scope.signal)).completed).toBe(1);
    expect((await scheduler.tick(scope.signal)).completed).toBe(0);
    await runtime.generateTomorrow();
    expect((await store.read(checkinScheduleClock(now).tomorrow))?.entries[0]?.qq).toBe(owner);
    expect(runs).toBe(1);
  } finally {runtime.stop();}
}));

test("opaque checkin named, web, registered and scheduled entrypoints use injected accounts and private write journals",()=>fixture(async({root,scope})=>{
  const store=createCheckinScheduleStore(join(root,"plans"),[],{scopedOwner:{owner,current:scope.current,signal:scope.signal}});
  let network=0, signed=false, writes=0;
  const module=gameCheckinCommands(undefined,scope.signal,{profileScope:scope,profiles:scope.store,scheduleStore:store,
    makeClient:(profiles,transport)=>({...createProfileHoyoClient(profiles,transport),
      async refreshCredentials(context){return context;},
      async fetchCheckinRoles(){return[{uid:"100000042",region:"cn_gf01",gameBiz:"hk4e_cn",chosen:true,nickname:"fixture"}];},
      async fetchCnGameCheckinInfo(context){return{signed,firstBind:false,revision:context.revision,refreshedCookie:false};},
      async submitCnGameCheckin(){writes++;signed=true;return "accepted" as const;},
    }),
    transport:async()=>{network++;throw Error("fixture forbids outbound");},renderReceipt:async(model)=>{expect(model.displayName).toBe("QQBot 用户");expect(model.displayName).not.toContain(owner);throw Error("text fixture");}});
  const input={signal:scope.signal,verifySession:scope.verify};
  expect((await module.runWeb(owner,1,input)).status).toBe("completed");
  expect((await module.runRegistered(owner,1,input)).status).toBe("complete");
  expect((await module.runScheduled(owner,1,{date:checkinScheduleClock().date,signal:scope.signal,verifyDay(){}})).status).toBe("complete");
  const profileFile=join(root,"profiles",owner+".yaml");
  const document=Bun.YAML.parse(await readFile(profileFile,"utf8")) as {games:unknown};
  document.games={cn:{enable:true,genshin:{checkin:true},honkai_sr:{checkin:false},zzz:{checkin:false}},os:{enable:false}};
  await writeFile(profileFile,Bun.YAML.stringify(document));
  await module.runNamed(owner,namedCheckinCommand("#原神签到")!,input);
  await module.runNamed(owner,namedCheckinCommand("#原神签到")!,input);
  expect(writes).toBe(1);
  expect((await store.read(checkinScheduleClock().date))?.entries[0]?.qq).toBe(owner);
  expect(network).toBe(0);
  await expect(module.runWeb("42",1,input)).rejects.toThrow();
  await expect(module.runRegistered(foreign,1,input)).rejects.toThrow();
}));

test("opaque audit logs retain isolated structured records and reject master-history access or revoked writes",()=>fixture(async({root,scope,revoke})=>{
  const file=join(root,"audit","checkin.jsonl");
  const audit=createCheckinAudit(file,()=>new Date(),[],{scopedOwner:{owner,current:scope.current,signal:scope.signal}});
  const row={qq:owner,profileId:1,ok:true,stage:"checkin" as const,source:"manual" as const};
  await audit.append(row); expect((await audit.read({qq:owner}))[0]?.qq).toBe(owner);
  await expect(audit.read({owner:true})).rejects.toThrow();
  await expect(audit.append({...row,qq:"42"})).rejects.toThrow();
  const before=await readFile(file,"utf8");revoke();await expect(audit.append(row)).rejects.toThrow();
  expect(await readFile(file,"utf8")).toBe(before);
}));

test("personal checkin fallback accepts only authenticated scoped contexts and never upgrades numeric or copied identities",()=>fixture(async({root,scope})=>{
  const store=createCheckinScheduleStore(join(root,"plans"),[],{scopedOwner:{owner,current:scope.current,signal:scope.signal}});
  const module=gameCheckinCommands(undefined,scope.signal,{profileScope:scope,scheduleStore:store,
    transport:async()=>{throw Error("no outbound");},renderReceipt:async(model)=>{expect(model.displayName).toBe("QQBot 用户");expect(model.displayName).not.toContain(owner);throw Error("text fixture");}});
  const replies:unknown[]=[];
  const context={profileOwner:scope,message_type:"private" as const,isMaster:false,isBotMaster:()=>false,normalizedMessage:"#全部签到",reply:async(value:unknown)=>{replies.push(value);return true;}};
  expect(await module.fallback!("#全部签到",context)).toBeUndefined();expect(replies).toHaveLength(4);
  replies.length=0;
  await module.fallback!("#全部签到",{...context,profileOwner:{...scope},user_id:42});expect(replies).toHaveLength(0);
  await module.fallback!("#全部签到",{...context,isDelegated:true});expect(replies).toHaveLength(0);
}));

test("opaque registration and personal service enablement require a durable subscription before changing settings",()=>fixture(async({root,scope})=>{
  const {checkinProfileCommands}=await import("../lib/checkin-profile-commands.ts");
  const {checkinRegistrationCommands,checkinStatus,checkinUnregistration}=await import("../lib/checkin-registration-commands.ts");
  const {reconcileCommonCheckinSubscription}=await import("../lib/common-checkin-subscription.ts");
  const profileFile=join(root,"profiles",owner+".yaml");
  const document=Bun.YAML.parse(await readFile(profileFile,"utf8")) as {games:unknown};
  document.games={cn:{enable:true,genshin:{checkin:false},honkai_sr:{checkin:false},zzz:{checkin:false}},os:{enable:false}};
  await writeFile(profileFile,Bun.YAML.stringify(document));
  let subscribes=0,unsubscribes=0,added=0;
  const delivery={available:true,subscribe:async(task:{key:string})=>{expect(task.key).toBe("common-checkin");subscribes++;return true;},unsubscribe:async()=>{unsubscribes++;return true;}};
  const context={profileOwner:scope,message_type:"private" as const,isMaster:false,isBotMaster:()=>false,normalizedMessage:"#开启原神签到",reply:async()=>true};
  const settings=checkinProfileCommands(undefined,scope.signal,{profileScope:scope,reconcilePlans:async()=>{},viewProfile:()=>"saved"});
  const missing=await settings.fallback!(context.normalizedMessage,context);expect(missing).toContain("本次未启用");
  expect((await scope.store.checkinSettings(owner,1)).games.genshin?.enabled).toBe(false);
  expect(await settings.fallback!(context.normalizedMessage,{...context,protocolDelivery:delivery})).toBe("saved");
  expect(subscribes).toBe(1);expect((await scope.store.checkinSettings(owner,1)).games.genshin?.enabled).toBe(true);
  const unregistration=checkinUnregistration(undefined,async()=>{}, {profileScope:scope});
  await unregistration(owner,{signal:scope.signal,isCurrent:scope.current});
  const registration=checkinRegistrationCommands(undefined,scope.signal,{profileScope:scope,canRegister:()=>true,addRegisteredProfile:async()=>{added++;},viewProfile:()=>"registered"});
  const registerContext={...context,normalizedMessage:"#注册自动签到"};
  expect(await registration.fallback!(registerContext.normalizedMessage,registerContext)).toContain("本次未启用");
  expect((await scope.store.checkinSettings(owner,1)).enabled).toBe(false);
  expect(await registration.fallback!(registerContext.normalizedMessage,{...registerContext,protocolDelivery:delivery})).toBe("registered");
  expect(added).toBe(1);expect(subscribes).toBe(2);
  expect(await checkinStatus(undefined,{profileScope:scope})(owner,{isCurrent:scope.current})).toContain("1");
  await reconcileCommonCheckinSubscription({...context,protocolDelivery:delivery},scope.store);expect(unsubscribes).toBe(0);
  await unregistration(owner,{signal:scope.signal,isCurrent:scope.current});
  await reconcileCommonCheckinSubscription({...context,protocolDelivery:delivery},scope.store);expect(unsubscribes).toBe(1);
}));
