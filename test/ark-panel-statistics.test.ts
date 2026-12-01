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
