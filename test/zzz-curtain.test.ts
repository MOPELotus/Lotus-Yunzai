import { expect, test } from "bun:test";
import type { ProfileRequestContext } from "@lotus-yunzai/account";
import { readZzzCurtain } from "../packages/hoyo-client/zzz-curtain.ts";

const source = { qq: "42", profileId: 2, game: "zzz", revision: "fixture-revision",
  account: { cookie: "cookie_token=fixture-cookie" }, device: { id: "fixture-device", fp: "fixture-fp" },
  role: { uid: "12345678", region: "prod_gf_cn", gameBiz: "nap_cn" } } as ProfileRequestContext;
test("启幕协议独立v2读取保留原始data，1/2期数只使用GET及uid/region", async () => {
  for (const scheduleType of [1, 2] as const) {
    const data = { has_detail_record: true, total_score: 0, record_list: [{ score: 0, score_rarity: "A" }] };
    let guards = 0;
    const result = await readZzzCurtain(source, async (url, init) => {
      expect(url.href).toBe(`https://api-takumi-record.mihoyo.com/event/game_record_zzz/api/zzz/void_front_battle_period_detail_v2?lang=zh-cn&uid=12345678&region=prod_gf_cn&schedule_type=${scheduleType}`);
      expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).get("Cookie")).toBe(source.account.cookie);
      return Response.json({ retcode: 0, data });
    }, { scheduleType }, async () => { guards++; });
    expect(result).toEqual({ data, uid: source.role.uid, region: source.role.region, scheduleType });
    expect(guards).toBe(2);
  }
});
test("启幕协议无效期数与游戏身份在网络调用前拒绝", async () => {
  const unreachable = async () => { throw new Error("unreachable fixture request"); };
  await expect(readZzzCurtain(source, unreachable, { scheduleType: 3 as 1 })).rejects.toMatchObject({ code: "invalid-input" });
  await expect(readZzzCurtain({ ...source, game: "gs" }, unreachable, { scheduleType: 1 })).rejects.toMatchObject({ code: "invalid-input" });
});
