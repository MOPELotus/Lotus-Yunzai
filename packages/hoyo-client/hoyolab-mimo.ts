import type { ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { readGameRecordPayload } from "./game-record.ts";

const serversEndpoint = "https://api-account-os.hoyolab.com/account/binding/api/getAllRegions";
const rolesEndpoint = "https://api-account-os.hoyolab.com/binding/api/getUserGameRolesByLtoken";
const mimoEndpoint = "https://sg-public-api.hoyolab.com/event/e2023mimotravel/qiuqiu/";
const regions = new Set(["os_usa", "os_euro", "os_asia", "os_cht"]);
const uidPattern = /^[1-9]\d{8,9}$/u;

export class HoYoLabMimoError extends Error {
  constructor(readonly reason: "account" | "input" | "response" | "expired" | "risk" | "api" | "transport" | "changed" | "unknown",
    readonly retcode?: number) { super(`hoyolab-mimo:${reason}`); }
}

export interface HoYoLabMimoServer { readonly region: string; readonly name: string }
export interface HoYoLabMimoRole {
  readonly uid: string; readonly region: string; readonly nickname: string;
}
export interface HoYoLabMimoState {
  readonly versionId: number;
  readonly boundUid?: string;
  readonly boundRegion?: string;
}
export interface HoYoLabMimoOptions {
  readonly signal?: AbortSignal;
  readonly verifyProfile?: () => Promise<void>;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value);
}

function activityAccount(source: ProfileRequestContext) {
  const os = source.international;
  if (source.game !== "gs" || source.role.gameBiz !== "hk4e_global" || !regions.has(source.role.region) ||
      !uidPattern.test(source.role.uid) || !os || !/^[1-9]\d{0,19}$/u.test(os.accountId) ||
      !/^[A-Za-z_-]{1,32}$/u.test(os.language) || !os.cookie || os.cookie.length > 16_384 || /[^\x20-\x7e]/u.test(os.cookie)) {
    throw new HoYoLabMimoError("account");
  }
  const fields = new Map<string, string>();
  for (const item of os.cookie.split(";")) {
    if (!item.trim()) continue;
    const at = item.indexOf("=");
    const name = item.slice(0, at).trim(), value = item.slice(at + 1).trim();
    if (at < 1 || fields.has(name)) throw new HoYoLabMimoError("account");
    fields.set(name, value);
  }
  const modern = fields.has("ltoken_v2");
  const idKey = modern ? "ltuid_v2" : "ltuid", tokenKey = modern ? "ltoken_v2" : "ltoken";
  const token = fields.get(tokenKey), mid = fields.get("ltmid_v2");
  if (fields.get(idKey) !== os.accountId || !token || !/^[A-Za-z0-9._~+/%=-]{1,4096}$/u.test(token) ||
      fields.has(modern ? "ltoken" : "ltoken_v2") || !modern && token.startsWith("v2_") ||
      modern && (!mid || !/^[A-Za-z0-9_-]{1,128}$/u.test(mid)) ||
      ["ltuid", "ltuid_v2", "account_id", "account_id_v2", "stuid"].some(key => fields.has(key) && fields.get(key) !== os.accountId)) {
    throw new HoYoLabMimoError("account");
  }
  return { cookie: `${idKey}=${os.accountId}; ${tokenKey}=${token}${modern ? `; ltmid_v2=${mid}` : ""}`, language: os.language };
}

async function request(endpoint: URL, transport: HoyoTransport, options: HoYoLabMimoOptions,
  auth?: ReturnType<typeof activityAccount>, body?: Record<string, unknown>) {
  const deadline = AbortSignal.any([AbortSignal.timeout(12_000), ...(options.signal ? [options.signal] : [])]);
  async function guard() {
    deadline.throwIfAborted();
    await options.verifyProfile?.();
    deadline.throwIfAborted();
  }
  await guard();
  let response: Response;
  try {
    response = await transport(endpoint, {
      method: body ? "POST" : "GET", ...(body && { body: JSON.stringify(body) }),
      headers: { Accept: "application/json", ...(auth && { Cookie: auth.cookie,
        "x-rpc-language": auth.language, Origin: "https://act.hoyolab.com", Referer: "https://act.hoyolab.com/" }),
        ...(body && { "Content-Type": "application/json" }) },
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", proxy: false, signal: deadline,
      ...(body && { readRetry: false }), readRetryGuard: guard,
    });
  } catch {
    options.signal?.throwIfAborted();
    throw new HoYoLabMimoError(body ? "unknown" : "transport");
  }
  const challenge = response.headers.get("x-rpc-aigis");
  if (response.redirected || response.url && response.url !== endpoint.href || response.status !== 200 ||
      challenge && challenge !== "{}") {
    void response.body?.cancel().catch(() => undefined);
    await guard();
    throw new HoYoLabMimoError(challenge && challenge !== "{}" ? "risk" : body ? "unknown" : "transport");
  }
  let payload: Awaited<ReturnType<typeof readGameRecordPayload>>;
  try {
    payload = await readGameRecordPayload(response, 256 * 1024, deadline);
    await guard();
  } catch (error) {
    options.signal?.throwIfAborted();
    if (body) throw new HoYoLabMimoError("unknown");
    throw error;
  }
  const retcode = payload?.retcode;
  if (typeof retcode !== "number" || !Number.isSafeInteger(retcode)) throw new HoYoLabMimoError(body ? "unknown" : "response");
  if (retcode !== 0) {
    throw new HoYoLabMimoError([-100, 10001, 10103].includes(retcode) ? "expired" :
      [1034, 10035].includes(retcode) ? "risk" : "api", retcode);
  }
  const data = object(payload?.data);
  if (!data) throw new HoYoLabMimoError(body ? "unknown" : "response");
  return data;
}

/** Public server metadata; no account credential is sent. */
export async function readHoYoLabGenshinServers(transport: HoyoTransport = fetch, options: HoYoLabMimoOptions = {}) {
  const endpoint = new URL(serversEndpoint);
  endpoint.search = new URLSearchParams({ game_biz: "hk4e_global" }).toString();
  const { list } = await request(endpoint, transport, options);
  if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw new HoYoLabMimoError("response");
  const found = new Map<string, HoYoLabMimoServer>();
  for (const raw of list) {
    const row = object(raw);
    if (!row || typeof row.region !== "string" || !regions.has(row.region) || !text(row.name, 80) || found.has(row.region)) {
      throw new HoYoLabMimoError("response");
    }
    found.set(row.region, { region: row.region, name: row.name });
  }
  return [...found.values()];
}

export async function readHoYoLabGenshinMimo(source: ProfileRequestContext, transport: HoyoTransport = fetch,
  options: HoYoLabMimoOptions = {}): Promise<HoYoLabMimoState> {
  const auth = activityAccount(source), endpoint = new URL("index", mimoEndpoint);
  endpoint.search = new URLSearchParams({ game_id: "2", lang: auth.language }).toString();
  const { act_list } = await request(endpoint, transport, options, auth);
  if (!Array.isArray(act_list) || !act_list.length || act_list.length > 32) throw new HoYoLabMimoError("response");
  const row = object(act_list[0]), info = object(row?.act_info);
  if (!row || !info) throw new HoYoLabMimoError("response");
  const entry = { ...row, ...info }, versionId = entry.version_id;
  if (typeof versionId !== "number" || !Number.isSafeInteger(versionId) || versionId < 1) throw new HoYoLabMimoError("response");
  if (entry.uid === "0" && entry.region === "") return { versionId };
  if (typeof entry.uid !== "string" || !uidPattern.test(entry.uid) || typeof entry.region !== "string" || !regions.has(entry.region)) {
    throw new HoYoLabMimoError("response");
  }
  return { versionId, boundUid: entry.uid, boundRegion: entry.region };
}

export async function readHoYoLabGenshinServerAccount(source: ProfileRequestContext, region: string,
  transport: HoyoTransport = fetch, options: HoYoLabMimoOptions = {}): Promise<HoYoLabMimoRole | undefined> {
  const auth = activityAccount(source);
  if (!regions.has(region)) throw new HoYoLabMimoError("input");
  const endpoint = new URL(rolesEndpoint);
  endpoint.search = new URLSearchParams({ game_biz: "hk4e_global", region }).toString();
  const { list } = await request(endpoint, transport, options, auth);
  if (!Array.isArray(list) || list.length > 1) throw new HoYoLabMimoError("response");
  if (!list.length) return;
  const row = object(list[0]);
  if (!row || row.game_biz !== "hk4e_global" || row.region !== region ||
      typeof row.game_uid !== "string" || !uidPattern.test(row.game_uid) || !text(row.nickname, 80)) {
    throw new HoYoLabMimoError("response");
  }
  return { uid: row.game_uid, region, nickname: row.nickname };
}

/** Requires an explicit confirmation in the game module. Never retries a binding write. */
export async function bindHoYoLabGenshinMimo(source: ProfileRequestContext,
  expected: { readonly role: HoYoLabMimoRole; readonly state: HoYoLabMimoState }, transport: HoyoTransport = fetch,
  options: HoYoLabMimoOptions = {}): Promise<void> {
  const auth = activityAccount(source);
  if (typeof options.verifyProfile !== "function" || !expected || !expected.role || !regions.has(expected.role.region) || !uidPattern.test(expected.role.uid) ||
      !Number.isSafeInteger(expected.state?.versionId) || expected.state.versionId < 1 || expected.state.boundUid) {
    throw new HoYoLabMimoError("input");
  }
  const role = await readHoYoLabGenshinServerAccount(source, expected.role.region, transport, options);
  const state = await readHoYoLabGenshinMimo(source, transport, options);
  if (!role || role.uid !== expected.role.uid || role.region !== expected.role.region ||
      state.versionId !== expected.state.versionId || state.boundUid !== expected.state.boundUid ||
      state.boundRegion !== expected.state.boundRegion) throw new HoYoLabMimoError("changed");
  const endpoint = new URL("bind_game_info", mimoEndpoint);
  endpoint.search = new URLSearchParams({ lang: auth.language }).toString();
  await request(endpoint, transport, options, auth, {
    uid: role.uid, region: role.region, game_id: 2, version_id: state.versionId,
  });
}
