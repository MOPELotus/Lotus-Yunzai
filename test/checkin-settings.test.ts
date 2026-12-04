import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProfileStore } from "../packages/account/index.ts";

const qq = "100001";
const fixture = {
  version: 1, enabled: false,
  user: { qq }, profile: { id: 2, name: "另一个档案", notify: { fallback_groups: ["123"] } },
  account: { cookie: "cookie_token=fixture", stoken_cookie: "stoken=fixture", ltoken: "fixture" },
  schedule: { mode: "fixed", fixed_time: "08:00" },
  games: { cn: { genshin: { checkin: false, black_list: ["100000001"] } } },
  extra: { retained: true },
};
const registrationTasks = {
  enabled: true,
  games: {
    cn: { enable: true, genshin: { checkin: true, black_list: ["100000001"] }, honkai2: { checkin: true },
      honkai3rd: { checkin: true }, tears_of_themis: { checkin: true }, honkai_sr: { checkin: true },
      zzz: { checkin: true }, hna: { checkin: true }, planet: { checkin: true } },
    os: { enable: true, genshin: { checkin: true }, honkai_sr: { checkin: true }, zzz: { checkin: true },
      honkai3rd: { checkin: true }, tears_of_themis: { checkin: true } },
  },
  mihoyobbs: { enable: true, tasks: { checkin: true }, checkin_list: ["1", "2", "3", "4", "5", "6", "8", "9", "10"] },
  auto_redeem: { enable: true, games: ["gs", "sr", "zzz"], planet: true, local_enrollment: true },
};

async function withProfile(
  run: (store: ReturnType<typeof createProfileStore>, path: string, root: string) => Promise<void>,
  document: unknown = fixture,
) {
  const root = await mkdtemp(join(tmpdir(), "lotus-checkin-settings-"));
  const path = join(root, `${qq}-2.yaml`);
  try {
    await writeFile(path, Bun.YAML.stringify(document));
    await run(createProfileStore(root), path, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("只设置指定档案顶层开关，保留配置，重复操作沿用原 revision", async () => {
  await withProfile(async (store, path, root) => {
    const otherPath = join(root, `${qq}.yaml`);
    const other = Bun.YAML.stringify({ ...fixture, profile: { id: 1 }, enabled: true });
    await writeFile(otherPath, other);
    const state = await store.checkinSettings(qq, 2);
    expect(state).toMatchObject({ enabled: false, loggedIn: true });

    const enabled = await store.setCheckinEnabled(qq, 2, state.revision, true);
    expect(enabled).toEqual({ enabled: true, changed: true, revision: expect.any(String) });
    expect(enabled.revision).not.toBe(state.revision);
    const saved = await readFile(path, "utf8");
    expect(Bun.YAML.parse(saved)).toEqual({ ...fixture, ...registrationTasks, profile: { ...fixture.profile, defaults_migrated: { planet_community: true } } });
    expect(await store.setCheckinEnabled(qq, 2, enabled.revision, true))
      .toEqual({ enabled: true, changed: false, revision: enabled.revision });
    expect(await readFile(path, "utf8")).toBe(saved);
    await expect(store.setCheckinEnabled(qq, 2, state.revision, true)).rejects.toMatchObject({ code: "changed" });

    expect(await store.setCheckinEnabled(qq, 2, enabled.revision, false))
      .toMatchObject({ enabled: false, changed: true });
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({ ...fixture, ...registrationTasks, enabled: false, profile: { ...fixture.profile, defaults_migrated: { planet_community: true } } });
    expect(await readFile(otherPath, "utf8")).toBe(other);
  });
});

test("拒绝开启未登录档案和创建缺失档案，已注册档案退出登录后仍可取消", async () => {
  await withProfile(async (store, path, root) => {
    const state = await store.checkinSettings(qq, 2);
    expect(state).toMatchObject({ enabled: true, loggedIn: false });
    const original = await readFile(path, "utf8");
    await expect(store.setCheckinEnabled(qq, 2, state.revision, true)).rejects.toMatchObject({ code: "login-required" });
    expect(await readFile(path, "utf8")).toBe(original);

    await expect(store.setCheckinEnabled(qq, 3, state.revision, true)).rejects.toMatchObject({ code: "missing" });
    await expect(createProfileStore(join(root, "missing")).setCheckinEnabled(qq, 2, state.revision, false))
      .rejects.toMatchObject({ code: "missing" });
    expect(await readdir(root)).toEqual([`${qq}-2.yaml`]);

    expect(await store.setCheckinEnabled(qq, 2, state.revision, false))
      .toMatchObject({ enabled: false, changed: true });
  }, { ...fixture, enabled: true, account: { cookie: "cookie_token=fixture" } });
});

test("自动签到开关与 Cookie/角色写入共享 revision 锁，冲突后重读保存可保全两种更新", async () => {
  await withProfile(async (store, path, root) => {
    const secondStore = createProfileStore(root);
    const { revision } = await store.checkinSettings(qq, 2);
    const refreshed = { cookie: "cookie_token=updated", ltoken: "updated" };
    const result = await Promise.allSettled([
      store.setCheckinEnabled(qq, 2, revision, true),
      secondStore.saveRefreshedCredentials(qq, 2, revision, refreshed),
    ]);
    expect(result.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const afterRace = await store.checkinSettings(qq, 2);
    if (result[0].status === "rejected") {
      expect(result[0].reason).toMatchObject({ code: "changed" });
      await store.setCheckinEnabled(qq, 2, afterRace.revision, true);
    }
    if (result[1].status === "rejected") {
      expect(result[1].reason).toMatchObject({ code: "changed" });
      await secondStore.saveRefreshedCredentials(qq, 2, afterRace.revision, refreshed);
    }

    const { revision: roleRevision } = await store.checkinSettings(qq, 2);
    await secondStore.saveRoles(qq, 2, roleRevision, {
      gs: [{ uid: "100000001", region: "cn_gf01", gameBiz: "hk4e_cn", chosen: true, nickname: "合成角色" }],
      sr: [], zzz: [],
    });
    await expect(store.setCheckinEnabled(qq, 2, roleRevision, false)).rejects.toMatchObject({ code: "changed" });
    const latest = await store.checkinSettings(qq, 2);
    expect(latest.enabled).toBe(true);
    await store.setCheckinEnabled(qq, 2, latest.revision, false);
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toMatchObject({
      enabled: false,
      account: { ...refreshed, game_roles: { gs: [{ uid: "100000001" }] }, current_uid: { gs: "100000001" } },
    });
  });
});

test("签到计划只读取同路径身份的实际档案及其非敏感设置", async () => {
  await withProfile(async (store, path, root) => {
    await writeFile(join(root, `${qq}.yaml`), Bun.YAML.stringify({
      ...fixture, enabled: true, profile: { id: 1, name: "fixture-private" },
      schedule: { mode: "fixed", fixed_time: "4:30", allow_random: false },
    }));
    await writeFile(join(root, "100008.yaml"), Bun.YAML.stringify(fixture));
    await writeFile(join(root, `${qq}-1.yaml`), Bun.YAML.stringify(fixture));
    await symlink(path, join(root, "100009-2.yaml"));
    expect(await store.listCheckinProfiles()).toEqual([
      { qq, profileId: 1, enabled: true, loggedIn: true, name: "",
        schedule: { mode: "fixed", fixedTime: "04:30", allowRandom: false } },
      { qq, profileId: 2, enabled: false, loggedIn: true, name: "另一个档案",
        schedule: { mode: "fixed", fixedTime: "08:00", allowRandom: true } },
    ]);
    expect(await store.listIds(qq)).toEqual([1, 2]);
    expect(await store.listCheckinProfiles(new Set([qq]))).toEqual(await store.listCheckinProfiles());
    expect(await store.listCheckinProfiles(new Set([qq]), 2)).toEqual([(await store.listCheckinProfiles())[1]!]);
    expect(await store.listCheckinProfiles(new Set(["100008"]))).toEqual([]);
    expect(await createProfileStore(join(root, "missing")).listCheckinProfiles()).toEqual([]);
  });
});

test("群注册原子开启确切档案并追加群，保留通知偏好与既有配置", async () => {
  const original = {
    ...fixture,
    profile: { ...fixture.profile, notify: { fallback_groups: [123, "456"], prefer: "private", enable: false, extra: true } },
  };
  await withProfile(async (store, path) => {
    const first = await store.checkinSettings(qq, 2);
    const saved = await store.registerGroupCheckin(qq, 2, first.revision, 789, "群\n名");
    expect(saved.status).toBe("updated");
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({
      ...original, ...registrationTasks, user: { ...original.user, nickname: "群名" },
      profile: { ...original.profile, defaults_migrated: { planet_community: true }, notify: { ...original.profile.notify, fallback_groups: [123, "456", "789"] } },
    });
    expect(await store.registerGroupCheckin(qq, 2, saved.revision, 123, "新名字"))
      .toEqual({ status: "existing", revision: saved.revision });
    await expect(store.registerGroupCheckin(qq, 2, first.revision, 888)).rejects.toMatchObject({ code: "changed" });
    await expect(store.registerGroupCheckin(qq, 3, saved.revision, 888)).rejects.toMatchObject({ code: "missing" });
    await expect(store.registerGroupCheckin(qq, 2, saved.revision, 0)).rejects.toMatchObject({ code: "invalid" });
  }, original);
});

test("社区签到开关保留分区选择和任务，兼容旧平铺配置及旧默认分区", async () => {
  const mihoyobbs = { enable: false, read: false, like: true, extra: "保留", checkin_list: [2, "8", 2, 7, 99] };
  await withProfile(async (store, path) => {
    const before = await store.checkinSettings(qq, 2);
    expect(before.communityForums).toEqual([]);
    const enabled = await store.setProfileCheckinSettings(qq, 2, before.revision, { type: "community", enabled: true });
    expect((await store.checkinSettings(qq, 2)).communityForums).toEqual(["2", "8"]);
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({
      ...fixture, mihoyobbs: { ...mihoyobbs, enable: true, tasks: { read: false, like: true, checkin: true } },
    });
    await store.setProfileCheckinSettings(qq, 2, enabled.revision, { type: "community", enabled: false });
    expect((await store.checkinSettings(qq, 2)).communityForums).toEqual([]);

    for (const checkin_list of [undefined, []]) {
      await writeFile(path, Bun.YAML.stringify({ ...fixture,
        mihoyobbs: { enable: true, checkin: true, ...(checkin_list === undefined ? {} : { checkin_list }) },
      }));
      expect((await store.checkinSettings(qq, 2)).communityForums)
        .toEqual(checkin_list ?? ["1", "2", "3", "4", "5", "6", "8", "9", "10"]);
    }
  }, { ...fixture, mihoyobbs });
});

test("个人资料卡与实际签到沿用相同的国服开关与旧档案默认值", async () => {
  await withProfile(async (store, path) => {
    expect((await store.describe(qq, 2)).gameCheckin).toMatchObject({
      genshin: false, honkai_sr: true, zzz: true, honkai2: false,
    });
    await writeFile(path, Bun.YAML.stringify({ ...fixture, games: { cn: { enable: false, genshin: { checkin: true } } } }));
    const flags = (await store.describe(qq, 2)).gameCheckin;
    expect(Object.values(flags).every(value => value === false)).toBe(true);
    const settings = (await store.checkinSettings(qq, 2)).games;
    expect(flags).toEqual(Object.fromEntries(Object.entries(settings).map(([key, game]) => [key, game.enabled])));
  });
});

test("国际服总开关和语言只更新本档原海外段", async () => {
  const os = { enable: false, lang: "zh-cn", cookie: "旧档案值", zzz: { checkin: true, black_list: ["123456789"] }, extra: "保留" };
  await withProfile(async (store, path) => {
    const before = await store.checkinSettings(qq, 2);
    const language = await store.setProfileCheckinSettings(qq, 2, before.revision,
      { type: "international-language", language: "ZH_TW" });
    expect((await store.describe(qq, 2)).international).toMatchObject({ enabled: false, language: "ZH_TW", hasCookie: true });
    const enabled = await store.setProfileCheckinSettings(qq, 2, language.revision, { type: "international", enabled: true });
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({
      ...fixture, games: { ...fixture.games, os: { ...os, lang: "ZH_TW", enable: true } },
    });
    await expect(store.setProfileCheckinSettings(qq, 2, enabled.revision, { type: "international-language", language: "en\nUS" }))
      .rejects.toMatchObject({ code: "invalid" });
  }, { ...fixture, games: { ...fixture.games, os } });
});

test("国际服执行按游戏获取已验证的同档普通或活动登录凭据", async () => {
  const os = {
    enable: true, cookie: "旧未核对的海外凭据", lang: "EN_US",
    genshin: { checkin: true, black_list: ["800000123", 900000456] },
    honkai_sr: { checkin: true, black_list: ["700000123"] },
    tears_of_themis: { checkin: true, black_list: ["101000123"] },
  };
  await withProfile(async (store) => {
    const { revision } = await store.checkinSettings(qq, 2);
    expect(await store.internationalCheckin(qq, 2, "genshin")).toEqual({ status: "unverified", revision });
    const cookie = "account_id=800; cookie_token=verified-fixture";
    const bound = await store.saveInternationalCookie(qq, 2, revision, { cookie, accountId: "800", realm: "SG" });
    expect(await store.internationalCheckin(qq, 2, "genshin")).toEqual({
      status: "verified", revision: bound.revision, cookie, accountId: "800", realm: "SG",
      language: "EN_US", blacklist: ["800000123", "900000456"],
    });
    expect(await store.internationalCheckin(qq, 2, "honkai_sr")).toEqual({ status: "unverified", revision: bound.revision });
    expect(await store.internationalCheckin(qq, 2, "tears_of_themis")).toEqual({ status: "unverified", revision: bound.revision });
    const activityCookie = "ltuid=800; ltoken=verified-activity";
    const both = await store.saveInternationalCookie(qq, 2, bound.revision, { cookie, accountId: "800", realm: "SG", activityCookie });
    expect(await store.internationalCheckin(qq, 2, "honkai_sr")).toEqual({
      status: "verified", revision: both.revision, cookie: activityCookie, accountId: "800", realm: "SG",
      language: "EN_US", blacklist: ["700000123"],
    });
    expect(await store.internationalCheckin(qq, 2, "genshin")).toMatchObject({ status: "verified", cookie });
    expect(await store.internationalCheckin(qq, 2, "tears_of_themis")).toEqual({
      status: "verified", revision: both.revision, cookie: activityCookie, accountId: "800", realm: "SG",
      language: "EN_US", blacklist: ["101000123"],
    });
    const off = await store.setProfileCheckinSettings(qq, 2, both.revision, { type: "international", enabled: false });
    expect(await store.internationalCheckin(qq, 2, "genshin")).toEqual({ status: "disabled", revision: off.revision });
    expect(await store.internationalCheckin(qq, 2, "tears_of_themis")).toEqual({ status: "disabled", revision: off.revision });
    expect((await store.accountContext(qq, 2)).account.cookie).toBe(fixture.account.cookie);
  }, { ...fixture, games: { ...fixture.games, os } });
});

test("未定签到默认关闭，开启只影响当前档案的未定配置", async () => {
  await withProfile(async (store, path) => {
    const initial = await store.checkinSettings(qq, 2);
    expect(initial.games.tears_of_themis?.enabled).toBe(false);
    await store.setProfileCheckinSettings(qq, 2, initial.revision, { type: "game", game: "nxx", enabled: true });
    expect((await store.describe(qq, 2)).gameCheckin.tears_of_themis).toBe(true);
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({
      ...fixture, games: { cn: { ...fixture.games.cn, tears_of_themis: { checkin: true } } },
    });
  });
});

test("崩坏3签到沿用关闭缺省与独立的旧区服角色黑名单", async () => {
  await withProfile(async (store, path) => {
    const initial = await store.checkinSettings(qq, 2);
    expect(initial.games.honkai3rd?.enabled).toBe(false);
    await store.setProfileCheckinSettings(qq, 2, initial.revision, { type: "game", game: "bh3", enabled: true });
    expect((await store.describe(qq, 2)).gameCheckin.honkai3rd).toBe(true);
    expect((await store.checkinSettings(qq, 2)).games.honkai3rd?.blacklist).toEqual(["123456"]);
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual({
      ...fixture, games: { cn: { ...fixture.games.cn, honkai3rd: { checkin: true, black_list: ["123456"] } } },
    });
  }, { ...fixture, games: { cn: { ...fixture.games.cn, honkai3rd: { black_list: ["123456"] } } } });
});

import { checkinRegistrationCommands } from "../lib/checkin-registration-commands.ts";
import type { MessageFallbackContext } from "../lib/commands.ts";

test("group registration atomically enables and preserves notification settings; duplicates remain idempotent", async () => {
  await withProfile(async (store, path) => {
    const before = await store.checkinSettings(qq, 2);
    const saved = await store.setCheckinEnabled(qq, 2, before.revision, true, undefined, undefined, undefined, 700);
    const expected = { ...fixture, ...registrationTasks, profile: { ...fixture.profile, defaults_migrated: { planet_community: true }, notify: { fallback_groups: ["123", "700"] } } };
    expect(Bun.YAML.parse(await readFile(path, "utf8"))).toEqual(expected);
    const again = await store.setCheckinEnabled(qq, 2, saved.revision, true, undefined, undefined, undefined, 700);
    expect(again).toMatchObject({ changed: false, revision: saved.revision });
    const added = await store.setCheckinEnabled(qq, 2, again.revision, true, undefined, undefined, undefined, 800);
    expect((await store.checkinSettings(qq, 2)).notify.fallbackGroups).toEqual([123, 700, 800]);
    await store.setCheckinEnabled(qq, 2, added.revision, false, undefined, undefined, undefined, 900);
    expect((await store.checkinSettings(qq, 2)).notify.fallbackGroups).toEqual([123, 700, 800]);
  });
});

test("group fallback respects stale revisions and cancellation without partial writes", async () => {
  await withProfile(async (store, path) => {
    const before = await store.checkinSettings(qq, 2), original = await readFile(path, "utf8");
    await expect(store.setCheckinEnabled(qq, 2, before.revision, true, undefined, () => false, undefined, 700)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(original);
    for (const invalid of [0, -1, NaN, 1.5]) await expect(store.setCheckinEnabled(qq, 2, before.revision, true, undefined, undefined, undefined, invalid)).rejects.toThrow();
    const saved = await store.setCheckinEnabled(qq, 2, before.revision, true);
    await expect(store.setCheckinEnabled(qq, 2, before.revision, true, undefined, undefined, undefined, 700)).rejects.toMatchObject({ code: "changed" });
    expect((await store.checkinSettings(qq, 2)).revision).toBe(saved.revision);
    expect((await store.checkinSettings(qq, 2)).notify.fallbackGroups).toEqual([123]);
  });
});
for (const message_type of ["group", "private"] as const) test(`personal ${message_type} registration captures only actual group context`, async () => {
  await withProfile(async (store, _path, directory) => {
    let scheduled = 0;
    const command = checkinRegistrationCommands(directory, new AbortController().signal, {
      canRegister: () => true, async addRegisteredProfile() { scheduled++; }, viewProfile: () => "fixture",
    });
    const context = { message_type, group_id: 700, user_id: Number(qq), self_id: 12, isMaster: false, isBotMaster: () => false,
      normalizedMessage: "#注册自动签到2", reply: () => true } satisfies MessageFallbackContext;
    expect(await command.fallback?.(context.normalizedMessage, context)).toBe("fixture");
    const result = await store.checkinSettings(qq, 2);
    expect(result.enabled).toBe(true);
    expect(result.notify.fallbackGroups).toEqual(message_type === "group" ? [123, 700] : [123]);
    expect(scheduled).toBe(1);
  });
});
