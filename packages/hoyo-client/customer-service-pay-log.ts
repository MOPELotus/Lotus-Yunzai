import { setTimeout as wait } from "node:timers/promises";
import type { ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { gachaAuthHeaders, gachaStokenCookie } from "./gacha-auth-request.ts";
import { readGameRecordPayload } from "./game-record.ts";
import { readHoYoLabAuthKey } from "./hoyolab-authkey.ts";

export type CustomerServicePayGame = "gs" | "sr" | "zzz";
export type CustomerServicePayKind = "income" | "pass" | "gift";
export interface CustomerServicePayRole {
  readonly game: CustomerServicePayGame;
  readonly uid: string;
  readonly region: string;
  readonly gameBiz: string;
}
export interface CustomerServicePayRow {
  readonly key: string;
  readonly kind: CustomerServicePayKind;
  readonly time: string;
  readonly label: string;
  readonly amount: number;
}
export interface CustomerServicePayLog extends CustomerServicePayRole {
  readonly version: 2;
  readonly updated: number;
  readonly rows: readonly CustomerServicePayRow[];
}
export class CustomerServicePayLogError extends Error {
  constructor(readonly reason: "invalid" | "expired" | "wrong-role" | "incomplete") { super(`customer-service-pay-log:${reason}`); }
}

const definitions = {
  gs: { biz: "hk4e", path: "hk4e_self_help_query/User", info: "GetUserInfo", income: "GetCrystalLog", pass: "GetBattlePath",
    cn: /^cn_(?:gf01|qd01)$/u, os: /^os_(?:usa|euro|asia|cht)$/u },
  sr: { biz: "hkrpg", path: "hkrpg_self_help_inquiry", info: "UserInfo/GetUserInfo", income: "Dreams/GetList", pass: "BattleBass/GetList",
    cn: /^prod_(?:gf|qd)_cn$/u, os: /^prod_official_(?:usa|eur|asia|cht)$/u },
  zzz: { biz: "nap", path: "nap_self_help_query", info: "UserInfo/GetUserInfo", income: "Coin/GetList", pass: "Coin/GetList",
    cn: /^prod_(?:gf|qd)_cn$/u, os: /^prod_gf_(?:us|eu|jp|sg)$/u },
} as const;
const linkHosts = new Map([
  ["user.mihoyo.com", false], ["webstatic.mihoyo.com", false], ["act.mihoyo.com", false],
  ["user.hoyoverse.com", true], ["cs.hoyoverse.com", true], ["webstatic-sea.hoyoverse.com", true], ["act.hoyolab.com", true],
]);
const pageNames = /user-game-search|self-help-query|bill-record-user|customer-claim|player-log/iu;
const validAuth = (value: unknown): value is string => typeof value === "string" && /^[\x21-\x7e]{1,4096}$/u.test(value);
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function fail(reason: ConstructorParameters<typeof CustomerServicePayLogError>[0]): never { throw new CustomerServicePayLogError(reason); }

export function customerServicePayRole(source: { readonly game: CustomerServicePayGame; readonly role: Omit<CustomerServicePayRole, "game"> }): CustomerServicePayRole {
  const { game, role: { uid, region, gameBiz } } = source;
  if (!Object.hasOwn(definitions, game)) fail("invalid");
  const definition = definitions[game];
  const overseas = gameBiz === `${definition.biz}_global`;
  if (!/^[1-9]\d{7,9}$/u.test(uid) || (gameBiz !== `${definition.biz}_cn` && !overseas) ||
      !(overseas ? definition.os : definition.cn).test(region)) fail("invalid");
  return { game, uid, region, gameBiz };
}

/** Extract an authorization only. The supplied URL is never fetched. */
export function parseCustomerServicePayLink(message: string) {
  if (message.length > 12_000) return;
  const url = URL.parse(message.trim());
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || !linkHosts.has(url.hostname) ||
      (!["user.mihoyo.com", "user.hoyoverse.com"].includes(url.hostname) && !pageNames.test(url.pathname + url.hash.split("?", 1)[0]))) return;
  const fragment = new URLSearchParams(url.hash.split("?", 2)[1] ?? "");
  const all = (key: string) => [...url.searchParams.getAll(key), ...fragment.getAll(key)];
  const keys = all("authkey"), apps = all("auth_appid"), businesses = all("game_biz");
  if (keys.length !== 1 || !validAuth(keys[0]) || apps.some(value => value !== "csc") || businesses.length > 1) return;
  const overseas = linkHosts.get(url.hostname)!;
  const hinted = /hkrpg/iu.test(url.pathname) ? "sr" : /nap[-_]/iu.test(url.pathname) ? "zzz" : /hk4e|\/ys\//iu.test(url.pathname) ? "gs" : undefined;
  const game = businesses.length ? (Object.keys(definitions) as CustomerServicePayGame[])
    .find(key => businesses[0] === `${definitions[key].biz}_${overseas ? "global" : "cn"}`) : hinted ?? (!overseas ? "gs" : undefined);
  if (!game || hinted && hinted !== game) return;
  return { game, gameBiz: `${definitions[game].biz}_${overseas ? "global" : "cn"}`, authkey: keys[0] };
}

/** Obtain the existing official csc authorization with the caller's bound login. */
export async function readCustomerServicePayAuthorization(source: ProfileRequestContext, transport: HoyoTransport,
  { signal }: { readonly signal?: AbortSignal } = {}, verifyProfile?: () => Promise<void>) {
  const role = customerServicePayRole(source);
  if (source.international) return readHoYoLabAuthKey(source, transport, { signal, authApp: "csc" }, verifyProfile);
  if (role.gameBiz.endsWith("_global")) fail("invalid");
  const cookie = gachaStokenCookie(source, "csc");
  const headers = gachaAuthHeaders(cookie, source);
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  const guard = async () => { deadline.throwIfAborted(); await verifyProfile?.(); deadline.throwIfAborted(); };
  await guard();
  const endpoint = new URL("https://api-takumi.mihoyo.com/binding/api/genAuthKey");
  let response: Response;
  try {
    response = await transport(endpoint, { method: "POST", redirect: "error", credentials: "omit", proxy: false, signal: deadline,
      headers, body: JSON.stringify({ auth_appid: "csc", game_biz: role.gameBiz, game_uid: role.uid, region: role.region }) });
  } catch { deadline.throwIfAborted(); fail("incomplete"); }
  if (!response.ok || response.redirected || response.url && response.url !== endpoint.href) { await response.body?.cancel(); fail("incomplete"); }
  const payload = await readGameRecordPayload(response, 32_768, deadline);
  await guard();
  if ([-100, -101, 10001].includes(Number(payload?.retcode))) fail("expired");
  const data = object(payload?.data);
  if (![0, "0"].includes(payload?.retcode as number | string) || !data) fail("incomplete");
  let authkey: unknown = data.authkey;
  try { if (typeof authkey === "string") authkey = decodeURIComponent(authkey); } catch { fail("incomplete"); }
  if (!validAuth(authkey) || data.authkey_ver !== undefined && ![1, "1"].includes(data.authkey_ver as number | string) ||
      data.sign_type !== undefined && ![2, "2"].includes(data.sign_type as number | string) ||
      ["game_uid", "uid"].some(key => data[key] !== undefined && String(data[key]) !== role.uid) ||
      data.region !== undefined && data.region !== role.region || data.game_biz !== undefined && data.game_biz !== role.gameBiz) fail("wrong-role");
  return { uid: role.uid, region: role.region, gameBiz: role.gameBiz, authkey };
}

function endpoint(role: CustomerServicePayRole, kind: "info" | CustomerServicePayKind, authkey: string, cursor = "") {
  const definition = definitions[role.game], overseas = role.gameBiz.endsWith("_global");
  let host = `public-operation-${definition.biz}${overseas ? "-sg.hoyoverse.com" : ".mihoyo.com"}`;
  if (role.game === "gs" && !overseas && kind !== "pass") host = "hk4e-api.mihoyo.com";
  if (role.game === "sr" && !overseas && kind === "info") host = "api-takumi.mihoyo.com";
  const page = kind === "gift" ? "Coin/GetList" : definition[kind];
  const url = new URL(`https://${host}/common/${definition.path}/${page}`);
  url.search = new URLSearchParams({ sign_type: "2", authkey_ver: "1", auth_appid: "csc", game_biz: role.gameBiz,
    lang: "zh-cn", app_client: "bbs", bbs_game_role_required: role.gameBiz, authkey,
    ...(role.game === "gs" && { selfquery_type: kind === "pass" ? "8" : "1" }),
    ...(kind !== "info" && { size: "20", end_id: cursor }),
    ...(kind === "income" && { add_type: "produce", ...(role.game === "sr" && { page_id: "4" }),
      ...(role.game === "zzz" && { source_point: "SvcCenterSelf" }) }),
    ...(role.game === "zzz" && kind !== "info" && { coin_type: { income: "monochrome_film", pass: "battle_pass", gift: "purchase_gift" }[kind] }),
  }).toString();
  return url;
}

export function isCustomerServicePayTime(value: unknown): value is string {
  if (typeof value !== "string" || !/^20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) [0-2]\d:[0-5]\d:[0-5]\d$/u.test(value)) return false;
  const time = Date.parse(value.replace(" ", "T") + "Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19).replace("T", " ") === value;
}

/** Read independently paged paid-currency, battle-pass and gift streams, after checking the role. */
export async function readCustomerServicePayLog(authkey: string, input: CustomerServicePayRole, transport: HoyoTransport,
  { signal, intervalMs = 500, maxPages = 500, now = Date.now }: { readonly signal?: AbortSignal; readonly intervalMs?: number; readonly maxPages?: number; readonly now?: () => number } = {},
  verifyProfile?: () => Promise<void>): Promise<CustomerServicePayLog> {
  const role = customerServicePayRole({ game: input.game, role: { ...input, region: input.region, gameBiz: input.gameBiz } });
  if (!validAuth(authkey) || !Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 10_000 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500) fail("invalid");
  const guard = async () => { signal?.throwIfAborted(); await verifyProfile?.(); signal?.throwIfAborted(); };
  async function request(kind: "info" | CustomerServicePayKind, cursor?: string) {
    await guard();
    const url = endpoint(role, kind, authkey, cursor);
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    let response: Response;
    try { response = await transport(url, { method: "GET", redirect: "error", credentials: "omit", proxy: false, signal: deadline,
      headers: { Accept: "application/json", Referer: role.gameBiz.endsWith("_global") ? "https://cs.hoyoverse.com/" : "https://webstatic.mihoyo.com/" } }); }
    catch { signal?.throwIfAborted(); fail("incomplete"); }
    if (!response.ok || response.redirected || response.url && response.url !== url.href) { await response.body?.cancel(); fail("incomplete"); }
    const payload = await readGameRecordPayload(response, 384 * 1024, deadline);
    await guard();
    const code = payload?.retcode;
    if ([-100, -101].includes(Number(code)) || /unknown auth appid/iu.test(String(payload?.message ?? ""))) fail("expired");
    const data = object(payload?.data);
    if (![0, "0"].includes(code as number | string) || !data) fail("incomplete");
    return data;
  }
  const account = await request("info");
  if (String(account.uid) !== role.uid || account.region !== undefined && account.region !== role.region ||
      account.game_biz !== undefined && account.game_biz !== role.gameBiz) fail("wrong-role");
  const rows = new Map<string, CustomerServicePayRow>();
  for (const kind of (role.game === "zzz" ? ["income", "pass", "gift"] : ["income", "pass"]) as CustomerServicePayKind[]) {
    let cursor = "", completed = false;
    for (let page = 0; page < maxPages; page++) {
      if (page && intervalMs) await wait(intervalMs, undefined, { signal });
      const data = await request(kind, cursor), list = data.list;
      if (!Array.isArray(list) || list.length > 20) fail("incomplete");
      let added = 0;
      for (const value of list) {
        const raw = object(value);
        if (!raw) fail("incomplete");
        if (raw.uid !== undefined && String(raw.uid) !== role.uid || raw.region !== undefined && raw.region !== role.region ||
            raw.game_biz !== undefined && raw.game_biz !== role.gameBiz) fail("wrong-role");
        const time = raw.datetime ?? raw.time;
        const id = raw.id === undefined || raw.id === null || kind !== "income" && [0, "0"].includes(raw.id as number | string) ? "" : String(raw.id);
        const amount = kind === "income" ? raw.add_num ?? raw.num : 0;
        const label = kind === "pass" ? raw.battle_path_type ?? raw.buy_play_name ?? raw.item_name :
          kind === "gift" ? raw.item_name : role.game === "gs" && raw.type === "购买空月祝福" ? raw.type : raw.reason ?? raw.action ?? raw.type;
        if (!isCustomerServicePayTime(time) || typeof raw.id === "number" && !Number.isSafeInteger(raw.id) ||
            id && !/^[1-9]\d{0,39}$/u.test(id) || !id && kind === "income" ||
            !/^[+-]?\d{1,12}$/u.test(String(amount)) || !Number.isSafeInteger(Number(amount)) ||
            label !== undefined && (typeof label !== "string" || label.length > 256 || /[\p{Cc}\p{Cf}]/u.test(label))) fail("incomplete");
        const entry = { key: `${kind}:${id || JSON.stringify([time, label ?? ""])}`, kind, time, label: String(label ?? ""), amount: Number(amount) };
        const previous = rows.get(entry.key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) fail("incomplete");
        if (!previous) added++;
        rows.set(entry.key, entry);
      }
      if (list.length < 20) { completed = true; break; }
      const next = String(object(list.at(-1))?.id ?? "");
      if (!next || next === cursor || !added || cursor && BigInt(next) >= BigInt(cursor)) fail("incomplete");
      cursor = next;
    }
    if (!completed) fail("incomplete");
  }
  await guard();
  return { version: 2, ...role, updated: now(), rows: [...rows.values()].sort((a, b) => a.time.localeCompare(b.time) || a.key.localeCompare(b.key)) };
}
