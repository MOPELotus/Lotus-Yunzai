import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHoyoClient, createProfileHoyoClient, GameCheckinChallengeError } from "../packages/hoyo-client/index.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";
import { getDefaultCaptchaSolver, setDefaultCaptchaSolver } from "../packages/hoyo-client/captcha.ts";
import { readCnGameCheckinInfo as readCnGameCheckinInfoImpl, submitCnGameCheckin as submitCnGameCheckinImpl, type CnGameCheckinSource } from "../packages/hoyo-client/game-checkin.ts";
import { planetSignPage } from "../packages/hoyo-client/planet-sign-activity.ts";
import { gameCheckinCommands, namedCheckinCommand } from "../lib/game-checkin-commands.ts";
import { generateCheckinSchedulePlan, parseCheckinSchedulePlan } from "../lib/checkin-schedule-plan.ts";
import { runGameCheckinSequence } from "../lib/game-checkin-sequence.ts";

const source = {
  qq: "42", profileId: 1, revision: "fixture", game: "hyg",
  role: { uid: "100000042", region: "prod_gf_cn", gameBiz: "hyg_cn", chosen: true, nickname: "Fixture" },
  account: { cookie: "cookie_token=fixture", stuid: "67890", ltuid: "67890", mid: "fixture", stoken: "fixture", stokenCookie: "stuid=67890; stoken=fixture", ltoken: "fixture" },
  device: { id: "fixture-device", fp: "fixture-fp", name: "Fixture", model: "Fixture", androidVersion: "14", raw: {} },
} satisfies CnGameCheckinSource;
const identity = { act_id: "e202611241658231", uid: source.role.uid, region: source.role.region };
const ok = (data: unknown) => Response.json({ retcode: 0, data });
const proof = { captchaVersion: 4, captchaId: "fixture-site", lotNumber: "fixture-lot", captchaOutput: "fixture-output", passToken: "fixture-pass", genTime: "1796349600" } as const;
const signPage = await Bun.file(new URL("./data/planet-sign-config.html", import.meta.url)).text();
const transports = new WeakMap<HoyoTransport, HoyoTransport>();
function withConfig(transport: HoyoTransport): HoyoTransport {
  let wrapped = transports.get(transport);
  if (!wrapped) {
    wrapped = (url, init) => url.href === planetSignPage ? Promise.resolve(new Response(signPage)) : transport(url, init);
    transports.set(transport, wrapped);
  }
  return wrapped;
}
const readCnGameCheckinInfo: typeof readCnGameCheckinInfoImpl = (source, transport, ...args) =>
  readCnGameCheckinInfoImpl(source, withConfig(transport), ...args);
const submitCnGameCheckin: typeof submitCnGameCheckinImpl = (source, transport, ...args) =>
  submitCnGameCheckinImpl(source, withConfig(transport), ...args);

// Public protocol fixtures mirror the official first-party H5 request construction.
test("planet check-in uses its dedicated activity, official region, v4 headers and query language", async () => {
  let signed = false;
  const calls: string[] = [];
  const result = await runGameCheckinSequence({ verifyCurrent: async () => {},
    readInfo: () => readCnGameCheckinInfo(source, transport), submit: () => submitCnGameCheckin(source, transport) });
  async function transport(url: URL, init: Parameters<HoyoTransport>[1]) {
    calls.push(`${init.method} ${url.pathname}`);
    expect(url.origin).toBe("https://api-takumi.mihoyo.com");
    expect(new Headers(init.headers).get("x-rpc-signgame")).toBe("hyg");
    expect(new Headers(init.headers).get("x-rpc-captcha_version")).toBe("v4");
    expect(new Headers(init.headers).get("x-rpc-gt_version")).toBe("v4");
    expect(new Headers(init.headers).get("Origin")).toBe("https://act.mihoyo.com");
    expect(new Headers(init.headers).get("Cookie")).toBe(source.account.cookie);
    expect(new Headers(init.headers).get("x-rpc-device_fp")).toBe(source.device.fp);
    const [time, nonce, digest] = new Headers(init.headers).get("DS")!.split(",");
    expect(digest).toBe(createHash("md5").update(`salt=4751cb5557bfad5e249e58462c39fb0a&t=${time}&r=${nonce}`).digest("hex"));
    if (init.method === "POST") {
      expect(url.pathname).toBe("/event/luna/hyg/sign");
      expect(Object.fromEntries(url.searchParams)).toEqual({ lang: "zh-cn" });
      expect(JSON.parse(String(init.body))).toEqual(identity);
      signed = true;
      return ok({});
    }
    expect(url.pathname).toBe("/event/luna/hyg/info");
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...identity, lang: "zh-cn" });
    return ok({ is_sign: signed, first_bind: false, total_sign_day: signed ? 1 : 0 });
  }
  expect(result).toEqual({ status: "signed", totalSignDays: 1 });
  expect(calls).toEqual(["GET /event/luna/hyg/info", "POST /event/luna/hyg/sign", "GET /event/luna/hyg/info"]);
});

test("planet refuses unmatched roles and versions before sending and preserves v3 behavior elsewhere", async () => {
  let calls = 0;
  const transport = async () => { calls++; return ok({}); };
  for (const role of [
    { ...source.role, region: "prod_qd_cn" }, { ...source.role, region: "os_usa" },
    { ...source.role, gameBiz: "hyg_global" }, { ...source.role, uid: "42&role=other" },
  ]) await expect(submitCnGameCheckin({ ...source, role }, transport)).rejects.toMatchObject({ code: "invalid-input" });
  for (const invalid of [
    { challenge: "v3", validate: "v3", seccode: "v3|jordan" },
    { ...proof, passToken: "" }, { ...proof, genTime: "not-a-time" },
  ]) await expect(submitCnGameCheckin(source, transport, { proof: invalid })).rejects.toMatchObject({ code: "invalid-input" });
  await expect(submitCnGameCheckin({ ...source, game: "gs", role: { ...source.role, uid: "100000042", region: "cn_gf01", gameBiz: "hk4e_cn" } }, transport, { proof }))
    .rejects.toMatchObject({ code: "invalid-input" });
  expect(calls).toBe(0);
});

test("planet extracts both official v4 challenge envelopes and submits only v4 proof headers", async () => {
  for (const nested of [false, true]) {
    for (const key of ["geetest_v4", "v4_info"]) {
      const risk = { is_risk: true, gt_version: "v4", [key]: { captcha_id: proof.captchaId, risk_type: "icon" } };
      await expect(submitCnGameCheckin(source, async () => ok(nested ? { gt_result: risk } : risk)))
        .rejects.toMatchObject({ challenge: { captchaVersion: 4, captchaId: proof.captchaId, riskType: "icon" } });
      await expect(submitCnGameCheckin(source, async () => ok({ ...risk, gt_version: "v3" })))
        .rejects.not.toBeInstanceOf(GameCheckinChallengeError);
    }
  }
  expect(await submitCnGameCheckin(source, async (_url, init) => {
    const headers = new Headers(init.headers);
    expect(headers.get("x-rpc-lot_number")).toBe(proof.lotNumber);
    expect(headers.get("x-rpc-captcha_output")).toBe(proof.captchaOutput);
    expect(headers.get("x-rpc-pass_token")).toBe(proof.passToken);
    expect(headers.get("x-rpc-gen_time")).toBe(proof.genTime);
    for (const key of ["x-rpc-challenge", "x-rpc-validate", "x-rpc-seccode"]) expect(headers.has(key)).toBe(false);
    return ok({ is_risk: false });
  }, { proof })).toBe("accepted");
});

test("planet role discovery filters unsupported servers and is included in login catalogs", async () => {
  const client = createHoyoClient(async (url) => {
    expect(url.pathname).toBe("/binding/api/getUserGameRolesByCookie");
    if (url.searchParams.has("game_biz")) expect(url.searchParams.get("game_biz")).toBe("hyg_cn");
    return ok({ list: ["prod_gf_cn", "prod_qd_cn", "os_usa", "prod_gf_cn"].map(region => ({
      game_biz: "hyg_cn", game_uid: source.role.uid, region,
    })) });
  });
  expect(await client.fetchCheckinRoles(source, "hyg")).toMatchObject([{ uid: source.role.uid, region: "prod_gf_cn" }]);
  expect((await client.fetchRoleCatalog(source)).hyg).toMatchObject([{ uid: source.role.uid, region: "prod_gf_cn" }]);
});

test("planet scheduled v4 verification records its own write ledger and confirms with a status read", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-planet-checkin-"));
  const previous = getDefaultCaptchaSolver();
  let signed = false, posts = 0, proofPosts = 0;
  const settled: string[] = [];
  setDefaultCaptchaSolver({ async run(options) {
    expect(options.allowManual).toBe(false);
    const challenge = await options.challenge();
    if ("completed" in challenge) return { ok: true, value: challenge.completed };
    expect(challenge).toMatchObject({ captchaVersion: 4, captchaId: proof.captchaId });
    const accepted = await options.accept(proof, challenge);
    return accepted.accepted ? { ok: true, value: accepted.value } : { ok: false, reason: "rejected" };
  } });
  try {
    await writeFile(join(root, "42.yaml"), Bun.YAML.stringify({
      enabled: true, user: { qq: "42" }, profile: { id: 1 },
      account: { stuid: "67890", ltuid: "67890", mid: "fixture", stoken: "v2_fixture-stoken",
        cookie: "ltuid_v2=67890; ltmid_v2=fixture; ltoken_v2=v2_fixture; cookie_token_v2=v2_fixture-cookie" },
      device: { id: "fixture-device", fp: "fixture-fp", bound: true },
      games: { cn: { enable: true, genshin: { checkin: true }, honkai_sr: { checkin: true }, zzz: { checkin: true }, planet: { checkin: true } } },
      mihoyobbs: { enable: true, tasks: { checkin: true }, checkin_list: [2, 10] },
    }));
    const module = gameCheckinCommands(root, new AbortController().signal, {
      makeClient: (profiles, transport) => ({ ...createProfileHoyoClient(profiles, transport), refreshCredentials: async context => context }),
      async renderReceipt() { throw Error("text fixture"); },
      async transport(url, init) {
        if (url.href === planetSignPage) return new Response(signPage);
        if (url.pathname.endsWith("getUserGameRolesByCookie")) return ok({ list: [{ game_biz: "hyg_cn", game_uid: source.role.uid, region: "prod_gf_cn" }] });
        if (url.pathname.endsWith("/info")) return ok({ is_sign: signed, first_bind: false });
        if (url.pathname.endsWith("/sign")) {
          posts++;
          if (!new Headers(init.headers).has("x-rpc-lot_number")) return ok({ is_risk: true, geetest_v4: { captcha_id: proof.captchaId } });
          signed = true; proofPosts++;
          return ok({});
        }
        throw Error("unexpected fixture route");
      },
    });
    const result = await module.runScheduled("42", 1, {
      gameRetryKeys: ["planet"], communityRetryForums: [],
      date: "2026-12-04", signal: new AbortController().signal, verifyDay() {},
      gameWrites: { previous: {}, unknown: false, async start(target) { expect(target).toMatch(/^planet:cn:[0-9a-f]{64}$/u); },
        async settle(_target, state) { settled.push(state); } },
    });
    expect(result.status).toBe("complete");
    expect(result.status === "complete" && result.ok).toBe(true);
    expect([posts, proofPosts, signed]).toEqual([2, 1, true]);
    expect(settled).toEqual(["confirmed"]);
  } finally { setDefaultCaptchaSolver(previous); await rm(root, { recursive: true, force: true }); }
});

test("planet named commands distinguish game and community, and schedules retain planet journal state", () => {
  expect(namedCheckinCommand("#星布谷地签到2")).toEqual({ profileId: 2, target: { kind: "game", game: "planet" } });
  expect(namedCheckinCommand("#社区星布谷地签到2")).toEqual({ profileId: 2, target: { kind: "community", forum: "10" } });
  const plan = generateCheckinSchedulePlan({ date: "2026-12-04", now: new Date("2026-12-04T00:00:00+08:00"), profiles: [{ qq: "42", enabled: true }], random: () => 0 });
  const entry = plan.entries[0]!;
  const state = { ...entry, gameWriteAccount: "b".repeat(64), gameWrites: { [`planet:cn:${"a".repeat(64)}`]: "confirmed" as const },
    communityRetry: { forums: [], games: ["planet"], attempts: 1, nextAt: "2026-12-04T01:00:00+08:00" } };
  expect(parseCheckinSchedulePlan({ ...plan, entries: [state] }).entries[0]?.gameWrites).toEqual(state.gameWrites);
});
