import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProfileStore } from "@lotus-yunzai/account";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
import { ownedPanelAuthorization } from "../lib/owned-panel-authorization.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "owned-opaque-proof-"));
  const principal = "a".repeat(64), owner = `qqbot_${principal}`;
  const message: ProtocolIncomingMessage = { scope: { adapter: "qqbot", instance: "fixture", account: "bot" },
    conversation: { kind: "private", id: "dm-owner" }, actor: "fixture-user", messageId: "request", parts: [] };
  const store = createProfileStore(root, { scopedOwner: owner });
  const scope = issueScopedBusinessIdentity({ principal, realmKey: "b".repeat(64), protocolActor: message.actor,
    conversationKey: protocolConversationKey(message), authRevision: "fixture", storageOwnerKey: owner,
    dataRoot: root, store, current: () => true, signal: new AbortController().signal });
  const doc = { user: { qq: owner }, profile: { id: 1 }, account: { stuid: "99001", stoken: "fixture", cookie: "ltuid=99001;cookie_token=fixture",
    current_uid: { sr: "100000122" }, game_roles: { sr: [{ uid: "100000122", region: "prod_gf_cn", game_biz: "hkrpg_cn" }] } } };
  const file = join(root, `${owner}.yaml`);
  await writeFile(file, Bun.YAML.stringify(doc));
  const context = { user: owner, signal: scope.signal, isCurrent: scope.current, profileScope: scope, protocolMessage: message, message_type: "private" };
  return { root, scope, context, doc, file };
}

test("opaque owned UID proof checks real role catalog, actor, conversation, store and revision", async () => {
  const f = await fixture();
  try {
    const prove = (context = f.context) => ownedPanelAuthorization(f.scope.store, "sr", "100000122", 1, context);
    const authorization = await prove();
    expect(await authorization?.()).toBe(true);
    expect(await ownedPanelAuthorization({ ...f.scope.store }, "sr", "100000122", 1, f.context)).toBeUndefined();
    expect(await prove({ ...f.context, user: "42" })).toBeUndefined();
    expect(await prove({ ...f.context, protocolMessage: { ...f.context.protocolMessage, actor: "other-user" } })).toBeUndefined();
    expect(await prove({ ...f.context, protocolMessage: { ...f.context.protocolMessage, conversation: { kind: "group", id: "dm-owner" } } })).toBeUndefined();
    expect(await prove({ ...f.context, message_type: "group" })).toBeUndefined();
    expect(await prove({ ...f.context, profileScope: { ...f.scope } })).toBeUndefined();
    expect(await ownedPanelAuthorization(f.scope.store, "sr", "100000123", 1, f.context)).toBeUndefined();
    await writeFile(f.file, Bun.YAML.stringify({ ...f.doc, account: { ...f.doc.account, game_roles: {}, current_uid: { sr: "100000122" } } }));
    expect((await f.scope.store.savedRole(f.scope.owner, 1, "sr")).uid).toBe("100000122");
    expect((await f.scope.store.roleCatalog(f.scope.owner, 1, { ownedOnly: true })).catalog.sr).toEqual([]);
    expect(await authorization?.()).toBe(false);
    expect(await prove()).toBeUndefined();
    await writeFile(f.file, Bun.YAML.stringify(f.doc));
    const next = await prove(); f.scope.abort();
    expect(await next?.()).toBe(false);
  } finally { f.scope.abort(); await rm(f.root, { recursive: true, force: true }); }
});

test("opaque proof without roleCatalog never falls back to a selected manual UID", async () => {
  const f = await fixture(); let requested = 0;
  try {
    const scope = issueScopedBusinessIdentity({ principal: f.scope.principal, realmKey: f.scope.realmKey,
      protocolActor: f.context.protocolMessage.actor, conversationKey: f.scope.conversationKey, authRevision: "missing-catalog",
      storageOwnerKey: f.scope.owner, dataRoot: f.root, current: () => true, signal: f.scope.signal,
      store: { requestContext: async () => { requested++; return {} as never; } } as never });
    expect(await ownedPanelAuthorization(scope.store, "sr", "100000122", 1, { ...f.context, profileScope: scope })).toBeUndefined();
    expect(requested).toBe(0);
    const numeric = { requestContext: async () => { requested++; return {} as never; } };
    expect(await ownedPanelAuthorization(numeric, "sr", "100000122", 1, { user: 42, signal: f.scope.signal, isCurrent: () => true, profileScope: null as never })).toBeUndefined();
    expect(requested).toBe(0);
    expect(await ownedPanelAuthorization(f.scope.store, "sr", "100000122", 1, { user: f.scope.owner, signal: f.scope.signal, isCurrent: () => true })).toBeUndefined();
  } finally { f.scope.abort(); await rm(f.root, { recursive: true, force: true }); }
});

test("unverified overseas UID imports cannot prove ownership; verified passport roles can", async () => {
  const f = await fixture();
  try {
    const uid = "600000122", role = { uid, region: "prod_official_asia", game_biz: "hkrpg_global" };
    const os = { cookie: "ltuid_v2=81;ltoken_v2=fixture", current_uid: { sr: uid }, game_roles: { sr: [role] } };
    const document = { ...f.doc, account: { ...f.doc.account, game_roles: { sr: [role] } }, games: { os } };
    await writeFile(f.file, Bun.YAML.stringify(document));
    expect((await f.scope.store.roleCatalog(f.scope.owner, 1)).catalog.sr[0]?.uid).toBe(uid);
    expect((await f.scope.store.roleCatalog(f.scope.owner, 1, { ownedOnly: true })).catalog.sr).toEqual([]);
    expect(await ownedPanelAuthorization(f.scope.store, "sr", uid, 1, f.context)).toBeUndefined();
    await writeFile(f.file, Bun.YAML.stringify({ ...document, games: { os: { ...os, verified_account_id: "81", verified_realm: "SG" } } }));
    expect(await (await ownedPanelAuthorization(f.scope.store, "sr", uid, 1, f.context))?.()).toBe(true);
  } finally { f.scope.abort(); await rm(f.root, { recursive: true, force: true }); }
});

test("owned role catalog rejects logged-out historical roles and conflicting Cookie identities",async()=>{
 const f=await fixture();
 try{
  const catalog=()=>f.scope.store.roleCatalog(f.scope.owner,1,{ownedOnly:true});
  expect((await catalog()).catalog.sr).toHaveLength(1);
  await f.scope.store.clearLogin(f.scope.owner,1);
  expect((await f.scope.store.roleCatalog(f.scope.owner,1)).catalog.sr).toHaveLength(1);
  expect((await catalog()).catalog.sr).toEqual([]);
  await writeFile(f.file,Bun.YAML.stringify({...f.doc,account:{...f.doc.account,cookie:"ltuid=99002;cookie_token=fixture"}}));
  expect((await catalog()).catalog.sr).toEqual([]);
  await writeFile(f.file,Bun.YAML.stringify({...f.doc,account:{...f.doc.account,cookie:"cookie_token=fixture"}}));
  expect((await catalog()).catalog.sr).toEqual([]);
  await writeFile(f.file,Bun.YAML.stringify(f.doc));
  expect((await catalog()).catalog.sr).toHaveLength(1);
 }finally{f.scope.abort();await rm(f.root,{recursive:true,force:true});}
});
