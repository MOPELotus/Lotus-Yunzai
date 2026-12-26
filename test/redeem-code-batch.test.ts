import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "../packages/account/index.ts";
import { createManualRedeemCommand, isManualRedeemCommand } from "../lib/redeem-code-manual.ts";
import { parseManualRedeemBatch, runManualRedeemBatch } from "../lib/redeem-code-batch.ts";
import type { CommandContext } from "../lib/commands.ts";

const context = { user_id: 42, message_type: "private", privateCredentialSignal: new AbortController().signal } as CommandContext;
const role = { game_uid: "100000042", game_biz: "hk4e_cn", region: "cn_gf01", is_chosen: true };
const ok = (data: unknown) => Response.json({ retcode: 0, data });
async function fixture(run: (root: string, profiles: ReturnType<typeof createProfileStore>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "manual-redeem-batch-"));
  try {
    await writeFile(join(root, "42.yaml"), Bun.YAML.stringify({ version: 1, enabled: false, user: { qq: "42" }, profile: { id: 1 },
      account: { ltuid: "123", stuid: "123", cookie: "account_id=123; cookie_token=fixture", stoken: "fixture", current_uid: { gs: role.game_uid }, game_roles: { gs: [role] } } }));
    await run(root, createProfileStore(root));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("manual batch grammar requires explicit own profile and bounds raw inputs before deduplication", () => {
  expect(isManualRedeemCommand("#批量兑换码 档案1 One,two；ONE\nTHREE")).toBe(true);
  expect(parseManualRedeemBatch("#批量兑换码 档案1 One,two；ONE\nTHREE")).toEqual({ request: { game: "gs", profileId: 1, codes: ["One", "two", "THREE"], duplicates: 1 } });
  expect(parseManualRedeemBatch("*批量兑换码 档案 2 ONE TWO")).toMatchObject({ request: { game: "sr", profileId: 2 } });
  expect(parseManualRedeemBatch("%批量兑换码 档案1 ONE TWO")).toMatchObject({ request: { game: "zzz" } });
  for (const message of ["#批量兑换码 ONE TWO", "#批量兑换码 档案1 ONE @43", "#批量兑换码 档案1", "#批量兑换码 43 档案1 ONE"]) expect(parseManualRedeemBatch(message)).toEqual({ error: "usage" });
  expect(parseManualRedeemBatch(`#批量兑换码 档案1 ${Array(21).fill("DUPLICATE").join(" ")}`)).toEqual({ error: "limit" });
  expect(isManualRedeemCommand("#兑换码使用 ONE")).toBe(true);
});

test("manual batches keep durable existing account/role deduplication and never echo raw codes", () => fixture(async (root, profiles) => {
  const submitted: string[] = [], waited: number[] = [];
  const transport = async (url: URL) => {
    if (url.hostname === "api-takumi.mihoyo.com") return ok({ list: [role] });
    submitted.push(url.searchParams.get("cdkey")!); return ok({});
  };
  const create = () => createManualRedeemCommand(profiles, join(root, "manual.json"), new AbortController().signal, transport,
    { batchWait: async ms => { waited.push(ms); } });
  const first = await create()("#批量兑换码 档案1 FIXTURE_FIRST fixture_first FIXTURE_SECOND", context);
  expect(submitted).toEqual(["FIXTURE_FIRST", "FIXTURE_SECOND"]);
  expect(first).not.toMatch(/FIXTURE_FIRST|FIXTURE_SECOND/iu);
  expect(waited).toEqual([1000]);
  await create()("#批量兑换码 档案1 fixture_first fixture_second", context);
  expect(submitted).toHaveLength(2);
  const journal = await readFile(join(root, "manual.json"), "utf8");
  expect(journal).not.toMatch(/fixture_first|fixture_second|cookie_token|100000042/iu);
  expect(Object.values(JSON.parse(journal)).filter((row: any) => row?.outcome === "succeeded")).toHaveLength(2);
}));

test("manual batch stops after a service limit or uncertain write and requires own private authority", () => fixture(async (root, profiles) => {
  for (const retcode of [-2016, 1034]) {
    let writes = 0;
    const command = createManualRedeemCommand(profiles, join(root, `${retcode}.json`), new AbortController().signal,
      async url => { if (url.hostname === "api-takumi.mihoyo.com") return ok({ list: [role] }); writes++; return Response.json({ retcode }); }, { batchWait: async () => {} });
    await command("#批量兑换码 档案1 FIRST SECOND THIRD", context);
    expect(writes).toBe(1);
  }
  let calls = 0;
  const command = createManualRedeemCommand(profiles, join(root, "authority.json"), new AbortController().signal,
    async url => { calls++; if (url.hostname === "api-takumi.mihoyo.com") return ok({ list: [role] }); throw Error("fixture-after-send"); }, { batchWait: async () => {} });
  for (const patch of [{ message_type: "group" }, { privateCredentialSignal: undefined }, { user_id: 0 }, { isDelegated: true }, { message_type: "terminal" }]) {
    await command("#批量兑换码 档案1 FIRST SECOND", { ...context, ...patch } as CommandContext);
  }
  expect(calls).toBe(0);
  await command("#批量兑换码 档案1 FIRST SECOND THIRD", context);
  expect(calls).toBe(2);
}));

test("batch sequencing reports bounded progress and checks cancellation before the next write", async () => {
  const abort = new AbortController(), codes = Array.from({ length: 12 }, (_, index) => `CODE_${index}`), progress: number[] = [], executed: string[] = [];
  const result = await runManualRedeemBatch({ game: "gs", profileId: 1, codes, duplicates: 0 }, { signal: abort.signal,
    wait: async () => {}, progress: completed => { progress.push(completed); },
    execute: async code => { executed.push(code); return { outcome: executed.length === 7 ? "unknown" : "succeeded" }; } });
  expect(progress).toEqual([5]); expect(result.remaining).toBe(5); expect(executed).toHaveLength(7);
  const stopped = new AbortController(); let writes = 0;
  await expect(runManualRedeemBatch({ game: "gs", profileId: 1, codes, duplicates: 0 }, { signal: stopped.signal,
    wait: async () => { stopped.abort(); }, execute: async () => { writes++; return { outcome: "succeeded" }; } })).rejects.toBeDefined();
  expect(writes).toBe(1);
});

test("a batch pins the profile revision and target across codes while its own role sync can advance revision", async () => {
  for (const change of ["account", "selected-role"] as const) await fixture(async (root, profiles) => {
    let writes = 0, roleQueries = 0;
    const command = createManualRedeemCommand(profiles, join(root, `${change}.json`), new AbortController().signal,
      async url => { if (url.hostname === "api-takumi.mihoyo.com") { roleQueries++; return ok({ list: [role] }); } writes++; return ok({}); },
      { batchWait: async () => {
        const file = join(root, "42.yaml"), document = Bun.YAML.parse(await readFile(file, "utf8")) as any;
        if (change === "account") document.account.stuid = "456";
        else document.account.current_uid.gs = "100000099";
        await writeFile(file, Bun.YAML.stringify(document));
      } });
    const reply = await command("#批量兑换码 档案1 FIRST SECOND THIRD", context);
    expect(writes).toBe(1); expect(roleQueries).toBe(1); expect(reply).toContain("档案已变更");
  });
});

test("concurrent batches for one owner/profile/game do not execute a second submission", () => fixture(async (root, profiles) => {
  let release!: () => void, started!: () => void, writes = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }), sent = new Promise<void>(resolve => { started = resolve; });
  const command = createManualRedeemCommand(profiles, join(root, "concurrent.json"), new AbortController().signal,
    async url => { if (url.hostname === "api-takumi.mihoyo.com") return ok({ list: [role] }); writes++; started(); await gate; return ok({}); },
    { batchWait: async () => {} });
  const first = command("#批量兑换码 档案1 FIRST", context);
  await sent;
  await command("#批量兑换码 档案1 SECOND", context);
  expect(writes).toBe(1); release(); await first; expect(writes).toBe(1);
}));
