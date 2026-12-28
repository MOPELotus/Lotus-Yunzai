import { expect, test } from "bun:test";
import { runGameCheckinSequence } from "../lib/game-checkin-sequence.ts";
import { readCnGameCheckinInfo, submitCnGameCheckin, GameCheckinChallengeError, type CnGameCheckinSource } from "../packages/hoyo-client/game-checkin.ts";
import { openHoYoLabGenshinCheckin } from "../packages/hoyo-client/hoyolab-genshin-checkin.ts";
import { openHoYoLabStarRailCheckin } from "../packages/hoyo-client/hoyolab-starrail-checkin.ts";
import { openHoYoLabCheckinTransport, openHoYoLabZzzRecordTransport } from "../packages/hoyo-client/hoyolab-checkin-transport.ts";

const cn = {
  qq: "42", profileId: 2, game: "gs", revision: "fixture",
  role: { uid: "100000015", region: "cn_gf01", gameBiz: "hk4e_cn", chosen: true },
  account: { cookie: "cookie_token=fixture" }, device: {},
} as CnGameCheckinSource;
const os = {
  cookie: "account_id=42; cookie_token=fixture", accountId: "42", realm: "SG", language: "en-us",
} as const;
const verifyProfile = async () => {};
const ok = (data: unknown) => Response.json({ retcode: 0, data });

test("CN Genshin status uses the hk4e query route and retains a single Luna sign write", async () => {
  const trace: string[] = [];
  let signed = 0;
  const transport = async (url: URL, init: RequestInit) => {
    trace.push(`${init.method} ${url.pathname}`);
    if (init.method === "POST") { signed = 1; return ok({ success: 0 }); }
    return ok({ is_sign: signed, total_sign_day: signed });
  };
  expect(await runGameCheckinSequence({
    readInfo: () => readCnGameCheckinInfo(cn, transport),
    submit: () => submitCnGameCheckin(cn, transport), verifyCurrent: verifyProfile,
  })).toEqual({ status: "signed", totalSignDays: 1 });
  expect(trace).toEqual(["GET /event/luna/hk4e/info", "POST /event/luna/sign", "GET /event/luna/hk4e/info"]);
  for (const value of ["0", "1", 2, null]) {
    await expect(readCnGameCheckinInfo(cn, async () => ok({ is_sign: value, total_sign_day: 1 })))
      .rejects.toMatchObject({ code: "response" });
  }
  for (const days of [-1, true, 32]) {
    await expect(readCnGameCheckinInfo(cn, async () => ok({ is_sign: 1, total_sign_day: days })))
      .rejects.toMatchObject({ code: "response" });
  }
});

test("CN sign rejects malformed acknowledgments and distinguishes initial and rejected proof", async () => {
  for (const data of [null, [], "ok", { success: "0" }, { success: null }, { success: 0.5 }, { gt_result: [] }]) {
    let posts = 0;
    await expect(submitCnGameCheckin(cn, async () => { posts++; return ok(data); }))
      .rejects.toMatchObject({ code: "response" });
    expect(posts).toBe(1);
  }
  for (const nested of [false, true]) {
    const challenge = { success: 2, gt: "fixture-gt", challenge: "fixture-challenge" };
    const data = nested ? { gt_result: challenge } : challenge;
    await expect(submitCnGameCheckin(cn, async () => ok(data))).rejects.toBeInstanceOf(GameCheckinChallengeError);
    let posts = 0;
    const attempt = submitCnGameCheckin(cn, async () => { posts++; return ok(data); }, {
      proof: { challenge: "fixture-challenge", validate: "fixture-proof", seccode: "fixture-proof|jordan" },
    });
    await expect(attempt).rejects.toMatchObject({ reason: "risk" });
    await expect(attempt).rejects.not.toBeInstanceOf(GameCheckinChallengeError);
    expect(posts).toBe(1);
  }
});

test("HoYoLAB sign verification status is strict and scoped away from record and role responses", async () => {
  for (const data of [null, [], { success: "0" }, { gt_result: { success: "0" } },
    { gt_result: { success: null } }, { gt_result: [] }, { gt_result: {} }, { gt_result: { gt: "fixture" } }]) {
    let posts = 0;
    const client = openHoYoLabCheckinTransport(os, async () => { posts++; return ok(data); }, { verifyProfile });
    await expect(client.request(new URL("https://sg-act-public-api.hoyolab.com/event/sol/sign"), {}, "fixture", "{}"))
      .rejects.toMatchObject({ code: "response" });
    expect(posts).toBe(1);
  }
  let posts = 0;
  const risk = openHoYoLabCheckinTransport(os, async () => { posts++; return ok({ gt_result: { success: 2 } }); }, { verifyProfile });
  await expect(risk.request(new URL("https://sg-act-public-api.hoyolab.com/event/sol/sign"), {}, "fixture", "{}"))
    .rejects.toMatchObject({ reason: "risk" });
  expect(posts).toBe(1);
  const compatibility = openHoYoLabCheckinTransport(os, async () => ok({ gt_result: { is_risk: false } }), { verifyProfile });
  expect(await compatibility.request(new URL("https://sg-act-public-api.hoyolab.com/event/sol/sign"), {}, "fixture", "{}"))
    .toEqual({ gt_result: { is_risk: false } });
  const role = openHoYoLabCheckinTransport(os, async () => ok({ success: "business-status", list: [] }), { verifyProfile });
  expect(await role.roleList("hk4e_global", "fixture")).toEqual([]);
  const ltoken = { ...os, cookie: "ltuid=42; ltoken=fixture" };
  const record = openHoYoLabZzzRecordTransport(ltoken, async () => ok({ success: "business-status" }), { verifyProfile });
  expect(await record.read("index", "12345678", "prod_gf_us")).toEqual({ success: "business-status" });
});

test("HoYoLAB default and role check-in accept only boolean or zero-one sign status", async () => {
  for (const sign of [false, true, 0, 1]) {
    const reader = await openHoYoLabGenshinCheckin(os, async url => url.hostname === "api-account-os.hoyolab.com"
      ? ok({ list: [{ game_uid: "800000001", region: "os_asia", game_biz: "hk4e_global" }] })
      : ok({ is_sign: sign, total_sign_day: 1 }), { verifyProfile });
    expect(await reader.readInfo()).toMatchObject({ signed: sign === true || sign === 1 });
    const sr = await openHoYoLabStarRailCheckin({ ...os, cookie: "ltuid=42; ltoken=fixture" }, async url =>
      url.hostname === "api-account-os.hoyolab.com"
        ? ok({ list: [{ game_uid: "800000001", region: "prod_official_asia", game_biz: "hkrpg_global" }] })
        : ok({ is_sign: sign, total_sign_day: 1 }), { verifyProfile });
    expect(await sr.forRole(sr.roles[0]!, []).readInfo()).toMatchObject({ signed: sign === true || sign === 1 });
  }
});
