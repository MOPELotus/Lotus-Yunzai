import { createTranslator as createTextTranslator } from "../i18n/index.ts";
import messageCatalog from "./i18n/zh-CN.json";
const $t = createTextTranslator("hoyo-client", messageCatalog.messages);
import { createHash, randomInt } from "node:crypto";
import type { Game, ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { hasCompatibleCaptchaVersion, type CaptchaChallenge, type CaptchaProof } from "./captcha.ts";
import { HoyoRequestError } from "./errors.ts";
import { GameRecordRequestError, genshinCnRecordRegion, readGameRecordPayload } from "./game-record.ts";
import { readPlanetSignActivity } from "./planet-sign-activity.ts";

interface GameCheckinOptions {
  readonly signal?: AbortSignal;
}

export type GameCheckinProof = CaptchaProof;

interface GameCheckinSubmitOptions extends GameCheckinOptions {
  readonly proof?: GameCheckinProof;
}

export type GameCheckinChallenge = CaptchaChallenge;

export class GameCheckinChallengeError extends GameRecordRequestError {
  constructor(subject: string, status: number, readonly challenge: GameCheckinChallenge) {
    super(subject, "risk", "api", status, 0);
  }
}

export interface CnGameCheckinInfo {
  readonly signed: boolean;
  readonly firstBind: boolean;
  readonly totalSignDays?: number;
}

export type CnGameCheckinSource = Omit<ProfileRequestContext, "game"> & { readonly game: Game | "nxx" | "bh3" | "bh2" | "hyg" };

export function isBh3CnCheckinRegion(region: string) {
  return region === "ios01" || region === "android01" || region === "pc01";
}

const webVersion = "2.121.0";
const webSalt = "d07ea534b4de60624e6fdeaab893c2f6";
const randomAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
const origin = "https://webstatic.mihoyo.com";
const routes = {
  gs: { endpoint: "https://api-takumi.mihoyo.com/event/luna", activity: "e202311201442471",
    signgame: "hk4e", biz: "hk4e_cn", name: $t("game-checkin.text_d1597c51ed") },
  sr: { endpoint: "https://api-takumi.mihoyo.com/event/luna/hkrpg", activity: "e202304121516551",
    signgame: "hkrpg", biz: "hkrpg_cn", name: $t("game-checkin.text_a2927891f0") },
  zzz: { endpoint: "https://act-nap-api.mihoyo.com/event/luna/zzz", activity: "e202406242138391",
    signgame: "zzz", biz: "nap_cn", name: $t("game-checkin.text_b1110352c9") },
  hyg: { endpoint: "https://api-takumi.mihoyo.com/event/luna/hyg",
    signgame: "hyg", biz: "hyg_cn", name: $t("bbs-checkin.text_6f70b509e8") },
  // The previous Lotus client used the shared Luna route for these games.
  nxx: { endpoint: "https://api-takumi.mihoyo.com/event/luna", activity: "e202202251749321",
    signgame: "", biz: "nxx_cn", name: $t("game-checkin.text_a6e4fbed57") },
  bh3: { endpoint: "https://api-takumi.mihoyo.com/event/luna", activity: "e202306201626331",
    signgame: "", biz: "bh3_cn", name: $t("game-checkin.text_6d3d8653d7") },
  bh2: { endpoint: "https://api-takumi.mihoyo.com/event/luna", activity: "e202203291431091",
    signgame: "", biz: "bh2_cn", name: $t("game-checkin.text_e5b1fba52e") },
} as const satisfies Record<CnGameCheckinSource["game"], { endpoint: string; activity?: string; signgame: string; biz: string; name: string }>;

type Json = Record<string, unknown>;
type SignRoute = typeof routes[CnGameCheckinSource["game"]];

function object(value: unknown): Json | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
}

function whole(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d{1,9}$/u.test(value)) return Number(value);
}

function proofField(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[!-~]+$/u.test(value);
}

function passthroughFlag(value: unknown) {
  if (value === true || value === false || value === 0 || value === 1) return value;
}

function getInlineChallenge(data: Json | undefined): GameCheckinChallenge | undefined {
  const gt = data?.gt;
  const challenge = data?.challenge;
  if (!data || !hasCompatibleCaptchaVersion(data, 3) ||
      [data?.captchaId, data?.captcha_id].some(id => id !== undefined && id !== gt)) return;
  if (!proofField(gt, 256) || !proofField(challenge, 1024)) return;
  return { captchaVersion: 3, gt, challenge, success: passthroughFlag(data?.success), new_captcha: passthroughFlag(data?.new_captcha) };
}

function getPlanetInlineChallenge(data: Json | undefined): Extract<CaptchaChallenge, { captchaVersion: 4 }> | undefined {
  if (!data || !hasCompatibleCaptchaVersion(data, 4) ||
      (data.gt_version !== undefined && data.gt_version !== "" && ![4, "4", "v4"].includes(data.gt_version as string | number))) return;
  const details = object(data.geetest_v4) ?? object(data.v4_info);
  if (!details || !proofField(details.captcha_id, 256)) return;
  if (details.risk_type !== undefined && details.risk_type !== "" && !proofField(details.risk_type, 8192)) return;
  return { captchaVersion: 4, captchaId: details.captcha_id,
    ...(proofField(details.risk_type, 8192) && { riskType: details.risk_type }) };
}

function riskFlag(data: Json | undefined, route: SignRoute) {
  const success = data?.success;
  if (success !== undefined && typeof success !== "boolean" &&
      !(typeof success === "number" && Number.isSafeInteger(success))) invalidResponse(route);
  return data?.is_risk === true || (whole(data?.is_risk) ?? 0) > 0 ||
    whole(data?.risk_code) === 375 || (success !== undefined && success !== false && success !== 0);
}

function requestRole(source: CnGameCheckinSource) {
  const route = Object.hasOwn(routes, source.game) ? routes[source.game] : undefined;
  const { uid, region, gameBiz } = source.role;
  const legacyRole = typeof uid === "string" && /^[1-9]\d{0,19}$/u.test(uid) && (
    (source.game === "nxx" && gameBiz === "nxx_cn" && region === "cn_prod_gf01") ||
    (source.game === "bh3" && gameBiz === "bh3_cn" && isBh3CnCheckinRegion(region)) ||
    (source.game === "bh2" && gameBiz === "bh2_cn" && region === "gf01") ||
    (source.game === "hyg" && gameBiz === "hyg_cn" && region === "prod_gf_cn")
  );
  // The official binding directory lists both Star Rail regions and only prod_gf_cn for nap_cn.
  const server = source.game === "gs" ? genshinCnRecordRegion(source.role) :
    source.game === "sr" && /^[1-5]\d{8}$/u.test(uid) &&
      (uid.startsWith("5") ? region === "prod_qd_cn" : region === "prod_gf_cn") ? region :
    source.game === "zzz" && /^[1-9]\d{7,8}$/u.test(uid) && region === "prod_gf_cn" ? region :
    legacyRole ? region : undefined;
  if (!route || (gameBiz && gameBiz !== route.biz) || !server) {
    throw new HoyoRequestError("invalid-input", $t("game-checkin.text_db5ac92505"));
  }
  return { route, uid, region: server };
}

function headersFor(source: CnGameCheckinSource, route: SignRoute) {
  const { account, device } = source;
  const cookie = account.cookie.trim();
  const requestOrigin = source.game === "hyg" ? "https://act.mihoyo.com" : origin;
  if (!cookie.includes("=") || cookie.length > 16_384 || /[^\x20-\x7e]/u.test(cookie) ||
      [device.id, device.fp].some((value) => value && !/^[A-Za-z0-9_-]{1,128}$/u.test(value))) {
    throw new HoyoRequestError("invalid-input", $t("game-checkin.text_f4e5518f44"));
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = Array.from({ length: 6 }, () => randomAlphabet[randomInt(randomAlphabet.length)]).join("");
  const digest = createHash("md5").update(`salt=${webSalt}&t=${timestamp}&r=${nonce}`).digest("hex");
  const model = device.model && /^[\x20-\x7e]{1,128}$/u.test(device.model) ? device.model : "Android";
  const android = device.androidVersion && /^\d{1,2}(?:\.\d+){0,2}$/u.test(device.androidVersion) ? device.androidVersion : "12";
  const headers = new Headers({
    Accept: "application/json", "Content-Type": "application/json", Cookie: cookie, Origin: requestOrigin, Referer: `${requestOrigin}/`,
    "x-rpc-app_version": webVersion, "x-rpc-client_type": "5",
    "User-Agent": `Mozilla/5.0 (Linux; Android ${android}; ${model}) AppleWebKit/537.36 Mobile Safari/537.36 miHoYoBBS/${webVersion}`,
    DS: `${timestamp},${nonce},${digest}`,
  });
  if (source.game === "hyg") {
    headers.set("x-rpc-captcha_version", "v4");
    headers.set("x-rpc-gt_version", "v4");
  }
  if (route.signgame) headers.set("x-rpc-signgame", route.signgame);
  if (device.id) headers.set("x-rpc-device_id", device.id);
  if (device.id && device.fp) headers.set("x-rpc-device_fp", device.fp);
  return headers;
}

function checkResponseRole(data: Json, uid: string, region: string, route: SignRoute, allowEmptyRegion = false) {
  for (const key of ["uid", "game_uid", "role_id"]) {
    if (!Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (value !== uid && !(typeof value === "number" && Number.isSafeInteger(value) && String(value) === uid)) invalidResponse(route);
  }
  for (const key of ["region", "server"]) {
    if (Object.hasOwn(data, key) && data[key] !== region && !(allowEmptyRegion && data[key] === "")) invalidResponse(route);
  }
  if (Object.hasOwn(data, "game_biz") && data.game_biz !== route.biz) invalidResponse(route);
}

function checkDataRole(data: Json, uid: string, region: string, route: SignRoute, allowEmptyRegion = false) {
  checkResponseRole(data, uid, region, route, allowEmptyRegion);
  if (data.role != null) checkResponseRole(object(data.role) ?? invalidResponse(route), uid, region, route);
}

function invalidResponse(route: SignRoute, cause?: unknown): never {
  throw new HoyoRequestError("response", $t("game-checkin.text_e4f69cc76f", { "name": route.name }),
    undefined, undefined, cause === undefined ? undefined : { cause });
}

async function requestCheckin(source: CnGameCheckinSource, transport: HoyoTransport, action: "info" | "sign",
  { signal, proof }: GameCheckinSubmitOptions, verifyProfile?: () => Promise<void>) {
  const { route, uid, region } = requestRole(source);
  const url = new URL(`${route.endpoint}/${source.game === "gs" && action === "info" ? "hk4e/info" : action}`);
  const writing = action === "sign";
  const legacyLuna = source.game === "nxx" || source.game === "bh3" || source.game === "bh2";
  const headers = headersFor(source, route);
  if (proof) {
    if (legacyLuna) throw new HoyoRequestError("invalid-input", $t("game-checkin.text_a552ed7cd5", { "name": route.name }));
    if (!writing) throw new HoyoRequestError("invalid-input", $t("game-checkin.text_2d21f06659"));
    if (source.game === "hyg") {
      if (!("captchaVersion" in proof) || proof.captchaVersion !== 4 ||
          !proofField(proof.captchaId, 256) || !proofField(proof.lotNumber, 2048) ||
          !proofField(proof.captchaOutput, 2048) || !proofField(proof.passToken, 2048) ||
          !/^\d{1,32}$/u.test(proof.genTime)) {
        throw new HoyoRequestError("invalid-input", $t("game-checkin.text_2d21f06659"));
      }
      headers.set("x-rpc-lot_number", proof.lotNumber);
      headers.set("x-rpc-captcha_output", proof.captchaOutput);
      headers.set("x-rpc-pass_token", proof.passToken);
      headers.set("x-rpc-gen_time", proof.genTime);
    } else {
      if (!("validate" in proof) || !proofField(proof.challenge, 1024) || !proofField(proof.validate, 2048) ||
          proof.seccode !== `${proof.validate}|jordan`) {
        throw new HoyoRequestError("invalid-input", $t("game-checkin.text_2d21f06659"));
      }
      headers.set("x-rpc-challenge", proof.challenge);
      headers.set("x-rpc-validate", proof.validate);
      headers.set("x-rpc-seccode", proof.seccode);
    }
  }
  async function guard() {
    if (signal?.aborted) throw new HoyoRequestError("transport", $t("game-checkin.text_68aa39d9ad", { "name": route.name }));
    await verifyProfile?.();
    if (signal?.aborted) throw new HoyoRequestError("transport", $t("game-checkin.text_68aa39d9ad", { "name": route.name }));
  }
  await guard();
  let activity: string;
  try {
    activity = "activity" in route ? route.activity : await readPlanetSignActivity(transport, signal);
  } catch (cause) {
    await guard();
    invalidResponse(route, cause);
  }
  if (!("activity" in route)) await guard();
  const identity = { act_id: activity, uid, region };
  const params = { ...identity, lang: "zh-cn" };
  if (!writing) url.search = new URLSearchParams(params).toString();
  else if (source.game === "hyg") url.searchParams.set("lang", "zh-cn");
  const timeout = AbortSignal.timeout(15_000);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let response: Response;
  try {
    response = await transport(url, {
      method: writing ? "POST" : "GET", headers, body: writing ? JSON.stringify(legacyLuna || source.game === "hyg" ? identity : params) : undefined,
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: deadline, keepalive: false,
    });
  } catch {
    await guard();
    throw new HoyoRequestError("transport", writing ? $t("game-checkin.text_e4e94cc9b7", { "name": route.name }) : $t("game-checkin.text_06f1fca3ad", { "name": route.name }));
  }
  const status = response.status;
  const code = response.ok ? "api" : "http";
  const subject = $t("game-checkin.text_2375fa68e4", { "name": route.name });
  const challenge = response.headers.get("x-rpc-aigis")?.trim();
  if (response.redirected || status === 429 || (!response.ok && status !== 401)) {
    void response.body?.cancel().catch(() => undefined);
    await guard();
    if (status === 429) throw new GameRecordRequestError(subject, "rate-limited", "http", status);
    if (challenge && challenge !== "{}") throw new GameRecordRequestError(subject, "risk", code, status);
    throw new HoyoRequestError("http", $t("game-checkin.text_3d0f75c29c", { "subject": subject }), status);
  }
  const payload = await readGameRecordPayload(response, 128 * 1024, deadline);
  await guard();
  const retcode = whole(payload?.retcode);
  const data = object(payload?.data);
  const message = typeof payload?.message === "string" ? payload.message : "";
  const nestedRisk = data?.gt_result == null ? undefined : object(data.gt_result);
  if (retcode === 0 && data?.gt_result != null && !nestedRisk) invalidResponse(route);
  const inlineRisk = retcode === 0 && (riskFlag(data, route) || riskFlag(nestedRisk, route));
  if (writing && !legacyLuna && !proof && response.ok && (inlineRisk || retcode === 1034 || retcode === 10035)) {
    const inline = source.game === "hyg" ? getPlanetInlineChallenge(nestedRisk ?? data) : getInlineChallenge(nestedRisk ?? data);
    if (inline && data) {
      checkDataRole(data, uid, region, route);
      throw new GameCheckinChallengeError(subject, status, inline);
    }
  }
  if (retcode === 10041) throw new GameRecordRequestError(subject, "account", code, status, retcode);
  if ((challenge && challenge !== "{}") || retcode === 1034 || retcode === 10035 || /验证码|captcha|geetest|风控/iu.test(message) || inlineRisk) {
    throw new GameRecordRequestError(subject, "risk", code, status, retcode);
  }
  if (/频繁|too frequent|rate limit/iu.test(message)) {
    throw new GameRecordRequestError(subject, "rate-limited", code, status, retcode);
  }
  if (retcode === -100) throw new GameRecordRequestError(subject, "expired", code, status, retcode);
  if (status === 401) throw new HoyoRequestError("http", $t("game-checkin.text_e9d7dda1a2", { "subject": subject }), status, retcode);
  if (retcode === undefined || deadline.aborted) invalidResponse(route);
  if (writing && retcode === -5003) {
    if (legacyLuna && source.game !== "nxx" && payload?.data != null && !data) invalidResponse(route);
    if (legacyLuna && data) checkDataRole(data, uid, region, route);
    return { route, already: true as const };
  }
  if (retcode !== 0) throw new HoyoRequestError("api", $t("game-checkin.text_e9d7dda1a2", { "subject": subject }), status, retcode);
  if (!data) invalidResponse(route);
  if (data) {
    // BH3 Luna info can return the account-level bb01 marker even after a
    // successful android01 sign. Treat this unscoped marker as metadata.
    // Explicit identity fields and nested roles still undergo the usual checks.
    const activityRegion = source.game === "bh3" && !writing && data.region === "bb01" &&
      !["uid", "game_uid", "role_id", "game_biz", "server"].some(key => Object.hasOwn(data, key));
    if (activityRegion) {
      const { region: _activityRegion, ...status } = data;
      checkDataRole(status, uid, region, route, true);
    } else checkDataRole(data, uid, region, route, !writing);
  }
  return { route, data };
}

export async function readCnGameCheckinInfo(source: CnGameCheckinSource, transport: HoyoTransport,
  options: GameCheckinOptions = {}, verifyProfile?: () => Promise<void>): Promise<CnGameCheckinInfo> {
  const { route, data } = await requestCheckin(source, transport, "info", options, verifyProfile);
  if (!data || ![true, false, 0, 1].includes(data.is_sign as boolean | number) ||
      (data.first_bind !== undefined && typeof data.first_bind !== "boolean")) invalidResponse(route);
  const totalSignDays = whole(data.total_sign_day);
  if (data.total_sign_day !== undefined && (totalSignDays === undefined || totalSignDays < 0 || totalSignDays > 31)) invalidResponse(route);
  return { signed: data.is_sign === true || data.is_sign === 1, firstBind: data.first_bind === true,
    ...(totalSignDays !== undefined && { totalSignDays }) };
}

/** A POST acknowledgment is only evidence to proceed to the independent status check. */
export async function submitCnGameCheckin(source: CnGameCheckinSource, transport: HoyoTransport,
  options: GameCheckinSubmitOptions = {}, verifyProfile?: () => Promise<void>) {
  const result = await requestCheckin(source, transport, "sign", options, verifyProfile);
  return result.already ? "already" as const : "accepted" as const;
}
