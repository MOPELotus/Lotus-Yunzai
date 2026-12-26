import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProfileStore } from "@lotus-yunzai/account";
import { CheckinAudienceError, createCheckinAudienceService, type CheckinAudienceAccess, type CheckinAudienceContacts } from "../lib/checkin-audience.ts";

async function fixture(run: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>) {
  const f = await makeFixture();
  try { await run(f); } finally { await rm(f.root, { recursive: true, force: true }); }
}
async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-audience-"));
  const users = join(root, "users"), directory = join(root, "audience");
  await mkdir(users);
  const original = "user:\n  qq: '123'\nenabled: true\naccount:\n  cookie: 'fixture-only=1'\nprofile:\n  id: 1\n";
  await writeFile(join(users, "123.yaml"), original, { mode: 0o600 });
  const profiles = createProfileStore(users);
  let contacts: CheckinAudienceContacts = { friends: new Set(), groups: new Map(), allGroupsComplete: true };
  let now = 1_800_000_000_000, allowed = true, calls = 0;
  const controller = new AbortController();
  const access: CheckinAudienceAccess = { actor: "42", session: "onebot:99:42:private", administrator: () => true,
    signal: controller.signal, authorized: () => allowed };
  const make = () => createCheckinAudienceService({ directory, profiles, lockSubject: "fixture",
    readContacts: async () => { calls++; return contacts; }, now: () => now });
  return { root, users, directory, original, profiles, access, service: make(), make,
    setContacts(value: CheckinAudienceContacts) { contacts = value; }, calls: () => calls,
    setNow(value: number) { now = value; }, now: () => now,
    revoke() { allowed = false; }, controller };
}
const rows = [{ qq: "123", profileId: 1 }, { qq: "456", profileId: 2 }, { qq: "789", profileId: 1 }];

test("default audience retains registered profiles without reading contacts or changing archives", () => fixture(async f => {
  expect(await f.service.scope()).toEqual({ mode: "profiles" });
  expect(await f.service.select(rows, f.access.signal)).toBe(rows);
  expect(f.calls()).toBe(0);
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("explicit scopes filter only existing rows and persist private settings", () => fixture(async f => {
  f.setContacts({ friends: new Set(["123", "999"]), groups: new Map([[601, new Set(["456", "999"])]]), allGroupsComplete: true });
  await f.service.setScope({ mode: "friends" }, f.access);
  expect(await f.service.select(rows, f.access.signal)).toEqual([rows[0]!]);
  await f.service.setScope({ mode: "groups", groups: [601, 601] }, f.access);
  expect(await f.service.select(rows, f.access.signal)).toEqual([rows[1]!]);
  await f.service.setScope({ mode: "either", groups: [601] }, f.access);
  expect(await f.service.select(rows, f.access.signal)).toEqual([rows[0]!, rows[1]!]);
  expect(await f.make().scope()).toEqual({ mode: "either", groups: [601] });
  expect((await stat(join(f.directory, "scope.json"))).mode & 0o777).toBe(0o600);
  expect((await stat(f.directory)).mode & 0o777).toBe(0o700);
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("missing or invalid contact snapshots fail the selected scope instead of treating them as empty", () => fixture(async f => {
  await f.service.setScope({ mode: "groups", groups: [601] }, f.access);
  await expect(f.service.select(rows, f.access.signal)).rejects.toMatchObject({ code: "unavailable" });
  await f.service.setScope({ mode: "friends" }, f.access);
  f.setContacts({ groups: new Map(), allGroupsComplete: false });
  await expect(f.service.select(rows, f.access.signal)).rejects.toMatchObject({ code: "unavailable" });
  f.setContacts({ friends: new Set(["../123"]), groups: new Map(), allGroupsComplete: true });
  await expect(f.service.select(rows, f.access.signal)).rejects.toMatchObject({ code: "unavailable" });
}));

test("scope mutation and other-owner audit require administrator permission and live access", () => fixture(async f => {
  const ordinary = { ...f.access, administrator: () => false };
  await expect(f.service.setScope({ mode: "friends" }, ordinary)).rejects.toMatchObject({ code: "denied" });
  await expect(f.service.audit("123", undefined, ordinary)).rejects.toMatchObject({ code: "denied" });
  await expect(f.service.setScope({ mode: "groups", groups: [] }, f.access)).rejects.toMatchObject({ code: "invalid" });
  f.revoke();
  await expect(f.service.audit("123", undefined, f.access)).rejects.toMatchObject({ code: "denied" });
  expect(await f.service.scope()).toEqual({ mode: "profiles" });
}));

test("audit protects current contacts and unknown membership and leaves credential bytes untouched", () => fixture(async f => {
  f.setContacts({ friends: new Set(["123"]), groups: new Map(), allGroupsComplete: false });
  expect(await f.service.audit("123", undefined, f.access)).toMatchObject({ rows: [{ status: "linked" }], token: undefined });
  f.setContacts({ groups: new Map(), allGroupsComplete: false });
  expect(await f.service.audit("123", undefined, f.access)).toMatchObject({ rows: [{ status: "unknown" }], token: undefined });
  f.setContacts({ friends: new Set(), groups: new Map([[601, new Set(["123"])]]), allGroupsComplete: true });
  expect(await f.service.audit("123", undefined, f.access)).toMatchObject({ rows: [{ status: "linked" }], token: undefined });
  expect(await f.service.audit("123", 99, f.access)).toMatchObject({ rows: [{ status: "unreadable" }], token: undefined });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("confirmation is session bound, rechecks current relationships and expires after five minutes", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  expect(plan.token).toMatch(/^[a-f0-9]{32}$/u);
  await expect(f.service.confirm(plan.token!, { ...f.access, session: "milky:99:42:private" })).rejects.toMatchObject({ code: "expired" });
  f.setContacts({ friends: new Set(["123"]), groups: new Map(), allGroupsComplete: true });
  await expect(f.service.confirm(plan.token!, f.access)).rejects.toMatchObject({ code: "changed" });
  f.setContacts({ friends: new Set(), groups: new Map(), allGroupsComplete: true });
  f.setNow(f.now() + 5 * 60_000 + 1);
  await expect(f.service.confirm(plan.token!, f.access)).rejects.toMatchObject({ code: "expired" });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("explicit confirmation isolates original bytes and restores after service restart without exposing credentials", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  expect(JSON.stringify(plan)).not.toContain("fixture-only");
  const result = await f.service.confirm(plan.token!, f.access);
  expect(result).toEqual({ token: plan.token!, count: 1, skipped: 0 });
  await expect(readFile(join(f.users, "123.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
  const archive = join(f.directory, "quarantine", plan.token!, "123.yaml");
  expect(await readFile(archive, "utf8")).toBe(f.original);
  expect((await stat(archive)).mode & 0o777).toBe(0o600);
  expect((await stat(join(f.directory, "quarantine", plan.token!))).mode & 0o777).toBe(0o700);
  await expect(f.service.confirm(plan.token!, f.access)).rejects.toMatchObject({ code: "expired" });
  await expect(f.make().restore(plan.token!, { ...f.access, session: "other" })).rejects.toMatchObject({ code: "expired" });
  expect(await f.make().restore(plan.token!, f.access)).toEqual({ count: 1, skipped: 0 });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("profile revision changes and new logins are preserved during cleanup and undo", () => fixture(async f => {
  const before = await f.service.audit("123", undefined, f.access);
  await writeFile(join(f.users, "123.yaml"), f.original + "new: true\n");
  expect(await f.service.confirm(before.token!, f.access)).toMatchObject({ count: 0, skipped: 1 });
  const plan = await f.service.audit("123", undefined, f.access);
  expect(await f.service.confirm(plan.token!, f.access)).toMatchObject({ count: 1, skipped: 0 });
  await writeFile(join(f.users, "123.yaml"), "new-login: true\n", { mode: 0o600 });
  expect(await f.service.restore(plan.token!, f.access)).toEqual({ count: 0, skipped: 1 });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe("new-login: true\n");
}));

test("revocation, cancellation and restore expiry prevent mutations", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  f.controller.abort();
  await expect(f.service.confirm(plan.token!, f.access)).rejects.toThrow();
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("restore refuses expired archives, traversal and symlinked private roots", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  await f.service.confirm(plan.token!, f.access);
  f.setNow(f.now() + 24 * 60 * 60_000 + 1);
  await expect(f.service.restore(plan.token!, f.access)).rejects.toMatchObject({ code: "expired" });
  await expect(f.service.restore("../123", f.access)).rejects.toMatchObject({ code: "invalid" });
  const target = join(f.root, "target"), path = join(f.root, "linked");
  await mkdir(target);
  await symlink(target, path);
  const service = createCheckinAudienceService({ directory: path, profiles: f.profiles, lockSubject: "fixture",
    readContacts: async () => ({ friends: new Set(), groups: new Map(), allGroupsComplete: true }) });
  await expect(service.setScope({ mode: "friends" }, f.access)).rejects.toBeInstanceOf(CheckinAudienceError);
}));

test("active symlinks and archive symlinks cannot be cleaned or published", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  const outside = join(f.root, "outside.yaml");
  await writeFile(outside, f.original, { mode: 0o600 });
  await rm(join(f.users, "123.yaml"));
  await symlink(outside, join(f.users, "123.yaml"));
  expect(await f.service.confirm(plan.token!, f.access)).toMatchObject({ count: 0, skipped: 1 });
  expect(await readFile(outside, "utf8")).toBe(f.original);
  await rm(join(f.users, "123.yaml"));
  await writeFile(join(f.users, "123.yaml"), f.original, { mode: 0o600 });
  const next = await f.service.audit("123", undefined, f.access);
  await f.service.confirm(next.token!, f.access);
  const archive = join(f.directory, "quarantine", next.token!, "123.yaml");
  await rm(archive);
  await symlink(outside, archive);
  expect(await f.service.restore(next.token!, f.access)).toEqual({ count: 0, skipped: 1 });
  await expect(readFile(join(f.users, "123.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
}));

test("administrator revocation is checked again when a previously authorized cleanup is confirmed", () => fixture(async f => {
  let administrator = true;
  const access = { ...f.access, administrator: () => administrator };
  const plan = await f.service.audit("123", undefined, access);
  administrator = false;
  await expect(f.service.confirm(plan.token!, access)).rejects.toMatchObject({ code: "denied" });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("undo recovers its own interrupted hardlink publication and preserves an unrelated new login", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  await f.service.confirm(plan.token!, f.access);
  const staged = join(f.users, `.audience-restore-${plan.token!}-123.yaml`);
  await writeFile(staged, f.original, { mode: 0o600 });
  const { link } = await import("node:fs/promises");
  await link(staged, join(f.users, "123.yaml"));
  expect((await stat(staged)).nlink).toBe(2);
  expect(await f.make().restore(plan.token!, f.access)).toEqual({ count: 1, skipped: 0 });
  expect((await stat(join(f.users, "123.yaml"))).nlink).toBe(1);
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
  await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(f.directory, "quarantine", plan.token!, "123.yaml"), "utf8")).toBe(f.original);
}));

test("undo can reuse a durable stage left before create-only publication", () => fixture(async f => {
  const plan = await f.service.audit("123", undefined, f.access);
  await f.service.confirm(plan.token!, f.access);
  await writeFile(join(f.users, `.audience-restore-${plan.token!}-123.yaml`), f.original, { mode: 0o600 });
  expect(await f.make().restore(plan.token!, f.access)).toEqual({ count: 1, skipped: 0 });
  expect(await readFile(join(f.users, "123.yaml"), "utf8")).toBe(f.original);
}));

test("scope changes cancel the previous scope signal while unchanged scope and default reads remain live", () => fixture(async f => {
  const initial = f.service.scopeSignal;
  expect(initial.aborted).toBe(false);
  expect(await f.service.select(rows, f.access.signal)).toBe(rows);
  expect(f.calls()).toBe(0);
  await f.service.setScope({ mode: "profiles" }, f.access);
  expect(f.service.scopeSignal).toBe(initial); expect(initial.aborted).toBe(false);
  await f.service.setScope({ mode: "groups", groups: [602, 601] }, f.access);
  expect(initial.aborted).toBe(true);
  const current = f.service.scopeSignal;
  expect(current.aborted).toBe(false);
  await f.service.setScope({ mode: "groups", groups: [601, 602, 601] }, f.access);
  expect(f.service.scopeSignal).toBe(current); expect(current.aborted).toBe(false);
}));

test("an in-flight contact selection cannot return rows authorized by a retired scope", () => fixture(async f => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const service = createCheckinAudienceService({ directory: f.directory, profiles: f.profiles, lockSubject: "fixture",
    readContacts: async () => { entered.resolve(); await finish.promise; return { friends: new Set(["123"]), groups: new Map(), allGroupsComplete: true }; } });
  await service.setScope({ mode: "friends" }, f.access);
  const pending = service.select(rows, f.access.signal);
  await entered.promise;
  await service.setScope({ mode: "profiles" }, f.access);
  finish.resolve();
  await expect(pending).rejects.toThrow();
}));
