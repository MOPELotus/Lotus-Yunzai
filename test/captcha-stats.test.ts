import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCaptchaStatistics } from "../lib/captcha-stats.ts";
import { captchaStatisticsCommands } from "../lib/captcha-stats-commands.ts";
import { createCaptchaService } from "../lib/captcha/service.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "captcha-stats-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
test("statistics persist one terminal event per run and isolate owner/profile/game/Shanghai dates", () => fixture(async root => {
  let now = Date.parse("2026-12-31T15:59:00Z");
  const file = join(root, "statistics.sqlite"), statistics = createCaptchaStatistics(file, { now: () => now });
  const context = { qq: "42", profileId: 1, game: "genshin" };
  expect(statistics.record(context, { type: "automatic" }, "fixture-first-run")).toBe(false);
  expect(statistics.record(context, { type: "accepted" }, "fixture-first-run")).toBe(true);
  expect(statistics.record(context, { type: "failed" }, "fixture-first-run")).toBe(false);
  statistics.record({ ...context, game: "not-inferred" }, { type: "failed" }, "fixture-other-run");
  statistics.record({ ...context, qq: "43" }, { type: "failed" }, "fixture-owner-run");
  statistics.record({ ...context, profileId: 2 }, { type: "failed" }, "fixture-profile-run");
  expect(statistics.query({ owner: "42", profileId: 1, period: "today" })).toEqual([
    { game: "gs", accepted: 1, failed: 0 }, { game: "unknown", accepted: 0, failed: 1 },
  ]);
  now = Date.parse("2026-12-31T16:01:00Z");
  expect(statistics.query({ owner: "42", profileId: 1, period: "month" })).toEqual([]);
  statistics.record({ ...context, game: "sr" }, { type: "failed" }, "fixture-nextmonth-run");
  statistics.close();
  const reopened = createCaptchaStatistics(file, { now: () => now });
  expect(reopened.query({ owner: "42", profileId: 1, period: "month", game: "sr" })).toEqual([{ game: "sr", accepted: 0, failed: 1 }]);
  reopened.close();
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await readFile(file)).includes(Buffer.from("fixture-first-run"))).toBe(false);
}));

test("result observation runs independently of notification delivery and failures never change business completion", async () => {
  const observed: string[] = [], sent: string[] = [];
  const service = createCaptchaService({ providers: { available: () => false, solve: async () => { throw Error("must-not-solve"); } },
    observe(context, event, runId) { expect(context?.game).toBe("gs"); expect(runId).toMatch(/^[a-f0-9-]+$/u); observed.push(event.type); throw Error("fixture-statistics-offline"); },
    notify: () => { throw Error("input notifier retains priority"); } });
  const result = await service.run({ signal: new AbortController().signal, verify: async () => {}, context: { qq: "42", profileId: 1, game: "gs" },
    challenge: async () => { throw Error("must-not-challenge"); }, accept: async () => { throw Error("must-not-accept"); },
    notify(event) { sent.push(event.type); } });
  expect(result.ok).toBe(false); expect(observed).toEqual(["automatic", "failed"]); expect(sent).toEqual(observed);
  await service.close();
  const completedEvents: string[] = [];
  const completed = createCaptchaService({ providers: { available: () => true, solve: async () => { throw Error("must-not-solve"); } },
    observe(_context, event) { completedEvents.push(event.type); } });
  expect(await completed.run({ signal: new AbortController().signal, verify: async () => {},
    challenge: async () => ({ completed: "fixture-existing-success" }), accept: async () => { throw Error("must-not-accept"); } }))
    .toEqual({ ok: true, value: "fixture-existing-success" });
  expect(completedEvents).toEqual(["automatic", "accepted"]);
  await completed.close();
});

test("query command requires private own identity and never accepts an owner selector", async () => {
  const queries: object[] = [], command = captchaStatisticsCommands({ query(input) { queries.push(input); return [{ game: "gs", accepted: 2, failed: 1 }]; } });
  const context = { user_id: 42, message_type: "private", privateCredentialSignal: new AbortController().signal, normalizedMessage: "#过码统计 本月 原神 档案2" } as MessageFallbackContext;
  await command.fallback!(context.normalizedMessage, context);
  expect(queries).toEqual([{ owner: "42", profileId: 2, period: "month", game: "gs" }]);
  for (const patch of [{ message_type: "group" }, { privateCredentialSignal: undefined }, { user_id: 0 }, { isDelegated: true }, { message_type: "terminal" }, { normalizedMessage: "#过码统计 本月 原神 档案2 @43" }]) {
    await command.fallback!(context.normalizedMessage, { ...context, ...patch } as MessageFallbackContext);
  }
  expect(queries).toHaveLength(1);
});

test("statistics refuse symlink targets and invalid event identities", () => fixture(async root => {
  const target = join(root, "target"), link = join(root, "link"); await writeFile(target, "fixture"); await symlink(target, link);
  expect(() => createCaptchaStatistics(link)).toThrow(); expect(await readFile(target, "utf8")).toBe("fixture");
  const statistics = createCaptchaStatistics(join(root, "valid.sqlite"));
  for (const context of [{ qq: "0", profileId: 1 }, { qq: "42", profileId: 0 }, { qq: "42", profileId: 1000 }]) expect(statistics.record(context, { type: "failed" }, "fixture-invalid-id")).toBe(false);
  statistics.close();
}));
