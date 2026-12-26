import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createProfileStore } from "@lotus-yunzai/account";
import { accountCommands } from "../lib/account-commands.ts";
import type { CommandContext } from "../lib/commands.ts";
import { lockFile } from "../lib/file-lock.ts";

function document(accountId = "8001") {
  return { user: { qq: "42" }, profile: { id: 1 }, enabled: true,
    account: { stuid: accountId, ltuid: accountId, stoken: `fixture-stoken-${accountId}`, ltoken: "fixture-ltoken",
      cookie: `ltuid=${accountId}; ltoken=fixture-ltoken; cookie_token=fixture-cookie;`,
      stoken_cookie: `stuid=${accountId}; stoken=fixture-stoken-${accountId};`,
      current_uid: { gs: "100123456" }, game_roles: { gs: [{ uid: "100123456", region: "cn_gf01", game_biz: "hk4e_cn" }] } },
    games: { os: { verified_account_id: "9001", verified_realm: "SG",
      cookie: "account_id=9001; cookie_token=fixture-os-cookie",
      verified_activity_cookie: "ltuid=9001; ltoken=fixture-os-ltoken" } },
    device: { id: "fixture-device", fp: "0123456789abc", bound: true }, schedule: { mode: "fixed", fixed_time: "08:00" } };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-account-clear-revocation-")), path = join(root, "42.yaml");
  await writeFile(path, Bun.YAML.stringify(document()));
  return { root, path, store: createProfileStore(root), module: accountCommands(root, () => true),
    async close() { await rm(root, { recursive: true, force: true }); } };
}
async function waitForStaging(root: string) {
  const deadline = performance.now() + 1000;
  do {
    if ((await readdir(root)).some(name => name.startsWith(".profile-write-"))) return;
    await delay(5);
  } while (performance.now() < deadline);
  throw new Error("fixture-clear-did-not-reach-profile-lock");
}

for (const messageType of ["private", "group"] as const) {
  test(`clearing login stops after ${messageType} session cancellation while awaiting the profile lock`, async () => {
    const f = await fixture(), connection = new AbortController();
    let held: Awaited<ReturnType<typeof lockFile>> | undefined;
    try {
      const before = await readFile(f.path);
      held = await lockFile(join(f.root, ".42.yaml.lotus-profile.sqlite"), "fixture-profile-lock");
      const context: CommandContext = { user_id: 42, isMaster: false, message_type: messageType,
        ...(messageType === "private" ? { privateCredentialSignal: connection.signal } : { groupActivitySignal: connection.signal }) };
      const clearing = f.module.commands["#清除登录"]!("", context);
      await waitForStaging(f.root);
      connection.abort();
      held.close(); held = undefined;
      expect(await clearing).toEqual([]);
      expect(await readFile(f.path)).toEqual(before);
      expect((await f.store.summary("42", 1)).loggedIn).toBe(true);
    } finally { held?.close(); await f.close(); }
  });
}

test("a rebound login published by the current lock owner cannot be removed by the stale clear request", async () => {
  const f = await fixture(), connection = new AbortController();
  let held: Awaited<ReturnType<typeof lockFile>> | undefined;
  try {
    held = await lockFile(join(f.root, ".42.yaml.lotus-profile.sqlite"), "fixture-profile-lock");
    const clearing = f.module.commands["#清除登录"]!("", {
      user_id: 42, isMaster: false, message_type: "private", privateCredentialSignal: connection.signal,
    });
    await waitForStaging(f.root);
    const replacement = Bun.YAML.stringify(document("8002")), staged = join(f.root, ".fixture-new-login");
    await writeFile(staged, replacement, { mode: 0o600 });
    await rename(staged, f.path);
    held.close(); held = undefined;
    const reply = await clearing;
    expect(typeof reply).toBe("string");
    expect(reply).not.toContain("已清除");
    expect(await readFile(f.path, "utf8")).toBe(replacement);
    expect((await f.store.accountContext("42", 1)).account.stuid).toBe("8002");
  } finally { held?.close(); await f.close(); }
});

test("an active clear removes domestic and overseas credentials together and preserves existing role/device/settings data", async () => {
  const f = await fixture(), connection = new AbortController();
  try {
    const reply = await f.module.commands["#清除登录"]!("", {
      user_id: 42, isMaster: false, message_type: "private", privateCredentialSignal: connection.signal,
    });
    expect(reply).toContain("已清除");
    const after = Bun.YAML.parse(await readFile(f.path, "utf8")) as
      Omit<ReturnType<typeof document>, "games"> & { games: { os: Partial<ReturnType<typeof document>["games"]["os"]> } };
    for (const key of ["stuid", "ltuid", "stoken", "ltoken", "cookie", "stoken_cookie"] as const) expect(after.account[key]).toBe("");
    expect(after.games.os).toEqual({});
    expect(after.account.current_uid).toEqual(document().account.current_uid);
    expect(after.account.game_roles).toEqual(document().account.game_roles);
    expect(after.device).toEqual(document().device);
    expect(after.schedule).toEqual(document().schedule);
    expect((await f.store.summary("42", 1)).loggedIn).toBe(false);
  } finally { await f.close(); }
});
