import type { ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { HoyoRequestError } from "./errors.ts";
import { readGameRecordPayload } from "./game-record.ts";

const origin = "https://sg-act-public-api.hoyolab.com";
const basePath = "/event/sol";
const activity = "e202102251931481";
const regions = ["os_usa", "os_euro", "os_asia", "os_cht"];
type Json = Record<string, unknown>;
type Reason = "invalid-input" | "transport" | "http" | "response" | "expired" | "risk" |
  "rate-limited" | "not-ready" | "already-attempted" | "busy";

export class HoYoLabResignCardError extends HoyoRequestError {
  constructor(readonly reason: Reason, status?: number, retcode?: number) {
    super(reason === "transport" || reason === "http" || reason === "response" ? reason :
      ["invalid-input", "not-ready", "already-attempted", "busy"].includes(reason) ? "invalid-input" : "api",
    `hoyolab-resign-${reason}`, status, retcode);
    this.name = "HoYoLabResignCardError";
  }
}

export interface HoYoLabResignCardInfo {
  readonly missedDays: number;
  readonly resignsToday: number;
  readonly resignsThisMonth: number;
  readonly dailyLimit: number;
  readonly monthlyLimit: number;
  readonly cards: number;
  readonly cost: number;
  readonly cardsThisMonth?: number;
  readonly signed?: boolean;
  readonly claimedRewards?: number;
  readonly canResign: boolean;
}

export interface HoYoLabResignCardTask {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly type: string;
  readonly jumpUrl?: string;
  readonly current?: number;
  readonly total?: number;
}

function fail(reason: Reason, status?: number, retcode?: number): never {
  throw new HoYoLabResignCardError(reason, status, retcode);
}

function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("response");
  return value as Json;
}

function count(value: unknown, max = 1_000_000): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) fail("response");
  return value;
}

function parseInfo(data: Json): HoYoLabResignCardInfo {
  const missedDays = count(data.sign_cnt_missed, 31);
  const resignsToday = count(data.resign_cnt_daily, 31);
  const resignsThisMonth = count(data.resign_cnt_monthly, 31);
  const dailyLimit = count(data.resign_limit_daily, 31);
  const monthlyLimit = count(data.resign_limit_monthly, 31);
  const cards = count(data.quality_cnt);
  const cost = data.cost === undefined ? 1 : count(data.cost);
  if (cost < 1 || resignsToday > resignsThisMonth || resignsToday > dailyLimit || resignsThisMonth > monthlyLimit ||
      (data.signed !== undefined && typeof data.signed !== "boolean")) fail("response");
  return Object.freeze({ missedDays, resignsToday, resignsThisMonth, dailyLimit, monthlyLimit, cards, cost,
    ...(data.month_quality_cnt !== undefined && { cardsThisMonth: count(data.month_quality_cnt) }),
    ...(data.signed !== undefined && { signed: data.signed as boolean }),
    ...(data.sign_cnt !== undefined && { claimedRewards: count(data.sign_cnt, 31) }),
    canResign: missedDays > 0 && cards >= cost && resignsToday < dailyLimit && resignsThisMonth < monthlyLimit });
}

function parseTasks(data: Json): readonly HoYoLabResignCardTask[] {
  if (!Array.isArray(data.list) || data.list.length > 64) fail("response");
  const seen = new Set<number>();
  const tasks: HoYoLabResignCardTask[] = [];
  for (const value of data.list) {
    const row = object(value);
    // The official page omits unnamed task placeholders from its task list.
    if (row.name === undefined || row.name === null || row.name === "") continue;
    const id = count(row.id, 2_147_483_647);
    if (!id || seen.has(id) || typeof row.name !== "string" || row.name.length > 1_000 ||
        typeof row.status !== "string" || !/^[A-Za-z0-9_]{1,64}$/u.test(row.status) ||
        typeof row.type !== "string" || !/^[A-Za-z0-9_]{1,64}$/u.test(row.type) ||
        (row.jump_url !== undefined && (typeof row.jump_url !== "string" || row.jump_url.length > 4_096 ||
          /[\r\n\0]/u.test(row.jump_url)))) fail("response");
    seen.add(id);
    tasks.push(Object.freeze({ id, name: row.name, status: row.status, type: row.type,
      ...(row.jump_url !== undefined && { jumpUrl: row.jump_url as string }),
      ...(row.current !== undefined && { current: count(row.current) }),
      ...(row.total !== undefined && { total: count(row.total) }) }));
  }
  return Object.freeze(tasks);
}

function credentials(source: ProfileRequestContext) {
  const os = source?.international;
  if (source?.game !== "gs" || source.role?.gameBiz !== "hk4e_global" ||
      !/^[1-9]\d{8,9}$/u.test(source.role.uid) || !regions.includes(source.role.region) || !os ||
      !/^[1-9]\d{0,19}$/u.test(os.accountId) || !["SG", "US", "EU"].includes(os.realm)) fail("invalid-input");
  if (typeof os.language !== "string") fail("invalid-input");
  const language = os.language.toLowerCase().replaceAll("_", "-");
  if (!/^[a-z]{2}-[a-z]{2}$/u.test(language)) fail("invalid-input");
  const passport = /^(?:account_id=([1-9]\d{0,19}); cookie_token=([A-Za-z0-9._~+/%=-]{1,4096})|account_id_v2=([1-9]\d{0,19}); cookie_token_v2=[A-Za-z0-9._~+/%=-]{1,4096}; account_mid_v2=([A-Za-z0-9_-]{1,128}))$/u.exec(os.passportCookie);
  const active = /^(?:ltuid=([1-9]\d{0,19}); ltoken=([A-Za-z0-9._~+/%=-]{1,4096})|ltuid_v2=([1-9]\d{0,19}); ltoken_v2=[A-Za-z0-9._~+/%=-]{1,4096}; ltmid_v2=([A-Za-z0-9_-]{1,128}))$/u.exec(os.cookie);
  if (!passport || !active || (passport[1] ?? passport[3]) !== os.accountId ||
      (active[1] ?? active[3]) !== os.accountId || passport[2]?.toLowerCase().startsWith("v2_") || active[2]?.toLowerCase().startsWith("v2_") ||
      (passport[4] !== undefined && active[4] !== undefined && passport[4] !== active[4])) fail("invalid-input");
  return { cookie: os.passportCookie, activeCookie: os.cookie, accountId: os.accountId, realm: os.realm,
    mid: passport[4] ?? active[4], language, revision: source.revision,
    qq: source.qq, profileId: source.profileId, uid: source.role.uid, region: source.role.region };
}

/** Genshin's current official make-up activity is account scoped; no selected UID is sent. */
export function openHoYoLabGenshinResignCards(source: ProfileRequestContext, transport: HoyoTransport, options: {
  readonly signal?: AbortSignal;
  readonly verifyProfile: () => Promise<void>;
}) {
  const auth = credentials(source);
  if (typeof options?.verifyProfile !== "function") fail("invalid-input");
  let latestInfo: HoYoLabResignCardInfo | undefined;
  let latestTasks: readonly HoYoLabResignCardTask[] | undefined;
  let infoGeneration = 0;
  let tasksGeneration = 0;
  let writing = false;
  let resignAttempted = false;
  const claimed = new Set<number>();

  function current() {
    const now = credentials(source);
    if (Object.keys(auth).some(key => now[key as keyof typeof now] !== auth[key as keyof typeof auth])) {
      throw new HoyoRequestError("profile-changed", "hoyolab-resign-profile-changed");
    }
  }

  function checkIdentity(data: Json) {
    const rows = data.user_info === undefined ? [data] : [data, object(data.user_info)];
    for (const row of rows) {
      for (const key of ["aid", "account_id", "account_id_v2", "ltuid", "ltuid_v2"]) {
        if (Object.hasOwn(row, key) && ((typeof row[key] !== "string" &&
            !(typeof row[key] === "number" && Number.isSafeInteger(row[key]))) ||
            String(row[key]) !== auth.accountId)) fail("response");
      }
      for (const key of ["mid", "account_mid_v2", "ltmid_v2"]) {
        if (Object.hasOwn(row, key) && (typeof row[key] !== "string" || row[key] !== auth.mid)) fail("response");
      }
      if (Object.hasOwn(row, "ma_passport_region") && row.ma_passport_region !== auth.realm) fail("response");
      if (Object.hasOwn(row, "game_biz") && row.game_biz !== "hk4e_global") fail("response");
    }
  }

  async function request(path: "/resign_info" | "/task/list" | "/task/award" | "/resign", id?: number) {
    const post = path === "/task/award" || path === "/resign";
    const url = new URL(basePath + path, origin);
    const body = { act_id: activity, lang: auth.language, ...(id !== undefined && { id }) };
    url.search = new URLSearchParams(post ? { lang: auth.language } : { act_id: activity, lang: auth.language }).toString();
    const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])]);
    async function guard() {
      if (deadline.aborted) fail("transport");
      current();
      await options.verifyProfile();
      if (deadline.aborted) fail("transport");
      current();
    }
    await guard();
    let response: Response;
    try {
      response = await transport(url, { method: post ? "POST" : "GET", credentials: "omit", redirect: "error",
        referrerPolicy: "no-referrer", signal: deadline, ...(post && { body: JSON.stringify(body), readRetry: false }),
        readRetryGuard: guard, headers: { Accept: "application/json", Cookie: auth.cookie,
          Origin: "https://act.hoyolab.com", Referer: "https://act.hoyolab.com/", "x-rpc-signgame": "hk4e",
          ...(post && { "Content-Type": "application/json" }) } });
    } catch {
      await guard();
      fail("transport");
    }
    if (response.redirected || response.url && response.url !== url.href || response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      await guard();
      fail(response.status === 429 ? "rate-limited" : "http", response.status);
    }
    const challenge = response.headers.get("x-rpc-aigis")?.trim();
    if (challenge && challenge !== "{}") {
      void response.body?.cancel().catch(() => undefined);
      await guard();
      fail("risk", response.status);
    }
    let payload: Json | undefined;
    try { payload = await readGameRecordPayload(response, 128 * 1024, deadline); }
    catch { await guard(); fail("response", response.status); }
    await guard();
    const code = payload?.retcode;
    if (typeof code !== "number" || !Number.isSafeInteger(code)) fail("response", response.status);
    const message = typeof payload?.message === "string" ? payload.message : "";
    if (/频繁|rate.?limit|too frequently/iu.test(message)) fail("rate-limited", response.status, code);
    if ([1034, 10035, 10041].includes(code) || /验证码|captcha|geetest|challenge|风控/iu.test(message)) fail("risk", response.status, code);
    if (code === -100) fail("expired", response.status, code);
    if (code !== 0) throw new HoyoRequestError("api", "hoyolab-resign-api", response.status, code);
    const data = object(payload?.data);
    checkIdentity(data);
    const risk = data.gt_result === undefined ? undefined : object(data.gt_result);
    const riskFlags = [data.is_risk, risk?.is_risk];
    if (riskFlags.some(flag => flag !== undefined && ![true, false, 0, 1].includes(flag as boolean | number))) fail("response", response.status);
    if (riskFlags.some(flag => flag === true || flag === 1)) {
      fail("risk", response.status, code);
    }
    return data;
  }

  return {
    scope: "account" as const,
    accountId: auth.accountId,
    revision: auth.revision,
    async readInfo() {
      if (writing) fail("busy");
      const generation = ++infoGeneration;
      latestInfo = undefined;
      const info = parseInfo(await request("/resign_info"));
      if (generation === infoGeneration) latestInfo = info;
      return info;
    },
    async readTasks() {
      if (writing) fail("busy");
      const generation = ++tasksGeneration;
      latestTasks = undefined;
      const tasks = parseTasks(await request("/task/list"));
      if (generation === tasksGeneration) latestTasks = tasks;
      return tasks;
    },
    async claimTask(id: number, confirmation: { readonly confirm: true }) {
      if (confirmation?.confirm !== true || !Number.isSafeInteger(id) || id < 1) fail("invalid-input");
      if (writing) fail("busy");
      if (claimed.has(id)) fail("already-attempted");
      if (!latestTasks?.some(task => task.id === id && task.status === "TT_Done")) fail("not-ready");
      claimed.add(id);
      writing = true;
      latestTasks = undefined;
      latestInfo = undefined;
      ++tasksGeneration;
      ++infoGeneration;
      try { await request("/task/award", id); return "accepted" as const; }
      finally { writing = false; }
    },
    async resign(confirmation: { readonly confirm: true }) {
      if (confirmation?.confirm !== true) fail("invalid-input");
      if (writing) fail("busy");
      if (resignAttempted) fail("already-attempted");
      if (!latestInfo?.canResign) fail("not-ready");
      resignAttempted = true;
      writing = true;
      latestInfo = undefined;
      latestTasks = undefined;
      ++infoGeneration;
      ++tasksGeneration;
      try { await request("/resign"); return "accepted" as const; }
      finally { writing = false; }
    },
  };
}
