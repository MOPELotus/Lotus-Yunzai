import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProfileStore } from "@lotus-yunzai/account";
import { createGameProfileDefaults } from "../lib/game-profile-defaults.ts";
import { matchGameProfileCommand } from "../lib/game-profile-commands.ts";
import { gameProfileListModel, gameProfileListText, type GameProfileListModel, type ProfileRoleSnapshot } from "../lib/game-profile-list-model.ts";
import { createGameProfileListReply } from "../lib/game-profile-list-reply.ts";
import type { renderGameProfileListCard } from "../lib/game-profile-list-card.ts";
import { lockFile } from "../lib/file-lock.ts";
import { issueScopedBusinessIdentity } from "../lib/scoped-business-identity.ts";
import { createQqBotCommonBusiness } from "../lib/adapters/qqbot-common-business.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";
import { ImageSizeLimitError } from "@lotus-yunzai/skia";

const session = () => ({ user: 42, signal: new AbortController().signal, isCurrent: () => true });
const resultText = (reply: Awaited<ReturnType<ReturnType<typeof createGameProfileListReply>>>) => typeof reply === "string" ? reply
  : reply && !Array.isArray(reply) && typeof reply === "object" && "type" in reply && reply.type === "recallable" ? String(reply.message) : "";
const rendererFailure: typeof renderGameProfileListCard = async () => { throw Error("fixture-private-cookie must never be echoed"); };
const renderedFixture = (model: GameProfileListModel) => ({ png: Buffer.from(JSON.stringify(model)), engine: {} }) as Awaited<ReturnType<typeof renderGameProfileListCard>>;
type MutableRole = { -readonly [K in keyof ProfileRoleSnapshot["catalog"]["gs"][number]]: ProfileRoleSnapshot["catalog"]["gs"][number][K] };
type FixtureSnapshot = Omit<ProfileRoleSnapshot, "catalog" | "active"> & {
  readonly catalog: { gs: MutableRole[]; sr: MutableRole[]; zzz: MutableRole[] }; active: { gs: string; sr: string; zzz: string };
};
function snapshot(id: number, count = 1): FixtureSnapshot {
  return { revision: `fixture-revision-${id}`, loggedIn: true, active: { gs: String(100000000 + id), sr: "", zzz: "" },
    selectionPresent: { gs: true, sr: false, zzz: false }, catalog: {
    gs: Array.from({ length: count }, (_, index) => ({ uid: String(100000000 + id + index * 1000), region: "cn_gf01", gameBiz: "hk4e_cn", chosen: false, nickname: "fixture-private-cookie" })),
    sr: [{ uid: String(800000000 + id), region: "prod_gf_cn", gameBiz: "hkrpg_cn", chosen: true, nickname: "fixture" }], zzz: [],
  } };
}
function document(id: number, count = 1, account = 4200 + id) {
  return Bun.YAML.stringify({ user: { qq: "42" }, profile: { id }, account: {
    stuid: String(account), cookie: `account_id=${account};ltoken=fixture-private-cookie`, stoken: "fixture-private-stoken",
    current_uid: { gs: String(100000000 + id) }, game_roles: { gs: snapshot(id, count).catalog.gs.map(role => ({ uid: role.uid,
      region: role.region, game_biz: role.gameBiz, nickname: role.nickname })), sr: [], zzz: [] },
  } });
}
async function fixture(run: (root: string, profiles: ReturnType<typeof createProfileStore>, defaults: ReturnType<typeof createGameProfileDefaults>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-profile-list-"));
  try {
    await mkdir(join(root, "profiles"));
    for (const id of [1, 2]) await writeFile(join(root, "profiles", `42${id === 1 ? "" : "-" + id}.yaml`), document(id, id === 1 ? 9 : 2));
    await writeFile(join(root, "profiles", "42-3.yaml"), "user: {qq: '42'}\nprofile: {id: 3}\n");
    const profiles = createProfileStore(join(root, "profiles"));
    await run(root, profiles, createGameProfileDefaults(join(root, "defaults"), profiles, lockFile));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("explicit page syntax preserves game filters and rejects bare IDs, leading zero and malformed suffixes", () => {
  expect(matchGameProfileCommand("#档案列表 第2页")).toEqual({ kind: "list", game: undefined, page: 2 });
  expect(matchGameProfileCommand("#原神档案列表 第1页")).toEqual({ kind: "list", game: "gs", page: 1 });
  expect(matchGameProfileCommand("*档案列表 第3页")).toEqual({ kind: "list", game: "sr", page: 3 });
  expect(matchGameProfileCommand("#绝区零档案列表第12页")).toEqual({ kind: "list", game: "zzz", page: 12 });
  for (const suffix of ["2", "第0页", "第02页", "第2页 extra", "第100000页", "第-2页"]) expect(matchGameProfileCommand(`#档案列表 ${suffix}`)?.kind).toBe("invalid");
  expect(matchGameProfileCommand("#当前档案 第2页")?.kind).toBe("invalid");
});

test("display model separates selected role from per-game default and exposes only trusted region labels", () => {
  const a = snapshot(1, 2), b = snapshot(2);
  a.catalog.gs.push({ ...a.catalog.gs[0]!, region: "os_usa", gameBiz: "hk4e_global" });
  a.catalog.sr[0]!.regionName = "cookie_token=fixture-private-region";
  a.catalog.sr[0]!.region = "cookie_token=fixture-private-region";
  const model = gameProfileListModel([{ id: 2, roles: b }, { id: 1, roles: a }], { gs: 2 }, { privateFriend: true })!;
  expect(model.rows[0]!.profile).toContain("1");
  expect(model.columns[0]!.defaultProfile).toContain("2");
  expect(model.rows[0]!.cells[0]!.selected).toBe(true);
  expect(model.rows[2]!.cells[0]!.selected).toBe(false);
  expect(model.rows[1]!.cells[0]!.uid).toBe("100001001");
  expect(model.rows[0]!.cells[1]!.region).toBeUndefined();
  expect(gameProfileListText(model)).toContain("100000001");
  expect(JSON.stringify(model)).not.toContain("fixture-private");
  expect(JSON.stringify(model)).not.toContain("cookie_token");
});

test("missing explicit selection is not fabricated; only an absent selection uses the chosen local role", () => {
  const roles = snapshot(1, 2);
  roles.catalog.gs[1]!.chosen = true;
  roles.active.gs = "999999999";
  expect(gameProfileListModel([{ id: 1, roles }], {}, {})!.rows.flatMap(row => row.cells).filter(cell => cell?.selected)).toHaveLength(1); // Star Rail chosen only.
  roles.active.gs = "";
  roles.selectionPresent.gs = false;
  const model = gameProfileListModel([{ id: 1, roles }], {}, { game: "gs" })!;
  expect(model.rows.map(row => row.cells[0]!.selected)).toEqual([false, true]);
});

test("default privacy masks all UID lengths and never forwards raw labels; only explicit friend scope unmasks", () => {
  const roles = snapshot(1, 2);
  roles.catalog.gs[0]!.uid = "12345";
  roles.catalog.gs[1]!.uid = "123456789012345678";
  for (const options of [{}, { privateFriend: false }]) {
    const model = gameProfileListModel([{ id: 1, roles }], {}, options)!;
    const serialized = JSON.stringify(model), text = gameProfileListText(model);
    for (const uid of ["12345", "123456789012345678", "800000001"]) { expect(serialized).not.toContain(uid); expect(text).not.toContain(uid); }
    expect(model.privacyHint).toBeTruthy();
  }
  expect(gameProfileListText(gameProfileListModel([{ id: 1, roles }], {}, { privateFriend: true })!)).toContain("123456789012345678");
});

test("the store's numeric UID contract retains short and long IDs; malformed selection is distinct from no selection", () => fixture(async (root, profiles, defaults) => {
  const file = join(root, "profiles", "42.yaml"), value = Bun.YAML.parse(await readFile(file, "utf8")) as {
    account: { current_uid: { gs?: string }; game_roles: { gs: { uid: string; game_biz: string; region: string; is_chosen: boolean }[] } };
  };
  const ids = ["1", "1234", "12345678901234567890123456789012345678901234567890"];
  value.account.current_uid.gs = "not-a-uid";
  value.account.game_roles.gs = ids.map((uid, index) => ({ uid, game_biz: "hk4e_cn", region: "cn_gf01", is_chosen: index === 0 }));
  await writeFile(file, Bun.YAML.stringify(value));
  const catalog = await profiles.roleCatalog("42", 1, { ownedOnly: true });
  expect(catalog.active.gs).toBe(""); expect(catalog.selectionPresent.gs).toBe(true);
  expect(catalog.catalog.gs.map(role => role.uid)).toEqual(ids);
  const explicit = gameProfileListModel([{ id: 1, roles: catalog }], {}, { game: "gs", privateFriend: true })!;
  expect(explicit.rows.map(row => row.cells[0]!.uid)).toEqual(ids);
  expect(explicit.rows.every(row => row.cells[0]!.selected === false)).toBe(true);
  const masked = gameProfileListModel([{ id: 1, roles: catalog }], {}, { game: "gs" })!;
  expect(masked.rows.map(row => row.cells[0]!.uid)).toEqual(["****", "****", "12*****90"]);
  delete value.account.current_uid.gs; await writeFile(file, Bun.YAML.stringify(value));
  const absent = await profiles.roleCatalog("42", 1, { ownedOnly: true });
  expect(absent.selectionPresent.gs).toBe(false);
  expect(gameProfileListModel([{ id: 1, roles: absent }], {}, { game: "gs" })!.rows[0]!.cells[0]!.selected).toBe(true);
  const reply = await createGameProfileListReply(profiles, defaults, { render: rendererFailure })({ kind: "list", game: "gs" }, { ...session(), privateFriend: true });
  expect(resultText(reply)).toContain(ids[2]!);
}));

test("pagination covers every multi-UID row once, caps each page and preserves an explicit filtered next command", () => {
  const entries = [{ id: 2, roles: snapshot(2, 11) }, { id: 1, roles: snapshot(1, 13) }];
  const seen: string[] = [];
  for (let page = 1; page <= 3; page++) {
    const model = gameProfileListModel(entries, {}, { game: "gs", privateFriend: true, page })!;
    expect(model.columns.map(column => column.game)).toEqual(["gs"]);
    expect(model.rows).toHaveLength(8);
    expect(model.pages).toBe(3);
    seen.push(...model.rows.map(row => row.cells[0]!.uid));
    if (page < 3) expect(model.nextPage).toContain(`#原神档案列表 第${page + 1}页`);
    else expect(model.nextPage).toBeUndefined();
  }
  expect(seen).toEqual(entries.toSorted((a, b) => a.id - b.id).flatMap(entry => entry.roles.catalog.gs.map(role => role.uid)));
  expect(new Set(seen).size).toBe(24);
  expect(gameProfileListModel(entries, {}, { page: 4 })).toBeUndefined();
  expect(gameProfileListModel([], {}, {})!.pages).toBe(1);
});

test("local catalogue listing is read-only, excludes logged-out profiles and renders eight masked rows at most", () => fixture(async (root, profiles, defaults) => {
  const files = await readdir(join(root, "profiles"));
  const before = await Promise.all(files.map(file => readFile(join(root, "profiles", file), "utf8")));
  let captured: GameProfileListModel | undefined;
  const render: typeof renderGameProfileListCard = async model => { captured = model; return renderedFixture(model); };
  const reply = await createGameProfileListReply(profiles, defaults, { render })({ kind: "list" }, session());
  expect(reply).toHaveProperty("type", "recallable");
  expect(reply).toHaveProperty("seconds", 120);
  expect(captured!.rows).toHaveLength(8);
  expect(captured!.pages).toBe(2);
  expect(JSON.stringify(captured)).not.toContain("100000001");
  expect(JSON.stringify(captured)).not.toContain("fixture-private");
  expect(captured!.rows.every(row => row.profile.endsWith("1"))).toBe(true);
  expect(await Bun.file(join(root, "defaults", "42", "1.json")).exists()).toBe(false);
  expect(await readdir(join(root, "profiles"))).toEqual(files);
  expect(await Promise.all(files.map(file => readFile(join(root, "profiles", file), "utf8")))).toEqual(before);
  expect((await profiles.roleCatalog("42", 1, { ownedOnly: true })).loggedIn).toBe(true);
  expect((await profiles.roleCatalog("42", 3, { ownedOnly: true })).loggedIn).toBe(false);
}));

test("renderer rejection produces the exact same privacy-filtered fields and preserves recall", () => fixture(async (_root, profiles, defaults) => {
  let captured: GameProfileListModel | undefined;
  const render: typeof renderGameProfileListCard = async model => { captured = model; return rendererFailure(model); };
  const reply = await createGameProfileListReply(profiles, defaults, { render })({ kind: "list", page: 2 }, session());
  expect(resultText(reply)).toBe(gameProfileListText(captured!));
  expect(reply).toHaveProperty("seconds", 120);
  expect(resultText(reply)).not.toContain("100008001");
  expect(resultText(reply)).not.toContain("fixture-private");
  const privateReply = await createGameProfileListReply(profiles, defaults, { render: rendererFailure })({ kind: "list", game: "gs" }, { ...session(), privateFriend: true });
  expect(typeof privateReply).toBe("string");
  expect(privateReply).toContain("100000001");
}));

test("render failure diagnostics contain only the fixed command and stable category, never raw errors or profile fields", () => fixture(async (_root, profiles, defaults) => {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  const secret = "100000001 account_id=4201;cookie_token=fixture-secret /private/profile.yaml";
  try {
    for (const [category, error] of [["drawing", new Error(secret)], ["size-limit", new ImageSizeLimitError(secret)]] as const) {
      warn.mockClear(); let captured: GameProfileListModel | undefined;
      const command = createGameProfileListReply(profiles, defaults, { render: async model => { captured = model; throw error; } });
      const reply = await command({ kind: "list", page: 2 }, session());
      expect(resultText(reply)).toBe(gameProfileListText(captured!)); expect(reply).toHaveProperty("seconds", 120);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toHaveLength(1); expect(typeof warn.mock.calls[0]![0]).toBe("string");
      const diagnostic = JSON.stringify(warn.mock.calls[0]);
      expect(diagnostic).toContain("#档案列表"); expect(diagnostic).toContain(category);
      for (const value of ["100000001", "4201", "cookie_token", "fixture-secret", "/private/profile.yaml"]) expect(diagnostic).not.toContain(value);
    }
    warn.mockClear();
    const aborted = createGameProfileListReply(profiles, defaults, { render: async () => { throw new DOMException(secret, "AbortError"); } });
    await aborted({ kind: "list" }, session()); expect(warn).not.toHaveBeenCalled();
    const plainAbort = Object.assign(new Error(secret), { name: "AbortError" });
    await createGameProfileListReply(profiles, defaults, { render: async () => { throw plainAbort; } })({ kind: "list" }, session());
    expect(warn).not.toHaveBeenCalled();
    let current = true;
    const stale = createGameProfileListReply(profiles, defaults, { render: async () => { current = false; throw new Error(secret); } });
    expect(await stale({ kind: "list" }, { ...session(), isCurrent: () => current })).toBeUndefined(); expect(warn).not.toHaveBeenCalled();
    let completed = false;
    const lostSession = createGameProfileListReply(profiles, defaults, { render: async model => { completed = true; return renderedFixture(model); } });
    const lost = await lostSession({ kind: "list" }, { ...session(), verifySession: async () => { if (completed) throw new Error(secret); } });
    expect(resultText(lost)).not.toContain("100000001"); expect(warn).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); }
}));

test("default card backend is auto and an automatic fallback image reaches the normal reply dispatcher without rendering text", async () => {
  // The isolated child mocks the InfoCard backend; it does not initialize or accept a CPU renderer.
  const source = `
    import assert from 'node:assert/strict';
    import {mock} from 'bun:test';
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/R5sAAAAASUVORK5CYII=','base64');
    const options=[];let warnings=0;
    console.warn=()=>{warnings++};
    mock.module(${JSON.stringify(fileURLToPath(new URL("../packages/skia/info-card.ts", import.meta.url)))},()=>({
      drawInfoText(){throw Error('backend mock must not draw')},measureInfoText(){throw Error('backend mock must not measure')},infoCardColors:{},
      renderInfoCard(_header,_body,settings){options.push(settings);return Promise.resolve({png,
        engine:{renderer:'CPU',error:'100000001 cookie_token=fixture-secret /private/native-path'},
        fallbackReason:'100000001 cookie_token=fixture-secret /private/native-path'});}
    }));
    const {setImageRenderPreset}=await import(${JSON.stringify(new URL("../packages/skia/index.ts", import.meta.url).href)});
    const {createGameProfileListReply}=await import(${JSON.stringify(new URL("../lib/game-profile-list-reply.ts", import.meta.url).href)});
    const {sendCommandReply}=await import(${JSON.stringify(new URL("../lib/commands.ts", import.meta.url).href)});
    setImageRenderPreset('low');
    const roles={revision:'fixture-revision',loggedIn:true,active:{gs:'100000001',sr:'',zzz:''},selectionPresent:{gs:true,sr:false,zzz:false},
      catalog:{gs:[{uid:'100000001',gameBiz:'hk4e_cn',region:'cn_gf01',chosen:true,nickname:'fixture'}],sr:[],zzz:[]}};
    const profiles={listIds:async()=>[1],roleCatalog:async()=>roles};
    const command=createGameProfileListReply(profiles,{read:async()=>({})});
    for(const privateFriend of [false,true]){
      const result=await command({kind:'list'},{user:42,signal:new AbortController().signal,isCurrent:()=>true,privateFriend});
      let sent=0;
      await sendCommandReply({reply(message,quote,settings){sent++;assert.equal(message.type,'image');assert.deepEqual(message.file,png);
        if(!privateFriend)assert.deepEqual(settings,{recallMsg:120,recallOriginal:false});return true;}},result);
      assert.equal(sent,1);
    }
    assert.equal(options.length,2);assert.ok(options.every(settings=>settings.mode==='auto'&&settings.scale===1));
    assert.equal(warnings,0);console.log('profile-list-auto-image-dispatch-ok');
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", source], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("profile-list-auto-image-dispatch-ok");
}, 15_000);

test("real mixed domestic and verified overseas archives retain every owned local UID without writing the source", () => fixture(async (root, profiles, defaults) => {
  const file = join(root, "profiles", "42.yaml"), source = Bun.YAML.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  source.games = { os: { cookie: "account_id=9001;cookie_token=fixture-os-cookie", verified_account_id: "9001", verified_realm: "SG",
    verified_activity_cookie: "ltuid=9001;ltoken=fixture-os-ltoken", current_uid: { gs: "800000901" }, game_roles: { gs: [
      { uid: "800000901", region: "os_asia", game_biz: "hk4e_global", nickname: "fixture-private-os" },
      { uid: "600000901", region: "os_usa", game_biz: "hk4e_global", nickname: "fixture-private-os" },
    ] } } };
  await writeFile(file, Bun.YAML.stringify(source)); const before = await readFile(file, "utf8");
  const seen: string[] = [], regions: string[] = [];
  const command = createGameProfileListReply(profiles, defaults, { render: async model => {
    for (const row of model.rows) for (const cell of row.cells) if (cell) { seen.push(cell.uid); if (cell.region) regions.push(cell.region); }
    expect(JSON.stringify(model)).not.toContain("fixture-private-os"); return renderedFixture(model);
  } });
  for (const page of [1, 2]) await command({ kind: "list", game: "gs", page }, { ...session(), privateFriend: true });
  expect(seen).toHaveLength(13); expect(new Set(seen).size).toBe(13);
  expect(seen).toContain("800000901"); expect(seen).toContain("600000901"); expect(seen).toContain("100000001");
  expect(regions).toContain("亚服"); expect(regions).toContain("美服");
  expect(await readFile(file, "utf8")).toBe(before);
}));

test("out-of-range page, empty owner and invalid authority do not generate images or writes", () => fixture(async (_root, profiles, defaults) => {
  let calls = 0;
  const command = createGameProfileListReply(profiles, defaults, { render: async model => { calls++; return renderedFixture(model); } });
  expect(resultText(await command({ kind: "list", page: 99 }, session()))).toContain("2");
  expect(calls).toBe(0);
  const empty = await createGameProfileListReply(profiles, defaults, { render: rendererFailure })({ kind: "list" }, { ...session(), user: 43 });
  expect(resultText(empty)).toContain("尚无登录档案");
  for (const scope of [{ ...session(), user: "42" }, { ...session(), user: 0 }, { ...session(), isDelegated: true },
    { ...session(), signal: AbortSignal.abort() }, { ...session(), isCurrent: () => false }]) expect(await command({ kind: "list" }, scope)).toBeUndefined();
  expect(calls).toBe(0);
}));

test("cancellation and session revocation during rendering discard both image and fallback", () => fixture(async (_root, profiles, defaults) => {
  const cancellation = new AbortController();
  const cancelled = createGameProfileListReply(profiles, defaults, { render: async model => { cancellation.abort(); return renderedFixture(model); } });
  expect(await cancelled({ kind: "list" }, { ...session(), signal: cancellation.signal })).toBeUndefined();
  let valid = true;
  const revoked = createGameProfileListReply(profiles, defaults, { render: async () => { valid = false; throw Error("fixture-private"); } });
  expect(await revoked({ kind: "list" }, { ...session(), isCurrent: () => valid })).toBeUndefined();
}));

test("profile replacement or addition during render invalidates the entire receipt", () => fixture(async (root, profiles, defaults) => {
  for (const replace of [true, false]) {
    const command = createGameProfileListReply(profiles, defaults, { render: async model => {
      if (replace) await writeFile(join(root, "profiles", "42.yaml"), document(1, 9, 9999));
      else await writeFile(join(root, "profiles", "42-4.yaml"), document(4));
      return renderedFixture(model);
    } });
    const reply = await command({ kind: "list" }, { ...session(), privateFriend: true });
    expect(typeof reply).toBe("string");
    expect(reply).not.toContain("100000001");
    expect(reply).toContain("变");
  }
}));

test("default-profile and asynchronous session verification changes reject stale display fields", () => fixture(async (_root, profiles) => {
  let defaultId = 1;
  const command = createGameProfileListReply(profiles, { read: async () => ({ gs: defaultId }) }, { render: async model => { defaultId = 2; return renderedFixture(model); } });
  expect(resultText(await command({ kind: "list" }, session()))).toContain("变");
  let denied = false;
  const changed = createGameProfileListReply(profiles, { read: async () => ({}) }, { render: async model => { denied = true; return renderedFixture(model); } });
  expect(resultText(await changed({ kind: "list" }, { ...session(), verifySession: async () => { if (denied) throw new DOMException("revoked", "AbortError"); } }))).toContain("变");
}));

test("QQBot list unmasks verified C2C only, preserves opaque-owner boundaries and never invokes Hoyo transport", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-profile-list-qqbot-")), cancel = new AbortController();
  const principal = "a".repeat(64), owner = `qqbot_${principal}`;
  const store = createProfileStore(join(root, "profiles"), { scopedOwner: owner });
  await store.saveLogin(await store.openLoginSlot(owner), { stuid: "1234567", stoken: "fixture-token", mid: "fixture-mid", credentials: {
    cookie: "ltuid=1234567;cookie_token=fixture-cookie;ltoken=fixture-ltoken", stokenCookie: "stuid=1234567;stoken=fixture-token", ltoken: "fixture-ltoken" },
    roles: { gs: [{ uid: "100000001", region: "cn_gf01", nickname: "fixture", gameBiz: "hk4e_cn", chosen: true }], sr: [], zzz: [] } });
  let requests = 0;
  try {
    for (const transport of ["unknown", "c2c", "dm", "group"] as const) {
      const kind = transport === "group" ? "group" : "private";
      const incoming: ProtocolIncomingMessage = { scope: { adapter: "qqbot", instance: "fixture", account: "fixture" }, conversation: { kind, id: kind,
        ...(transport !== "unknown" && { transportKind: transport }) }, actor: "fixture", messageId: "fixture", parts: [] };
      const scope = issueScopedBusinessIdentity({ protocolActor: "fixture", realmKey: "b".repeat(64), authRevision: "fixture", principal,
        conversationKey: protocolConversationKey(incoming), store, dataRoot: root, storageOwnerKey: owner, current: () => true, signal: cancel.signal });
      const business = createQqBotCommonBusiness({ profileScope: scope, signal: cancel.signal, lockFile, transport: async () => { requests++; throw Error("unexpected HTTP"); }, renderProfileList: rendererFailure });
      const context: MessageFallbackContext = { profileOwner: scope, protocolMessage: incoming, message_type: kind, normalizedMessage: "#档案列表",
        isMaster: false, isBotMaster: () => false, reply: () => true };
      try {
        const reply = await business.dispatchNamed("#档案列表", context);
        if (transport === "c2c") {
          expect(typeof reply).toBe("string"); expect(resultText(reply)).toContain("100000001");
          const contradictory = await business.dispatchNamed("#档案列表", { ...context, message_type: "group" });
          expect(resultText(contradictory)).not.toContain("100000001");
        } else {
          expect(reply).toHaveProperty("type", "recallable");
          expect(reply).toHaveProperty("seconds", 120);
          expect(resultText(reply)).toContain("10*****01");
          expect(resultText(reply)).not.toContain("100000001");
        }
        expect(resultText(reply)).not.toContain("fixture-cookie");
        expect(await business.dispatchNamed("#档案列表", { ...context, profileOwner: { ...scope } })).toBeUndefined();
        expect(await business.dispatchNamed("#档案列表", { ...context, protocolMessage: { ...incoming, actor: "other" } })).toBeUndefined();
        scope.abort(); expect(await business.dispatchNamed("#档案列表", context)).toBeUndefined();
      } finally { business.close(); }
    }
    expect(requests).toBe(0);
  } finally { cancel.abort(); await rm(root, { recursive: true, force: true }); }
});

test("QQBot revocation and conversation changes while C2C rendering is pending discard the full-UID image and fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-profile-list-pending-")), cancel = new AbortController();
  const principal = "b".repeat(64), owner = `qqbot_${principal}`, store = createProfileStore(join(root, "profiles"), { scopedOwner: owner });
  await store.saveLogin(await store.openLoginSlot(owner), { stuid: "1234567", stoken: "fixture-token", mid: "fixture-mid", credentials: {
    cookie: "ltuid=1234567;cookie_token=fixture-cookie;ltoken=fixture-ltoken", stokenCookie: "stuid=1234567;stoken=fixture-token", ltoken: "fixture-ltoken" },
    roles: { gs: [{ uid: "100000001", region: "cn_gf01", nickname: "fixture", gameBiz: "hk4e_cn", chosen: true }], sr: [], zzz: [] } });
  try {
    for (const revoke of ["scope", "conversation"] as const) {
      const conversation = { kind: "private" as const, transportKind: "c2c", id: revoke };
      const incoming: ProtocolIncomingMessage = { scope: { adapter: "qqbot", instance: "fixture", account: "fixture" }, conversation, actor: "fixture", messageId: "fixture", parts: [] };
      const scope = issueScopedBusinessIdentity({ protocolActor: "fixture", realmKey: "a".repeat(64), authRevision: "fixture", principal,
        conversationKey: protocolConversationKey(incoming), store, dataRoot: root, storageOwnerKey: owner, current: () => true, signal: cancel.signal });
      const ready = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      const business = createQqBotCommonBusiness({ profileScope: scope, signal: cancel.signal, lockFile, transport: async () => { throw Error("unexpected HTTP"); },
        renderProfileList: async model => { expect(JSON.stringify(model)).toContain("100000001"); ready.resolve(); await gate.promise;
          if (revoke === "conversation") throw Error("fixture-render-reject"); return renderedFixture(model); } });
      const context: MessageFallbackContext = { profileOwner: scope, protocolMessage: incoming, message_type: "private", normalizedMessage: "#档案列表",
        isMaster: false, isBotMaster: () => false, reply: () => true };
      try {
        const pending = business.dispatchNamed("#档案列表", context); await ready.promise;
        if (revoke === "scope") scope.abort(); else conversation.transportKind = "dm";
        gate.resolve(); expect(await pending).toBeUndefined();
      } finally { gate.resolve(); business.close(); }
    }
  } finally { cancel.abort(); await rm(root, { recursive: true, force: true }); }
});
