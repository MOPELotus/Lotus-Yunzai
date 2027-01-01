import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "@lotus-yunzai/account";
import { createProfileHoyoClient } from "@lotus-yunzai/hoyo-client";
import { gameCheckinCommands } from "../lib/game-checkin-commands.ts";
import { checkinBatchRetryCommands } from "../lib/checkin-batch-retry-commands.ts";
import { createCheckinScheduleRuntime } from "../lib/checkin-schedule-runtime.ts";
import { createCheckinScheduleStore } from "../lib/checkin-schedule-store.ts";
import { checkinScheduleClock, generateCheckinSchedulePlan } from "../lib/checkin-schedule-plan.ts";

const qq = "42", profileId = 1;
const context = { normalizedMessage: "#全部补签", user_id: 42, message_type: "private" as const,
  isMaster: true, isBotMaster: () => true, reply: async () => true };
async function fixture(run: (f: {
  module: ReturnType<typeof gameCheckinCommands>; store: ReturnType<typeof createCheckinScheduleStore>;
  profiles: ReturnType<typeof createProfileStore>; root: string; date: string;
  batch: () => Promise<unknown>; due: () => Promise<unknown>;
  roles: (available: boolean) => void; writes: () => number; notices: () => number; advance: () => void;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "lotus-checkin-completion-"));
  const lifecycle = new AbortController();
  const store = createCheckinScheduleStore(join(root, "plans")), profiles = createProfileStore(root);
  const date = checkinScheduleClock().date;
  let at = Date.parse(date + "T12:00:00+08:00");
  let available = true, signed = false, writes = 0, notices = 0;
  await writeFile(join(root, "42.yaml"), Bun.YAML.stringify({
    enabled: true, user: { qq }, profile: { id: profileId },
    account: { stuid: "81526", ltuid: "81526", mid: "fixture", stoken: "v2_fixture",
      cookie: "ltuid_v2=81526; ltmid_v2=fixture; ltoken_v2=v2_fixture; cookie_token_v2=v2_fixture" },
    device: { id: "fixture-device", fp: "fixture-fp", bound: true },
    games: { cn: { enable: true, genshin: { checkin: true }, honkai_sr: { checkin: false }, zzz: { checkin: false } } },
    mihoyobbs: { enable: false },
  }));
  const module = gameCheckinCommands(root, lifecycle.signal, {
    profiles, scheduleStore: store,
    makeClient: (profiles, transport) => ({ ...createProfileHoyoClient(profiles, transport), refreshCredentials: async account => account }),
    renderReceipt: async () => { throw Error("text fixture"); },
    transport: async (url, init) => {
      const ok = (data: object) => Response.json({ retcode: 0, data });
      if (url.pathname.endsWith("getUserGameRolesByCookie")) return ok({ list: available ? [
        { game_biz: "hk4e_cn", game_uid: "100000042", region: "cn_gf01" },
      ] : [] });
      if (url.pathname.endsWith("/info")) return ok({ is_sign: signed, first_bind: false });
      if (url.pathname.endsWith("/sign") && init.method === "POST") { writes++; signed = true; return ok({}); }
      throw Error("Unexpected fixture request");
    },
  });
  const runtime = createCheckinScheduleRuntime({ store, signal: lifecycle.signal,
    config: { mode: "fixed", fixed_time: "00:00" }, now: () => at,
    listProfiles: profiles.listCheckinProfiles, runProfile: (entry, input) => module.runScheduled(entry.qq, entry.profileId, input),
  });
  const batch = checkinBatchRetryCommands({ profiles, signal: lifecycle.signal,
    completedToday: (qq, id) => module.completedToday(qq, id),
    run: (qq, id, input) => module.runRegistered(qq, id, input), deliver: async () => { notices++; },
  });
  try { await run({ root, profiles, module, store, date, roles: value => { available = value; },
    writes: () => writes, notices: () => notices, advance: () => { at += 600_000; },
    batch: async () => batch.fallback!("", context), due: async () => runtime.runDue() }); }
  finally { lifecycle.abort(); await runtime.stop(); await rm(root, { recursive: true, force: true }); }
}

test("empty scheduled roles do not count as today's success and recovered roles can be retried", () => fixture(async f => {
  f.roles(false);
  await f.due();
  expect((await f.store.read(f.date))?.entries[0]).toMatchObject({ done: false, ok: false, communityRetry: { games: ["genshin"] } });
  expect(f.writes()).toBe(0);
  f.roles(true);
  expect(String(await f.batch())).toContain("本次成功 1");
  expect(f.writes()).toBe(1);
}));

test("recovered empty-role targets are checked again on the existing delayed retry", () => fixture(async f => {
  f.roles(false);
  await f.due();
  expect(await f.module.completedToday(qq, profileId)).toBe(false);
  f.roles(true);
  f.advance();
  await f.due();
  expect(f.writes()).toBe(1);
  expect((await f.store.read(f.date))?.entries[0]).toMatchObject({ done: true, ok: true });
  expect(await f.module.completedToday(qq, profileId)).toBe(true);
}));

test("successful manual batch persists completion without changing the scheduled time or done flag", () => fixture(async f => {
  const original = generateCheckinSchedulePlan({ date: f.date, profiles: [{ qq, profileId, enabled: true }],
    config: { mode: "fixed", fixed_time: "23:00" } });
  await f.store.update(f.date, () => ({ plan: original, result: undefined }));
  expect(String(await f.batch())).toContain("本次成功 1");
  expect((await f.store.read(f.date))?.entries[0]).toMatchObject({ time: "23:00", done: false });
  expect(String(await f.batch())).toContain("已成功跳过 1");
  expect(f.writes()).toBe(1);
  expect(f.notices()).toBe(1);
  const restarted = gameCheckinCommands(f.root, new AbortController().signal, {
    profiles: f.profiles, scheduleStore: createCheckinScheduleStore(join(f.root, "plans")),
  });
  expect(await restarted.completedToday(qq, profileId)).toBe(true);
  const document = Bun.YAML.parse(await Bun.file(join(f.root, "42.yaml")).text()) as Record<string, unknown>;
  await writeFile(join(f.root, "42.yaml"), Bun.YAML.stringify({ ...document, name: "changed fixture" }));
  expect(await restarted.completedToday(qq, profileId)).toBe(false);
  expect(String(await f.batch())).toContain("本次成功 1");
  expect(f.writes()).toBe(1);
}));

test("a single-game manual check-in cannot confirm a full-profile completion", () => fixture(async f => {
  await f.module.runNamed(qq, { profileId, target: { kind: "game", game: "genshin" } }, {
    signal: new AbortController().signal, verifySession: async () => {},
  });
  expect(f.writes()).toBe(1);
  expect(await f.module.completedToday(qq, profileId)).toBe(false);
}));

test("a completion marker never hides a later unknown game submission", () => fixture(async f => {
  await f.batch();
  expect(await f.module.completedToday(qq, profileId)).toBe(true);
  await f.store.update(f.date, plan => ({ result: undefined, plan: plan && { ...plan, entries: plan.entries.map(entry => ({
    ...entry, gameWrites: Object.fromEntries(Object.keys(entry.gameWrites ?? {}).map(key => [key, "unconfirmed" as const])),
  })) } }));
  expect(await f.module.completedToday(qq, profileId)).toBe(false);
}));

test("a later full manual scan with missing roles clears its prior completion marker", () => fixture(async f => {
  await f.due();
  expect((await f.store.read(f.date))?.entries[0]).toMatchObject({ done: true, ok: true });
  expect(await f.module.completedToday(qq, profileId)).toBe(true);
  f.roles(false);
  await f.module.runRegistered(qq, profileId, { signal: new AbortController().signal });
  expect(await f.module.completedToday(qq, profileId)).toBe(false);
  f.roles(true);
  expect(String(await f.batch())).toContain("本次成功 1");
  expect(f.writes()).toBe(1);
}));

test("a legacy successful scheduled entry still skips without a new marker", () => fixture(async f => {
  const original = generateCheckinSchedulePlan({ date: f.date, profiles: [{ qq, profileId, enabled: true }] });
  await f.store.update(f.date, () => ({ result: undefined,
    plan: { ...original, entries: original.entries.map(entry => ({ ...entry, done: true, ok: true })) },
  }));
  expect(String(await f.batch())).toContain("已成功跳过 1");
  expect(f.writes()).toBe(0);
  expect(f.notices()).toBe(0);
}));

test("personal batch read errors never produce the definitive empty-login hint", async () => {
  const replies: unknown[] = [];
  const module = gameCheckinCommands("unused-fixture-path", new AbortController().signal, {
    profiles: { listIds: async () => [1, 2], summary: async (_qq: string, id: number) => {
      if (id === 1) throw Error("fixture-private-error");
      return { loggedIn: false };
    } } as unknown as ReturnType<typeof createProfileStore>,
  });
  const result = await module.fallback!("", { ...context, normalizedMessage: "#全部签到", reply: async message => { replies.push(message); return true; } });
  expect(result).toBeUndefined();
  expect(replies).toHaveLength(1);
  expect(String(replies[0])).toContain("1");
  expect(JSON.stringify(replies)).not.toContain("fixture-private-error");
});

test("a failed personal profile read still allows the next logged-in profile to run", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-checkin-read-error-"));
  const replies: unknown[] = [], prepared: number[] = [];
  try {
    const module = gameCheckinCommands(root, new AbortController().signal, {
      profiles: { listIds: async () => [1, 2, 3], summary: async (_qq: string, id: number) => {
        if (id === 1) throw Error("fixture-private-error");
        return { loggedIn: id === 2 };
      } } as unknown as ReturnType<typeof createProfileStore>,
      scheduleStore: createCheckinScheduleStore(join(root, "plans")),
      prepareDevice: async (_qq, id) => { prepared.push(id); throw Error("fixture-precheck-failure"); },
    });
    expect(await module.fallback!("", { ...context, normalizedMessage: "#全部签到", reply: async message => {
      replies.push(message); return true;
    } })).toBeUndefined();
    expect(prepared).toEqual([2]);
    expect(replies).toHaveLength(2);
    expect(String(replies[0])).toContain("1");
    expect(JSON.stringify(replies)).not.toContain("fixture-private-error");
  } finally { await rm(root, { force: true, recursive: true }); }
});
