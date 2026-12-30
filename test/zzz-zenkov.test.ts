import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ProfileRequestContext } from "@lotus-yunzai/account";
import { HoyoRequestError } from "@lotus-yunzai/hoyo-client";
import { normalizeZzzZenkov, readZzzZenkov } from "../packages/hoyo-client/zzz-zenkov.ts";

const identity = { uid: "12345678", region: "prod_gf_cn" };
const source = {
  qq: "42", profileId: 1, game: "zzz", revision: "fixture-revision",
  account: { cookie: "cookie_token=fixture-cookie" }, device: { id: "fixture-device", fp: "fixture-fp" },
  role: { ...identity, gameBiz: "nap_cn" },
} as ProfileRequestContext;
const icon = "https://act-webstatic.mihoyo.com/fixture/loot.png";

test("zenkov preserves compact server amount strings across summary and run fields", () => {
  expect(normalizeZzzZenkov({ collect_total_value: "268.4M",
    map_list: [{ max_price: "7.12M" }],
    collection_data: { goods_data: { list: [{ price: "236K" }] } },
  }, identity, "summary")).toMatchObject({ carryValue: "268.4M", maps: [{ price: "7.12M" }],
    goods: { items: [{ price: "236K" }] } });
  expect(normalizeZzzZenkov({ record_list: [
    { material_total_value: "8.9M", item_list: [{ price: "236K" }] },
    { material_total_value: "001024", item_list: [{ price: "0" }] },
  ] }, identity, "detail")).toMatchObject({ records: [
    { value: "8.9M", loot: [{ price: "236K" }] }, { value: "1024", loot: [{ price: "0" }] },
  ] });
  for (const value of ["1e6", "-7.12M", "7.12 M", "7.12m", "7.12B", "7.123M", "7.12M\n", "Infinity", {}, []]) {
    expect(() => normalizeZzzZenkov({ collect_total_value: value }, identity, "summary")).toThrow(HoyoRequestError);
    expect(() => normalizeZzzZenkov({ record_list: [{ item_list: [{ price: value }] }] }, identity, "detail")).toThrow(HoyoRequestError);
  }
});

test("迷宫概况保留赛季、排行单位、货币精度、地图锁态及收藏原顺序", () => {
  const data = { season_unlock: false, season_data: { cur_season_id: "3", season_level: 0, refresh_time: 0,
    season_quest: { cur_quest: 0, max_quest: 4 } },
    refresh_time: 3600, collect_total_value: "999999123456789012", big_red_num: 0, max_rank: 130, is_show_percent: true,
    map_list: [{ map_name: "合成地图", hell_unlock: true, leave_percent: 0, max_price: "0", max_rank: 400, is_show_percent: false },
      { map_name: "合成未解锁", hell_unlock: false }],
    collection_data: { medal_data: { cur: 0, total: 2, list: [{ name: "甲", unlock: false, medal_icon: icon }] },
      goods_data: { cur: 1, total: 9, list: [{ name: "乙", number: 1, goods_icon: icon }] } } };
  expect(normalizeZzzZenkov(data, identity, "summary")).toMatchObject({ status: "available", seasonUnlocked: false,
    season: { id: 3, level: 0, remaining: 0, quest: { current: 0, total: 4 } }, weeklyRemaining: 3600,
    zGrade: 0, carryValue: "999999123456789012", rank: { value: 130, percent: true },
    maps: [{ unlocked: true, evacuation: 0, price: "0", rank: { value: 400, percent: false } },
      { unlocked: false, evacuation: undefined, price: undefined, rank: undefined }],
    medals: { current: 0, total: 2, items: [{ name: "甲", unlocked: false, icon }] },
    goods: { current: 1, total: 9, items: [{ name: "乙", count: 1, icon }] },
  });
});

test("迷宫详细战绩保留实际零、失败、未知、时间与物品数据", () => {
  const record = { map_name: "地图乙", start_time: { year: 2026, month: 11, day: 20, hour: 4 },
    challenge_time: { hour: 0, minute: 0, second: 0 }, difficult: "Hell", is_success: false, material_total_value: 0,
    avatar_list: [{ id: 1011, rank: 3, role_square_url: icon }],
    item_list: [{ name: "合成收获", rarity: 5, icon_url: icon, price: "01234" }] };
  expect(normalizeZzzZenkov({ map_list: [], record_list: [record, {}] }, identity, "detail")).toMatchObject({
    maps: [], kind: "detail", records: [{ map: "地图乙", started: "2026-11-20 04:00:00", seconds: 0, difficulty: "高危",
      success: false, value: "0", avatars: [{ itemId: "1011", rank: 3, icon }], loot: [{ rarity: 5, icon, price: "1234" }] },
      { started: undefined, success: undefined, value: undefined, difficulty: undefined, seconds: undefined }],
  });
  expect(normalizeZzzZenkov({ map_list: [], record_list: [] }, identity, "detail").status).toBe("empty");
  const large = { record_list: Array.from({ length: 41 }, (_, index) => ({
    map_name: `地图 ${index + 1}`, item_list: Array.from({ length: 19 }, () => ({})),
  })) };
  const first = normalizeZzzZenkov(large, identity, "detail");
  expect(first).toMatchObject({ totalRecords: 41, firstPage: 1, pageCount: 7,
    records: Array.from({ length: 18 }, (_, index) => ({ map: `地图 ${index + 1}`, hiddenLoot: 1 })) });
  expect(normalizeZzzZenkov(large, identity, "detail", 4)).toMatchObject({ firstPage: 4,
    records: Array.from({ length: 6 }, (_, index) => ({ map: `地图 ${index + 19}` })) });
  expect(normalizeZzzZenkov(large, identity, "detail", 7)).toMatchObject({ firstPage: 7,
    records: Array.from({ length: 5 }, (_, index) => ({ map: `地图 ${index + 37}` })) });
  expect(normalizeZzzZenkov(large, identity, "detail", 8)).toMatchObject({ firstPage: 8, pageCount: 7, records: [] });
  for (const bad of [{ role_id: 12345679 }, { region: "prod_qd_cn" }, { map_list: [{}], max_rank: 10001, is_show_percent: true },
    { record_list: [{ start_time: { year: 2026, month: 2, day: 31 } }] }]) {
    expect(() => normalizeZzzZenkov(bad, identity, "detail")).toThrow(HoyoRequestError);
  }
});

test("两条原迷宫 GET 各签 lang、uid、region，使用同档设备且不加期次参数", async () => {
  const paths: string[] = [];
  let guarded = 0;
  for (const kind of ["summary", "detail"] as const) {
    const result = await readZzzZenkov(source, async (url, init) => {
      paths.push(url.pathname);
      expect(url.hostname).toBe("api-takumi-record.mihoyo.com");
      expect(url.search).toBe("?lang=zh-cn&uid=12345678&region=prod_gf_cn");
      expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
      expect(init.body).toBeUndefined();
      const headers = new Headers(init.headers);
      expect(headers.get("Cookie")).toBe("cookie_token=fixture-cookie");
      expect(headers.get("x-rpc-device_id")).toBe("fixture-device");
      expect(headers.get("x-rpc-device_fp")).toBe("fixture-fp");
      const [t, r, hash] = headers.get("DS")!.split(",");
      expect(hash).toBe(createHash("md5").update(`salt=xV8v4Qu54lUKrEYFZkJhB8cuOh9Asafs&t=${t}&r=${r}&b=&q=${url.search.slice(1)}`).digest("hex"));
      return Response.json({ retcode: 0, data: null });
    }, { kind }, async () => { guarded++; });
    expect(result.status).toBe("empty");
  }
  expect(paths).toEqual(["/event/game_record_zzz/api/zzz/zenkov_abstract_info", "/event/game_record_zzz/api/zzz/zenkov_detail"]);
  expect(guarded).toBe(4);
});

test("zenkov detail filters reach the server without changing unfiltered or summary requests", async () => {
  for (const filters of [{}, { mapId: 102 }, { difficulty: 1 as const }, { mapId: 103, difficulty: 2 as const }]) {
    const snapshot = await readZzzZenkov(source, async (url, init) => {
      expect(url.pathname).toBe("/event/game_record_zzz/api/zzz/zenkov_detail");
      expect(Object.fromEntries(url.searchParams)).toEqual({ lang: "zh-cn", uid: identity.uid, region: identity.region,
        ...("mapId" in filters ? { "map_ids[]": String(filters.mapId) } : {}),
        ...("difficulty" in filters ? { difficulty: String(filters.difficulty) } : {}) });
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      return Response.json({ retcode: 0, data: { record_list: [{ material_total_value: "8.9M" }] } });
    }, { kind: "detail", ...filters });
    expect(snapshot).toMatchObject({ kind: "detail", records: [{ value: "8.9M" }] });
  }
  let requests = 0;
  for (const options of [{ kind: "detail", mapId: 0 }, { kind: "detail", mapId: -1 },
    { kind: "detail", mapId: 1.5 }, { kind: "detail", mapId: Number.MAX_SAFE_INTEGER + 1 },
    { kind: "detail", difficulty: 3 }, { kind: "summary", mapId: 102 }, { kind: "summary", difficulty: 1 }]) {
    await expect(readZzzZenkov(source, async () => { requests++; throw new Error("invalid filters reached transport"); },
      options as Parameters<typeof readZzzZenkov>[2])).rejects.toBeInstanceOf(HoyoRequestError);
  }
  expect(requests).toBe(0);
});


test("未解锁迷宫的空累计统计保持缺失，合法零与非空坏值仍严格区分", () => {
  const locked = {
    collect_total_value: "", big_red_num: "", millions_evacuations: "", refresh_time: 7200,
    abyss_duty: null, abyss_unlock: false, season_unlock: false, season_data: null,
    map_list: [], max_rank: 0, is_show_percent: false, collection_data: null,
  };
  expect(normalizeZzzZenkov(locked, identity, "summary")).toMatchObject({
    kind: "summary", seasonUnlocked: false, weeklyRemaining: 7200,
    carryValue: undefined, zGrade: undefined, millionEvacuations: undefined,
    season: undefined, duty: undefined, maps: [], rank: undefined, medals: undefined, goods: undefined,
  });
  // 解锁状态不代表累计统计必定已提供，旧期/部分响应同样不应虚构零值。
  expect(normalizeZzzZenkov({ ...locked, season_unlock: true }, identity, "summary"))
    .toMatchObject({ seasonUnlocked: true, zGrade: undefined, millionEvacuations: undefined });
  expect(normalizeZzzZenkov({ ...locked, big_red_num: "0", millions_evacuations: 0 }, identity, "summary"))
    .toMatchObject({ zGrade: 0, millionEvacuations: 0 });
  for (const field of ["big_red_num", "millions_evacuations"] as const) {
    for (const value of [" ", "abc", "1.5", "-1", -1, 1.5, 1_000_000_000, {}, []]) {
      expect(() => normalizeZzzZenkov({ ...locked, [field]: value }, identity, "summary")).toThrow(HoyoRequestError);
    }
  }
  for (const bad of [{ uid: "87654321" }, { region: "prod_qd_cn" }, { game_biz: "hk4e_cn" },
    { map_list: {} }, { collection_data: [] }, { refresh_time: "" }, { max_rank: "" }]) {
    expect(() => normalizeZzzZenkov({ ...locked, ...bad }, identity, "summary")).toThrow(HoyoRequestError);
  }
});
