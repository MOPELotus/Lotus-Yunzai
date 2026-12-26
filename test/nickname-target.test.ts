import { afterEach, expect, test } from "bun:test";
import { createNicknameTargets, validNickname, type NicknameGroupMember, type NicknameTargetScope } from "../lib/nickname-target.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

function fixture(options: Partial<Parameters<typeof createNicknameTargets>[0]> = {}) {
  const controller = new AbortController(), connection = new AbortController();
  let rows: readonly NicknameGroupMember[] | undefined = [{ id: 43, name: "小荷" }, { id: 44, name: "小荷的朋友" }];
  let time = 100, reads = 0;
  const targets = createNicknameTargets({ signal: controller.signal, now: () => time, ...options });
  const scope: NicknameTargetScope = { adapter: "onebot", bot: 99, actor: 42, group: 100,
    connection: connection.signal, async readMembers() { reads++; return rows; } };
  cleanup.push(() => { targets.dispose(); controller.abort(); connection.abort(); });
  return { targets, scope, controller, connection, setRows(value: typeof rows) { rows = value; },
    setTime(value: number) { time = value; }, reads: () => reads };
}

test("nickname targets prefer an exact normalized live nickname and otherwise use bounded substring matches", async () => {
  const f = fixture();
  expect(await f.targets.resolve("#面板", "小荷", f.scope)).toEqual({ kind: "target", command: "#面板", user: 43 });
  expect(await f.targets.resolve("*面板", "朋友", f.scope)).toEqual({ kind: "target", command: "*面板", user: 44 });
  f.setRows([{ id: 43, name: "Ａlice" }, { id: 44, name: "Alice Fan" }, { id: 99, name: "Bot" }]);
  expect(await f.targets.resolve("#面板", "alice", f.scope)).toEqual({ kind: "target", command: "#面板", user: 43 });
  expect(await f.targets.resolve("#面板", "Bot", f.scope)).toEqual({ kind: "notice", notice: "missing" });
  expect(f.reads()).toBe(4);
});

test("nickname choices bind adapter, bot, actor, group and the original connection", async () => {
  const f = fixture();
  f.setRows([{ id: 44, name: "小荷" }, { id: 43, name: "小荷" }]);
  expect(await f.targets.resolve("#纳西妲面板2", "小荷", f.scope)).toEqual({ kind: "choices",
    choices: [{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }], seconds: 30 });
  const otherConnection = new AbortController();
  for (const patch of [{ adapter: "milky" }, { bot: 98 }, { actor: 41 }, { group: 101 }, { connection: otherConnection.signal }]) {
    expect(await f.targets.select("#选择查询成员 2", { ...f.scope, ...patch })).toEqual({ kind: "notice", notice: "expired" });
  }
  expect(f.reads()).toBe(1);
  expect(await f.targets.select("#选择查询成员 2", f.scope)).toEqual({ kind: "target", command: "#纳西妲面板2", user: 44 });
  expect(f.reads()).toBe(2);
  expect(await f.targets.select("#选择查询成员 2", f.scope)).toEqual({ kind: "notice", notice: "expired" });
});

test("invalid choices can be retried, cancellation and expiry clear the original selection", async () => {
  const f = fixture();
  f.setRows([{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }]);
  await f.targets.resolve("#面板", "小荷", f.scope);
  for (const input of ["#选择查询成员", "#选择查询成员 0", "#选择查询成员 -1", "#选择查询成员 99", "#选择查询成员 abc"]) {
    expect(await f.targets.select(input, f.scope)).toEqual({ kind: "notice", notice: "invalid" });
  }
  expect(await f.targets.select("#取消查询成员", f.scope)).toEqual({ kind: "notice", notice: "cancelled" });
  expect(await f.targets.select("#选择查询成员 1", f.scope)).toEqual({ kind: "notice", notice: "expired" });
  await f.targets.resolve("#面板", "小荷", f.scope);
  f.setTime(30_100);
  expect(await f.targets.select("#选择查询成员 1", f.scope)).toEqual({ kind: "notice", notice: "expired" });
  expect(f.reads()).toBe(2);
});

test("selection rechecks the chosen member and nickname before reusing the saved read-only command", async () => {
  for (const next of [[{ id: 43, name: "改名" }], [{ id: 44, name: "小荷" }]]) {
    const f = fixture();
    f.setRows([{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }]);
    await f.targets.resolve("#面板", "小荷", f.scope);
    f.setRows(next);
    expect(await f.targets.select("#选择查询成员 1", f.scope)).toEqual({ kind: "notice", notice: "expired" });
    expect(await f.targets.select("#选择查询成员 1", f.scope)).toEqual({ kind: "notice", notice: "expired" });
  }
});

test("a revoked saved query discards its selection before reading the group roster", async () => {
  const f = fixture();
  f.setRows([{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }]);
  await f.targets.resolve("*面板", "小荷", f.scope);
  const commands: string[] = [];
  expect(await f.targets.select("#选择查询成员 1", f.scope, command => { commands.push(command); return false; }))
    .toEqual({ kind: "aborted" });
  expect(commands).toEqual(["*面板"]);
  expect(f.reads()).toBe(1);
  expect(await f.targets.select("#选择查询成员 1", f.scope, () => true)).toEqual({ kind: "notice", notice: "expired" });
  expect(f.reads()).toBe(1);
});

test("roster, match, timeout and pending limits never guess a target from incomplete data", async () => {
  const f = fixture({ maxMembers: 9, maxMatches: 2, timeoutMs: 5, capacity: 1 });
  f.setRows(Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: "小荷" })));
  expect(await f.targets.resolve("#面板", "小荷", f.scope)).toEqual({ kind: "notice", notice: "unavailable" });
  f.setRows([{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }, { id: 45, name: "小荷" }]);
  expect(await f.targets.resolve("#面板", "小荷", f.scope)).toEqual({ kind: "notice", notice: "too-many" });
  f.setRows([{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }]);
  await f.targets.resolve("#面板", "小荷", f.scope);
  await f.targets.resolve("#面板", "小荷", { ...f.scope, actor: 41 });
  expect(await f.targets.select("#选择查询成员 1", f.scope)).toEqual({ kind: "notice", notice: "expired" });
  expect(await f.targets.resolve("#面板", "小荷", { ...f.scope, readMembers: async () => { throw Error("fixture"); } }))
    .toEqual({ kind: "notice", notice: "unavailable" });
  f.setRows([{ id: 43, name: "小荷" }, { id: 43, name: "不同昵称" }]);
  expect(await f.targets.resolve("#面板", "小荷", f.scope)).toEqual({ kind: "notice", notice: "unavailable" });
  expect(await f.targets.resolve("#面板", "小荷", { ...f.scope, readMembers: async () => new Promise(() => {}) }))
    .toEqual({ kind: "notice", notice: "unavailable" });
});

test("timed out adapter reads keep their capacity slots until the underlying promises settle", async () => {
  const f = fixture({ timeoutMs: 5, capacity: 2 });
  const first = Promise.withResolvers<readonly NicknameGroupMember[]>();
  const second = Promise.withResolvers<readonly NicknameGroupMember[]>();
  let calls = 0;
  const scope = { ...f.scope, readMembers() {
    calls++;
    if (calls === 1) return first.promise;
    if (calls === 2) return second.promise;
    return Promise.resolve([{ id: 43, name: "小荷" }]);
  } };
  expect(await f.targets.resolve("#面板", "小荷", scope)).toEqual({ kind: "notice", notice: "unavailable" });
  expect(await f.targets.resolve("#面板", "小荷", scope)).toEqual({ kind: "notice", notice: "unavailable" });
  expect(calls).toBe(2);
  for (const actor of [42, 41, 40]) {
    expect(await f.targets.resolve("#面板", "小荷", { ...scope, actor })).toEqual({ kind: "notice", notice: "unavailable" });
  }
  expect(calls).toBe(2);
  first.resolve([{ id: 43, name: "小荷" }]);
  // Allow the read's chained settlement handler to release its slot.
  await Bun.sleep(0);
  expect(await f.targets.resolve("#新面板", "小荷", scope)).toEqual({ kind: "target", command: "#新面板", user: 43 });
  expect(calls).toBe(3);
  second.reject(Error("fixture late failure"));
  await Bun.sleep(0);
  expect(await f.targets.resolve("#新面板", "小荷", scope)).toEqual({ kind: "target", command: "#新面板", user: 43 });
  expect(calls).toBe(4);
});

test("new queries supersede an older pending roster and disconnects abort reads", async () => {
  const f = fixture();
  const first = Promise.withResolvers<readonly NicknameGroupMember[]>();
  const old = f.targets.resolve("#旧面板", "小荷", { ...f.scope, readMembers: () => first.promise });
  expect(await f.targets.resolve("#新面板", "小荷", f.scope)).toEqual({ kind: "target", command: "#新面板", user: 43 });
  first.resolve([{ id: 45, name: "小荷" }]);
  expect(await old).toEqual({ kind: "aborted" });
  const next = f.targets.resolve("#面板", "小荷", { ...f.scope, readMembers: async () => new Promise(() => {}) });
  f.connection.abort();
  expect(await next).toEqual({ kind: "aborted" });
  expect(validNickname("\u200b小荷")).toBe(false);
  expect(validNickname("x".repeat(81))).toBe(false);
});
