import { expect, test } from "bun:test";
import { customerServicePayRole, parseCustomerServicePayLink, readCustomerServicePayAuthorization, readCustomerServicePayLog,
  type CustomerServicePayRole } from "./customer-service-pay-log.ts";
import type { ProfileRequestContext } from "@lotus-yunzai/account";

const roles: CustomerServicePayRole[] = [
  { game: "gs", uid: "100123456", region: "cn_gf01", gameBiz: "hk4e_cn" },
  { game: "gs", uid: "618285856", region: "os_usa", gameBiz: "hk4e_global" },
  { game: "sr", uid: "100123456", region: "prod_gf_cn", gameBiz: "hkrpg_cn" },
  { game: "sr", uid: "618285856", region: "prod_official_usa", gameBiz: "hkrpg_global" },
  { game: "zzz", uid: "100123456", region: "prod_gf_cn", gameBiz: "nap_cn" },
  { game: "zzz", uid: "1301234567", region: "prod_gf_us", gameBiz: "nap_global" },
];
test("customer-service link parsing binds known HTTPS hosts and an unambiguous game realm", () => {
  for (const role of roles) {
    const host = role.gameBiz.endsWith("_global") ? "cs.hoyoverse.com" : "webstatic.mihoyo.com";
    const link = `https://${host}/bill-record-user?authkey=fixture%2Bkey&auth_appid=csc&game_biz=${role.gameBiz}`;
    expect(parseCustomerServicePayLink(link)).toEqual({ game: role.game, gameBiz: role.gameBiz, authkey: "fixture+key" });
    expect(parseCustomerServicePayLink(link.replace(host, `${host}.evil.invalid`))).toBeUndefined();
    expect(parseCustomerServicePayLink(`${link}&authkey=duplicate`)).toBeUndefined();
    expect(parseCustomerServicePayLink(`${link}#page?game_biz=${role.gameBiz}`)).toBeUndefined();
    expect(parseCustomerServicePayLink(link.replace("auth_appid=csc", "auth_appid=webview_gacha"))).toBeUndefined();
    expect(parseCustomerServicePayLink(link.replace("https:", "http:"))).toBeUndefined();
  }
  expect(parseCustomerServicePayLink("https://cs.hoyoverse.com/bill-record-user?authkey=secret&game_biz=hk4e_cn")).toBeUndefined();
  expect(parseCustomerServicePayLink("https://webstatic.mihoyo.com/ys/bill-record-user?authkey=fixture")).toMatchObject({ game: "gs", gameBiz: "hk4e_cn" });
  expect(parseCustomerServicePayLink("https://webstatic.mihoyo.com/hkrpg/bill-record-user?authkey=fixture&game_biz=hk4e_cn")).toBeUndefined();
});

test("six game realms use fixed service endpoints and independently read pass and gift records", async () => {
  for (const role of roles) {
    const paths: string[] = [];
    let verifies = 0;
    const result = await readCustomerServicePayLog("fixture-secret", role, async (url, init) => {
      expect(url.protocol).toBe("https:"); expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("cookie")).toBeNull();
      expect(url.searchParams.get("game_biz")).toBe(role.gameBiz);
      expect(url.searchParams.get("auth_appid")).toBe("csc");
      paths.push(url.hostname + url.pathname);
      if (url.pathname.endsWith("GetUserInfo")) return Response.json({ retcode: 0, data: { uid: role.uid, region: role.region } });
      const kind = url.searchParams.get("coin_type") ?? (url.pathname.endsWith("GetBattlePath") || url.pathname.includes("BattleBass") ? "pass" : "income");
      return Response.json({ retcode: 0, data: { list: [{ ...(kind === "pass" || kind === "battle_pass" ? {} : { id: "12345678901234567890" }),
        uid: role.uid, time: "2026-12-24 12:00:00", add_num: 60, reason: "Top-Up", battle_path_type: "Gnostic Hymn", item_name: "gift" }] } });
    }, { intervalMs: 0, now: () => 100 }, async () => { verifies++; });
    expect(result).toMatchObject({ version: 2, ...role, updated: 100 });
    expect(result.rows.map(row => row.kind).sort()).toEqual(role.game === "zzz" ? ["gift", "income", "pass"] : ["income", "pass"]);
    expect(paths).toHaveLength(role.game === "zzz" ? 4 : 3); expect(verifies).toBe(paths.length * 2 + 1);
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
    if (role.game === "gs" && role.gameBiz === "hk4e_cn") {
      expect(paths[0]).toStartWith("hk4e-api.mihoyo.com/");
      expect(paths[2]).toStartWith("public-operation-hk4e.mihoyo.com/");
    }
    if (role.game === "sr" && role.gameBiz === "hkrpg_cn") expect(paths[0]).toStartWith("api-takumi.mihoyo.com/");
    if (role.gameBiz.endsWith("_global")) expect(paths.every(path => path.includes("-sg.hoyoverse.com/"))).toBe(true);
  }
});

test("pagination rejects stalled cursors, role mismatches, malformed dates and partial streams", async () => {
  let mode = "repeat", calls = 0;
  const run = () => readCustomerServicePayLog("fixture", roles[0]!, async url => {
    calls++;
    if (url.pathname.endsWith("GetUserInfo")) return Response.json({ retcode: 0, data: { uid: mode === "wrong" ? "100000001" : roles[0]!.uid } });
    if (mode === "expired") return Response.json({ retcode: -101, data: {} });
    const list = Array.from({ length: mode === "bad-date" ? 1 : 20 }, (_, i) => ({ id: String(100 - i), add_num: 60, datetime: mode === "bad-date" ? "2026-02-30 12:00:00" : "2026-12-24 12:00:00" }));
    return Response.json({ retcode: 0, data: { list } });
  }, { intervalMs: 0, maxPages: 2 });
  await expect(run()).rejects.toMatchObject({ reason: "incomplete" });
  mode = "wrong"; calls = 0; await expect(run()).rejects.toMatchObject({ reason: "wrong-role" }); expect(calls).toBe(1);
  mode = "expired"; await expect(run()).rejects.toMatchObject({ reason: "expired" });
  mode = "bad-date"; await expect(run()).rejects.toMatchObject({ reason: "incomplete" });
  expect(() => customerServicePayRole({ game: "gs", role: { uid: "100123456", region: "os_usa", gameBiz: "hk4e_cn" } })).toThrow();
});

test("automatic csc authorization uses bound existing CN login and validates returned identity", async () => {
  const source = { game: "gs", role: roles[0], account: { stuid: "900123456", ltuid: "900123456", stoken: "fixture-stoken", stokenCookie: "stuid=900123456;stoken=fixture-stoken;", cookie: "ltuid=900123456;ltoken=fixture;", mid: "" }, device: { id: "fixture-device" } } as unknown as ProfileRequestContext;
  let verify = 0;
  const value = await readCustomerServicePayAuthorization(source, async (url, init) => {
    expect(url.href).toBe("https://api-takumi.mihoyo.com/binding/api/genAuthKey");
    expect(JSON.parse(String(init?.body))).toEqual({ auth_appid: "csc", game_biz: "hk4e_cn", game_uid: roles[0]!.uid, region: "cn_gf01" });
    expect(new Headers(init?.headers).get("cookie")).toBe("stuid=900123456;stoken=fixture-stoken;");
    return Response.json({ retcode: 0, data: { authkey: "fixture%2Bauth", uid: roles[0]!.uid, region: "cn_gf01", game_biz: "hk4e_cn" } });
  }, {}, async () => { verify++; });
  expect(value.authkey).toBe("fixture+auth"); expect(verify).toBe(2);
  await expect(readCustomerServicePayAuthorization(source, async () => Response.json({ retcode: 0, data: { authkey: "fixture", uid: "100000001" } }))).rejects.toMatchObject({ reason: "wrong-role" });
});
