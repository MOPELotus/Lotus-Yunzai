import { expect, test } from "bun:test";
import { createArkPanelStatsReader, readArkPanelStats } from "../packages/skia/ark-panel.ts";
const row = { retcode: 100, data: { name: "Fixture", total: 100, scores: [100, 95, 90, 80, 70, 50, 30, 10, 5, 1] } };
test("Ark pairs retain artifact and damage independently, including legacy damage-only and invalid responses", () => {
  expect(readArkPanelStats([row, row])).toEqual({ artifact: { title: "Fixture", total: 100, scores: row.data.scores }, damage: { title: "Fixture", total: 100, scores: row.data.scores } });
  expect(readArkPanelStats(row)?.artifact).toBeUndefined();
  expect(readArkPanelStats(row)?.damage?.total).toBe(100);
  expect(readArkPanelStats([{ retcode: 102 }, row])?.damage).toBeDefined();
  expect(readArkPanelStats([row, { retcode: 102 }])?.artifact).toBeDefined();
  for (const invalid of [null, {}, [null, null], { ...row, data: { ...row.data, total: 0 } }, { ...row, data: { ...row.data, scores: [NaN] } }]) expect(readArkPanelStats(invalid)).toBeUndefined();
});
test("public panel queries share bounded cached reads, never include identity or upload fields, and refresh failures", async () => {
  let calls = 0, now = 0;
  const reader = createArkPanelStatsReader(async (url, init) => {
    calls++;
    expect(url).toBe("https://ark.ivny.cn/rank/specific");
    expect(JSON.parse(String(init.body))).toEqual({ id: 10000089, percent: 0, version: "2.1.0" });
    expect(new Headers(init.headers).has("Cookie")).toBe(false);
    return Response.json(calls === 1 ? [row, row] : { retcode: 102 });
  }, () => now);
  const [a,b] = await Promise.all([reader("gs", 10000089), reader("gs", 10000089)]);
  expect(a).toEqual(b); expect(calls).toBe(1);
  now = 300001; expect(await reader("gs", 10000089)).toBeUndefined(); expect(calls).toBe(2);
  now += 29999; await reader("gs", 10000089); expect(calls).toBe(2);
  now += 2; await reader("gs", 10000089); expect(calls).toBe(3);
  await reader("gs", 1102); await reader("sr", 10000089); expect(calls).toBe(3);
});

import { readArkPosition, arkPanelPoint, readLocalArkPanelPosition, arkCalculationSnapshot } from "../packages/skia/ark-panel.ts";
test("current positions use server percentile and original normalized damage/raw artifact coordinates", () => {
  const position = readArkPosition({ retcode: 100, rank: "12 / 100", percent: "12.00", score: 40, score_raw: 800 })!;
  expect(arkPanelPoint({ ...row.data, title: "Fixture", top1: 2000 }, position, true)).toEqual({ percentile: 88, score: 40 });
  expect(arkPanelPoint({ ...row.data, title: "Fixture", top1: 300 }, { ...position, raw: undefined }, false)).toEqual({ percentile: 88, score: 120 });
  expect(arkPanelPoint({ ...row.data, title: "Fixture", top1: 300 }, position, false)).toEqual({ percentile: 88, score: 800 });
  expect(readArkPosition({ retcode: 100, rank: "1 / 100", percent: "0.00", score: 100 })?.percent).toBe(0);
  for (const value of [{ retcode: 102 }, { retcode: 100, rank: "1 / 100", percent: "", score: 100 }, { retcode: 100, rank: "1 / 100", percent: 101, score: 100 }]) expect(readArkPosition(value)).toBeUndefined();
});
test("current equipment rather than QQ/UID selects a position; private fields never leave and changes invalidate cache", async () => {
  const stats = readArkPanelStats([row,row])!;
  let calls = 0;
  const base = { id: 10000089, name: "芙宁娜", cons: 1, cookie: "secret", uid: "100000123", weapon: { name: "西风剑", level: 90, cookie: "secret" }, artis: { 1: { name: "宗室之花", mainId: 1, attrIds: [501201], cookie: "secret" } } };
  const transport = async (_url: string, init: RequestInit) => {
    calls++; const query = JSON.parse(String(init.body));
    expect(query).toMatchObject({ uid: "999999999", id: 10000089, update: 0, query: "all" });
    expect(String(init.body)).not.toContain("secret");expect(query.data).not.toHaveProperty("uid");
    return Response.json([{ retcode: 100, rank: `${calls} / 100`, percent: calls, score: 90 }, { retcode: 100, rank: "9 / 100", percent: 9, score: 80 }]);
  };
  const first = await readLocalArkPanelPosition(stats, "gs", 10000089, base, transport);
  const same = await readLocalArkPanelPosition(stats, "gs", 10000089, { ...base, uid: "100000124" }, transport);
  const changed = await readLocalArkPanelPosition(stats, "gs", 10000089, { ...base, cons: 2 }, transport);
  expect(calls).toBe(2);expect(first.positions).toEqual(same.positions);expect(changed.positions?.damage?.rank).not.toBe(first.positions?.damage?.rank);
  expect(first.positions?.artifact?.rank).toBe("9 / 100");expect(stats.positions).toBeUndefined();
  expect(arkCalculationSnapshot(base)).not.toHaveProperty("cookie");
  expect(await readLocalArkPanelPosition(stats, "gs", 10000089, { ...base, id: 10000002 }, transport)).toBe(stats);
});


test("Ark current rank fractions and legacy numeric ranks both remain queryable", async () => {
  const { readArkRank, fetchPublicDamageRank } = await import("../lib/rank-statistics.ts");
  expect(readArkRank(25)).toBe(25);
  expect(readArkRank("25")).toBe(25);
  expect(readArkRank("25/100")).toBe("25 / 100");
  for (const value of [0, -1, NaN, "0 / 100", "101 / 100", "bad", "1 / 0"]) expect(readArkRank(value)).toBeUndefined();
  const result = await fetchPublicDamageRank("100000001", 10000089, new AbortController().signal,
    async () => Response.json({ retcode: 100, rank: "25 / 100", score: 98.12 }));
  expect(result).toEqual({ rank: "25 / 100", score: 98.12 });
});
