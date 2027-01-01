import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addLateCheckinScheduleProfile, generateCheckinSchedulePlan, reconcileCheckinSchedulePlan,
  type CheckinScheduleConfig, type CheckinScheduleProfile,
} from "../lib/checkin-schedule-plan.ts";
import { createCheckinScheduleStore } from "../lib/checkin-schedule-store.ts";
import { createCheckinScheduler } from "../lib/checkin-scheduler.ts";

const today = "2027-01-01";
const now = Date.parse(`${today}T10:00:00+08:00`);
const owner = { qq: "1001", profileId: 1, enabled: true };
const success = { status: "complete", stage: "checkin", ok: true } as const;

for (const mode of ["fixed", "random"] as const) {
  for (const enabled of [false, true]) {
    test(`late registration ${enabled}: ${mode} stays consistent across registration and due scans`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "lotus-issue26-"));
      try {
        const config: CheckinScheduleConfig = { enable: true, mode, fixed_time: "04:30",
          random: { window_start: "04:30", window_end: "04:30" }, late_registration: { enable: enabled } };
        const newcomer: CheckinScheduleProfile = { ...owner, profileId: 2 };
        const initial = generateCheckinSchedulePlan({ date: today, profiles: [owner], now, config });
        const existing = { ...initial.entries[0]!, done: true, ok: true };
        const before = { ...initial, entries: [existing] };
        const registration = addLateCheckinScheduleProfile(before, newcomer, { now, config });
        expect(registration.reason).toBe(enabled ? undefined : "late_registration_disabled");
        expect(registration.plan?.entries.some(entry => entry.profileId === 2)).toBe(enabled);
        const store = createCheckinScheduleStore(directory);
        // Exercise ordinary scans directly from the original plan as well as the registration path.
        await store.update(today, () => ({ plan: before, result: undefined }));
        const ran: number[] = [];
        const scheduler = createCheckinScheduler({ store, config, now: () => now,
          listProfiles: async () => [owner, newcomer],
          async runProfile(entry) { ran.push(entry.profileId); return success; } });
        const expectedRuns = enabled && mode === "fixed" ? [2] : [];
        expect((await scheduler.tick()).completed).toBe(expectedRuns.length);
        expect(ran).toEqual(expectedRuns);
        expect((await store.read(today))?.entries.find(entry => entry.profileId === 1)).toEqual(existing);
        const added = (await store.read(today))?.entries.find(entry => entry.profileId === 2);
        expect(Boolean(added)).toBe(enabled);
        if (enabled) expect(added?.time).toBe(mode === "fixed" ? "04:30" : "23:30");
        expect((await scheduler.tick()).completed).toBe(0);
        expect(ran).toEqual(expectedRuns);

        const tomorrow = generateCheckinSchedulePlan({ profiles: [owner, newcomer], now, config, random: () => 0 });
        expect(tomorrow.date).toBe("2027-01-02");
        expect(tomorrow.entries.map(entry => entry.profileId)).toEqual([1, 2]);
        await store.update(tomorrow.date, () => ({ plan: tomorrow, result: undefined }));
        const nextDay = createCheckinScheduler({ store, config, now: () => Date.parse("2027-01-02T10:00:00+08:00"),
          listProfiles: async () => [owner, newcomer],
          async runProfile(entry) { ran.push(entry.profileId); return success; } });
        expect((await nextDay.tick()).completed).toBe(2);
        expect(ran).toEqual([...expectedRuns, 1, 2]);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }

  test(`disabled late registration preserves existing ${mode} entries and manual journals`, () => {
    const config: CheckinScheduleConfig = { mode, fixed_time: "04:30", late_registration: { enable: false } };
    const initial = generateCheckinSchedulePlan({ date: today, profiles: [owner], now, config, random: () => 0 });
    expect(reconcileCheckinSchedulePlan(initial, { profiles: [owner], now, config }).entries).toEqual(initial.entries);
    const manual = { ...initial.entries[0]!, manualOnly: true as const,
      gameWriteAccount: "a".repeat(64), gameWrites: { "genshin:cn:legacy": "confirmed" as const } };
    const before = { ...initial, entries: [manual] };
    expect(addLateCheckinScheduleProfile(before, owner, { now, config }).reason).toBe("late_registration_disabled");
    expect(reconcileCheckinSchedulePlan(before, { profiles: [owner], now, config }).entries).toEqual([manual]);
  });
}
