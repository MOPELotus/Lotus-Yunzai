import { withCaptchaInteraction } from "../packages/hoyo-client/captcha.ts";
import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { isInternalAddress } from "./network-access.ts";
import { renderSiteIcpFooter } from "./web-icp.ts";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_PROFILE_ID, ProfileError, profileGames, type Game } from "@lotus-yunzai/account";
import { bbsCheckinForums } from "@lotus-yunzai/hoyo-client";
import { MiyousheExchangeError } from "@lotus-yunzai/hoyo-client/miyoushe-exchange";
import type { CommandModule } from "./commands.ts";
import type { MiyousheOverview, MiyousheOverviewTarget } from "./miyoushe-overview.ts";
import { MiyousheShopError, type createMiyousheShopCatalog } from "./miyoushe-shop-catalog.ts";
import { MiyousheShopPlanError, parseMiyousheShopReceiptRoute, type createMiyousheShopPlans } from "./miyoushe-shop-plans.ts";
import { readPanelJson } from "./panel.ts";
import { isReservedServerPath } from "./server-redirect.ts";
import { injectMiyousheLanguage, translateTemplate } from "./i18n-templates.ts";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const command = /^#(米游社功能|米游币兑换|米游币商城)([1-9]\d{0,2})?$/u;
const sessionName = "lotus_miyoushe";
const checkinJobRetention = 10 * 60_000;
const checkinJobLifetime = 12 * 60_000;
const maxCheckinJobs = 256;
const defaultMount = "/miyoushe";

export function isMiyousheWebCommand(message: string) { return command.test(message); }
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src https://bbs-static.miyoushe.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex, nofollow, noarchive",
};

interface Row extends MiyousheOverviewTarget {
  readonly account: string;
  readonly expiresAt: number;
  readonly receiptRoute: string | null;
}

type VerifyLogin = () => Promise<void>;
export interface MiyoushePreviewSettingsPatch {
  readonly enabled: boolean;
  readonly games: readonly Game[];
  readonly planet?: boolean;
  readonly revision: string;
}
export interface MiyoushePreviewSettings extends MiyoushePreviewSettingsPatch {
  readonly canEnable?: boolean;
  readonly waitingForHistory?: boolean;
}
export class MiyousheSettingsError extends Error {
  constructor(readonly status: 400 | 403 | 409 | 503, message: string) { super(message); }
}
export class MiyoushePreviewSettingsError extends MiyousheSettingsError {}

export const miyousheCheckinGames = ["genshin", "honkai_sr", "zzz", "honkai3rd", "honkai2", "tears_of_themis", "planet"] as const;
export const miyousheInternationalCheckinGames = ["genshin", "honkai_sr", "zzz", "honkai3rd", "tears_of_themis"] as const;
const cloudCheckinGames = ["genshin", "zzz"] as const;
export type MiyousheCheckinGame = typeof miyousheCheckinGames[number];
export interface MiyousheCheckinSettingsPatch {
  readonly revision: string;
  readonly enabled: boolean;
  readonly notify: boolean;
  readonly community: boolean;
  readonly games: Readonly<Record<MiyousheCheckinGame, boolean>>;
  readonly forums: readonly number[];
  readonly cloud: Readonly<Record<typeof cloudCheckinGames[number], boolean>>;
  readonly osEnabled: boolean;
  readonly os: Readonly<Record<typeof miyousheInternationalCheckinGames[number], boolean>>;
}
export interface MiyousheCheckinSettings extends MiyousheCheckinSettingsPatch {
  readonly canEnable?: boolean;
  readonly cnEnabled?: boolean;
  readonly cloudBound?: MiyousheCheckinSettingsPatch["cloud"];
  readonly osBound?: boolean;
}
export interface MiyousheManualCheckinResult {
  readonly status: "completed" | "failed" | "busy";
  readonly message?: string;
  readonly revision?: string;
}

interface ManualCheckinJob {
  readonly session: string;
  readonly cancel: AbortController;
  status: "running" | MiyousheManualCheckinResult["status"];
  revision: string;
  updatedAt: number;
  message?: string;
}

function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function flagMap<Key extends string>(value: unknown, keys: readonly Key[]): value is Readonly<Record<Key, boolean>> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key) && typeof (value as Record<string, unknown>)[key] === "boolean");
}

function supportedForum(forum: unknown): forum is number {
  return typeof forum === "number" && Number.isSafeInteger(forum) && Object.hasOwn(bbsCheckinForums, forum);
}

function previewSettingsPatch(input: unknown): MiyoushePreviewSettingsPatch | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { enabled, games, revision, planet } = input as Record<string, unknown>;
  if (Object.keys(input).some(key => !["enabled", "games", "revision", "planet"].includes(key)) ||
    (planet !== undefined && typeof planet !== "boolean") || typeof enabled !== "boolean" ||
    !validRevision(revision) ||
    !Array.isArray(games) || games.length > profileGames.length || (enabled && !games.length && planet !== true) ||
    games.some(game => !profileGames.includes(game)) || new Set(games).size !== games.length) return;
  return { enabled, games, revision, ...(planet !== undefined && { planet }) };
}

function checkinSettingsPatch(input: unknown): MiyousheCheckinSettingsPatch | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { revision, enabled, notify, community, games, forums, cloud, osEnabled, os } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 9 || !validRevision(revision) || typeof enabled !== "boolean" ||
    typeof notify !== "boolean" || typeof community !== "boolean" || !flagMap(games, miyousheCheckinGames) ||
    !flagMap(cloud, cloudCheckinGames) || !Array.isArray(forums) || forums.length > Object.keys(bbsCheckinForums).length ||
    !forums.every(supportedForum) || new Set(forums).size !== forums.length || typeof osEnabled !== "boolean" ||
    !flagMap(os, miyousheInternationalCheckinGames)) return;
  return { revision, enabled, notify, community, games, forums, cloud, osEnabled, os };
}

interface ProfileSettings<Patch, Settings> {
  readonly read: (target: MiyousheOverviewTarget, signal: AbortSignal, verifyLogin: VerifyLogin) => Promise<Settings>;
  readonly save: (target: MiyousheOverviewTarget, patch: Patch, signal: AbortSignal, verifyLogin: VerifyLogin) => Promise<Settings>;
}

interface Options {
  readonly publicBase: () => URL | undefined;
  readonly databasePath: string;
  readonly assetDirectory: string;
  readonly signal: AbortSignal;
  readonly loginIdentity: (qq: string, profileId: number) => Promise<string>;
  readonly overview: (target: MiyousheOverviewTarget, signal?: AbortSignal, verifyLogin?: () => Promise<void>) => Promise<MiyousheOverview>;
  readonly catalog?: ReturnType<typeof createMiyousheShopCatalog>;
  readonly plans?: ReturnType<typeof createMiyousheShopPlans>;
  readonly shopVerificationSignal?: AbortSignal;
  readonly shopAddresses?: (target: MiyousheOverviewTarget, signal: AbortSignal, verifyBinding: () => Promise<void>) =>
    Promise<readonly { id: string; label: string }[]>;
  readonly previewSettings?: ProfileSettings<MiyoushePreviewSettingsPatch, MiyoushePreviewSettings>;
  readonly checkinSettings?: ProfileSettings<MiyousheCheckinSettingsPatch, MiyousheCheckinSettings>;
  readonly manualCheckin?: {
    readonly revision: (target: MiyousheOverviewTarget, signal: AbortSignal, verifyLogin: VerifyLogin) => Promise<string>;
    readonly run: (target: MiyousheOverviewTarget, signal: AbortSignal, verifyLogin: VerifyLogin) => Promise<MiyousheManualCheckinResult>;
  };
  readonly path?: string;
  readonly ticketMinutes?: number;
  readonly sessionHours?: number;
  readonly readLoginConfig?: () => Promise<unknown>;
  readonly now?: () => number;
}

function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }
function generateToken() { return randomBytes(32).toString("base64url"); }
function error(status: number) { return new Response(null, { status, headers }); }

export function miyousheWebPublicUrl(base: URL | null | undefined) {
  if (!base || base.username || base.password || base.search || base.hash) return;
  const host = base.hostname.replace(/^\[|\]$/gu, "");
  if (base.protocol === "https:" || (base.protocol === "http:" && (host === "localhost" || isInternalAddress(host)))) return base;
}

export function miyousheWebMountPath(value: unknown) {
  return typeof value === "string" && /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/u.test(value) &&
    !/^\/captcha(?:\/|$)/iu.test(value) && !isReservedServerPath(value) ? value.replace(/\/$/u, "") : undefined;
}

export function miyousheWebSettings(raw: unknown, webhookPath?: string) {
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const url = miyousheWebPublicUrl(typeof config.public_url === "string" ? URL.parse(config.public_url.trim()) : undefined);
  const origin = url && new URL(url.origin);
  const configuredPath = miyousheWebMountPath(config.path) ?? miyousheWebMountPath(url?.pathname);
  const coversWebhook = (path: string) => {
    const key = path.toLowerCase();
    return webhookPath === key || webhookPath?.startsWith(`${key}/`) === true;
  };
  const mountConflict = coversWebhook(configuredPath ?? defaultMount);
  const path = mountConflict ? coversWebhook(defaultMount) ? "/lotus-miyoushe" : defaultMount : configuredPath;
  return {
    enabled: config.enable !== false,
    path, origin, mountConflict,
    ticketMinutes: typeof config.ticket_minutes === "number" ? config.ticket_minutes : undefined,
    sessionHours: typeof config.session_hours === "number" ? config.session_hours : undefined,
  };
}

export function miyousheWebLifetimes(ticket: unknown, session: unknown, now = Date.now()) {
  const ticketMinutes = typeof ticket === "number" && Number.isSafeInteger(ticket) &&
    ticket >= 1 && Number.isSafeInteger(now + ticket * 60_000) ? ticket : 10;
  const sessionHours = typeof session === "number" && session * 3600 >= 1 &&
    Number.isSafeInteger(now + session * 3_600_000) ? session : 8;
  return { ticketMinutes, sessionHours };
}

export function createMiyousheWeb({ publicBase, databasePath, assetDirectory, signal, loginIdentity, overview, catalog, plans, shopAddresses, shopVerificationSignal,
  previewSettings, checkinSettings, manualCheckin, path, ticketMinutes: configuredTicketMinutes, sessionHours: configuredSessionHours,
  readLoginConfig, now = Date.now }: Options) {
  const mount = miyousheWebMountPath(path) ?? defaultMount;
  const prefix = `${mount}/`;
  const initialLifetimes = miyousheWebLifetimes(configuredTicketMinutes, configuredSessionHours, now());
  async function lifetimes() {
    if (!readLoginConfig) return initialLifetimes;
    const { ticketMinutes, sessionHours } = miyousheWebSettings(await readLoginConfig());
    return miyousheWebLifetimes(ticketMinutes, sessionHours, now());
  }
  const jobs = new Map<string, ManualCheckinJob>();
  const stopJobs = new AbortController();
  const jobsSignal = AbortSignal.any([signal, stopJobs.signal]);
  const shopSignal = shopVerificationSignal ? AbortSignal.any([jobsSignal, shopVerificationSignal]) : jobsSignal;
  const browserScripts = new Map<string, Promise<string>>();

  function publicPage() {
    const base = miyousheWebPublicUrl(publicBase());
    if (!base) return;
    const path = base.pathname;
    if (!path.endsWith("/") || path.startsWith("//") || path.includes(";")) return;
    return new URL(prefix.slice(1), base);
  }

  function pruneJobs() {
    const stale = now() - checkinJobRetention;
    for (const [key, job] of jobs) if (job.status !== "running" && job.updatedAt < stale) jobs.delete(key);
  }

  function publicJob(job: ManualCheckinJob, includeMessage: boolean) {
    return { status: job.status, updatedAt: job.updatedAt, ...(includeMessage && job.message && { message: job.message }) };
  }

  function abortSessionJobs(token: string) {
    const session = digest(token);
    for (const job of jobs.values()) if (job.session === session && job.status === "running") job.cancel.abort();
    plans?.endWebSession(session);
  }
  function browserCookie(session: string, age: number, page: URL) {
    const secure = page.protocol === "https:" ? "; Secure" : "";
    return `${sessionName}=${session}; Path=${page.pathname}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(age)}${secure}`;
  }
  let db: Database | undefined;
  function database() {
    if (db) return db;
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    const connection = new Database(databasePath, { create: true, strict: true });
    try {
      chmodSync(databasePath, 0o600);
      connection.exec(`PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS sessions (
          hash TEXT PRIMARY KEY, kind TEXT NOT NULL, qq TEXT NOT NULL,
          profileId INTEGER NOT NULL, account TEXT NOT NULL, expiresAt INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_receipt_routes (
          hash TEXT PRIMARY KEY, route TEXT NOT NULL
        ) STRICT;`);
      db = connection;
      return db;
    } catch (error) {
      connection.close();
      throw error;
    }
  }
  function lookup(token: string, kind: "ticket" | "web", time = now()) {
    return database().query<Row, [string, string, number]>(
      `SELECT qq, profileId, account, expiresAt, route AS receiptRoute FROM sessions
       LEFT JOIN session_receipt_routes USING (hash) WHERE hash = ? AND kind = ? AND expiresAt > ?`,
    ).get(digest(token), kind, time);
  }

  function insert(token: string, kind: "ticket" | "web", row: Row) {
    const hash = digest(token);
    database().run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)", [hash, kind, row.qq, row.profileId, row.account, row.expiresAt]);
    if (row.receiptRoute) database().run("INSERT INTO session_receipt_routes VALUES (?, ?)", [hash, row.receiptRoute]);
  }

  function remove(token: string, kind: "ticket" | "web") {
    const hash = digest(token);
    if (database().run("DELETE FROM sessions WHERE hash = ? AND kind = ?", [hash, kind]).changes) {
      database().run("DELETE FROM session_receipt_routes WHERE hash = ?", [hash]);
    }
  }

  const commands: CommandModule = {
    name: "@lotus-yunzai/miyoushe", commands: {},
    async fallback(message, context) {
      const match = command.exec(message);
      if (!match || signal.aborted) return;
      if (context.message_type !== "private") return $t("lib.miyoushe-web.text_eb2feee0c1");
      const connection = context.privateCredentialSignal;
      if (!connection || connection.aborted || !context.user_id || context.isDelegated) return $t("lib.miyoushe-web.text_d78364a941");
      const profileId = Number(match[2] ?? 1);
      if (profileId > MAX_PROFILE_ID) return $t("lib.miyoushe-web.text_3dd62228d2");
      const link = publicPage();
      if (!link) return $t("lib.miyoushe-web.text_8fdd13a4c6");
      const qq = String(context.user_id);
      try {
        const { ticketMinutes, sessionHours } = await lifetimes();
        const account = await loginIdentity(qq, profileId);
        if (signal.aborted || connection.aborted) return;
        const time = now();
        const token = generateToken();
        const route = `${context.adapter ?? "onebot"}:${context.self_id}`;
        const receiptRoute = context.self_id !== context.user_id && parseMiyousheShopReceiptRoute(route) ? route : null;
        database().transaction(() => {
          database().run("DELETE FROM sessions WHERE expiresAt <= ?", [time]);
          database().run("DELETE FROM session_receipt_routes WHERE hash NOT IN (SELECT hash FROM sessions)");
          insert(token, "ticket", { qq, profileId, account, expiresAt: time + ticketMinutes * 60_000, receiptRoute });
        }).immediate();
        link.hash = `ticket=${token}${catalog && match[1] !== "米游社功能" ? "&tab=shop" : ""}`;
        return $t("lib.miyoushe-web.text_c3ee4aed07", { "profileId": profileId, "href": link.href, "ticketMinutes": ticketMinutes, "sessionHours": sessionHours });
      } catch (failure) {
        if (signal.aborted || connection.aborted) return;
        if (failure instanceof ProfileError) return $t("lib.miyoushe-web.text_d136766aba", { "profileId": profileId });
        return $t("lib.miyoushe-web.text_fdd3ea6199");
      }
    },
  };

  async function handle(request: Request): Promise<Response | undefined> {
    const { pathname, search, searchParams } = new URL(request.url);
    if (pathname !== mount && !pathname.startsWith(prefix)) return;
    const page = publicPage();
    const historyRequest = request.method === "GET" && pathname === `${prefix}api/plans`;
    if (!page || (search && !historyRequest && pathname !== `${prefix}api/catalog` && pathname !== `${prefix}api/tracking-targets`) || signal.aborted) return error(404);
    const method = request.method;
    const isRead = method === "GET" || method === "HEAD";
    if (pathname === mount) return isRead ? new Response(null, { status: 308, headers: { ...headers, Location: page.pathname } }) : error(405);
    const part = pathname.slice(prefix.length);
    const goodsId = /^api\/goods\/([1-9]\d{0,19})$/u.exec(part)?.[1];
    const planAction = /^api\/plans\/([a-f0-9]{12})\/(cancel|resolve)$/u.exec(part);
    const trackingAction = /^api\/trackers\/([a-f0-9]{12})\/(pause|resume)$/u.exec(part);
    const previewRoute = previewSettings && part === "api/preview-settings";
    const checkinRoute = checkinSettings && part === "api/checkin-settings";
    const manualCheckinRoute = manualCheckin && part === "api/checkin-run";
    const settingsRoute = previewRoute || checkinRoute;
    const editingPlans = plans && (planAction || trackingAction ||
      ((part === "api/plans" || part === "api/trackers") && method !== "GET"));
    if (part === "" || part === "style.css" || part === "app.js" || part === "intent-id.js") {
      if (!isRead) return error(405);
      const contentType = part === "" ? "text/html" : part === "style.css" ? "text/css" : "text/javascript";
      const assetHeaders = { ...headers, "Content-Type": `${contentType}; charset=utf-8` };
      if (part === "app.js" || part === "intent-id.js") {
        const source = Bun.file(join(assetDirectory, part === "app.js" ? "app.ts" : "intent-id.ts"));
        if (await source.exists()) {
          if (method === "HEAD") return new Response(null, { headers: assetHeaders });
          const compiled = browserScripts.get(part) ?? Bun.build({ entrypoints: [source.name!], target: "browser", minify: true })
            .then(async result => {
              if (!result.success || !result.outputs[0]) throw new Error("miyoushe-script-build-failed");
              return result.outputs[0].text();
            });
          browserScripts.set(part, compiled);
          try {
            return new Response(await compiled, { headers: assetHeaders });
          } catch {
            if (browserScripts.get(part) === compiled) browserScripts.delete(part);
            return error(500);
          }
        }
      }
      const asset = Bun.file(join(assetDirectory, part || "index.html"));
      if (!await asset.exists()) return error(404);
      if (method === "HEAD") return new Response(null, { headers: assetHeaders });
      if (part === "") {
        const config = await readLoginConfig?.().catch(() => undefined);
        return new Response(injectMiyousheLanguage(renderSiteIcpFooter(translateTemplate(await asset.text(), asset.name!), config)), { headers: assetHeaders });
      }
      return new Response(asset, { headers: assetHeaders });
    }
    if (part === "api/claim" || part === "api/logout" || editingPlans || ((settingsRoute || manualCheckinRoute) && method !== "GET")) {
      if (method !== "POST") return error(405);
      if (request.headers.get("Origin") !== page.origin) return error(403);
    } else if (part === "api/overview" || settingsRoute || manualCheckinRoute || (catalog && (part === "api/catalog" || goodsId)) ||
      (plans && ["api/plans", "api/trackers", "api/tracking-targets"].includes(part))) {
      if (method !== "GET") return error(405);
      const fetchSite = request.headers.get("Sec-Fetch-Site");
      if (fetchSite && fetchSite !== "same-origin") return error(403);
    } else return error(404);

    const cookies = request.headers.get("Cookie")?.split(";").map(value => value.trim()) ?? [];
    const matches = cookies.filter(value => value.startsWith(`${sessionName}=`));
    const session = matches.length === 1 ? matches[0]?.slice(sessionName.length + 1) : undefined;
    const currentToken = session && tokenPattern.test(session) ? session : undefined;
    const deadline = AbortSignal.any([signal, request.signal, AbortSignal.timeout(24_000)]);
    try {
      if (part === "api/claim") {
        const data = await readPanelJson(request).catch(() => undefined);
        const token = data && typeof data === "object" && "ticket" in data ? data.ticket : undefined;
        if (typeof token !== "string" || !tokenPattern.test(token)) return error(400);
        const ticket = lookup(token, "ticket");
        if (!ticket || deadline.aborted) return error(401);
        const { sessionHours } = await lifetimes();
        const sessionMs = sessionHours * 3_600_000;
        if (await loginIdentity(ticket.qq, ticket.profileId).catch(() => undefined) !== ticket.account) {
          remove(token, "ticket");
          return error(401);
        }
        if (deadline.aborted) return error(401);
        const fresh = generateToken();
        const swapped = database().transaction(() => {
          if (!lookup(token, "ticket")) return false;
          remove(token, "ticket");
          if (currentToken) remove(currentToken, "web");
          insert(fresh, "web", { ...ticket, expiresAt: now() + sessionMs });
          return true;
        }).immediate();
        if (!swapped) return error(401);
        if (currentToken) abortSessionJobs(currentToken);
        return new Response(null, { status: 204, headers: { ...headers, "Set-Cookie": browserCookie(fresh, sessionMs / 1000, page) } });
      }
      if (part === "api/logout") {
        if (currentToken) {
          remove(currentToken, "web");
          abortSessionJobs(currentToken);
        }
        return new Response(null, { status: 204, headers: { ...headers, "Set-Cookie": browserCookie("", 0, page) } });
      }
      if (!currentToken) return error(401);
      const row = lookup(currentToken, "web");
      if (!row) return error(401);
      async function verifySession(active: AbortSignal) {
        if (active.aborted) throw new ProfileError("changed", $t("lib.miyoushe-web.text_cfaa65434d"));
        const identity = await loginIdentity(row!.qq, row!.profileId).catch(() => undefined);
        if (active.aborted || !lookup(currentToken!, "web")) throw new ProfileError("changed", $t("lib.miyoushe-web.text_cfaa65434d"));
        if (identity !== row!.account) {
          remove(currentToken!, "web");
          abortSessionJobs(currentToken!);
          throw new ProfileError("changed", $t("lib.miyoushe-web.text_93eed13e20"));
        }
      }
      const verifyLogin = () => verifySession(deadline);
      await verifyLogin();
      const target = { qq: row.qq, profileId: row.profileId };
      if (manualCheckinRoute && manualCheckin) {
        const key = JSON.stringify([row.qq, row.profileId, row.account]);
        const session = digest(currentToken);
        pruneJobs();
        if (method === "GET") {
          const job = jobs.get(key);
          if (!job || job.session !== session) return Response.json({ status: "idle" }, { headers });
          if (job.status === "running") return Response.json(publicJob(job, false), { headers });
          const revision = await manualCheckin.revision(target, deadline, verifyLogin);
          await verifyLogin();
          return Response.json(job.revision === revision ? publicJob(job, true) : { status: "idle" }, { headers });
        }
        const body = await readPanelJson(request).catch(() => undefined);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) return error(400);
        const revision = await manualCheckin.revision(target, deadline, verifyLogin);
        await verifyLogin();
        if (jobs.get(key)?.status === "running") {
          return Response.json({ message: $t("lib.miyoushe-web.text_745e53e98d") }, { status: 409, headers });
        }
        if (!jobs.has(key) && jobs.size >= maxCheckinJobs) {
          const completed = Array.from(jobs).find(([, job]) => job.status !== "running");
          if (!completed) return error(503);
          jobs.delete(completed[0]);
        }
        const cancel = new AbortController();
        const job: ManualCheckinJob = { session, cancel, status: "running", updatedAt: now(), revision };
        jobs.set(key, job);
        const task = AbortSignal.any([jobsSignal, cancel.signal, AbortSignal.timeout(checkinJobLifetime)]);
        const verifyJob = () => verifySession(task);
        void Promise.resolve().then(async () => {
          await verifyJob();
          if (await manualCheckin.revision(target, task, verifyJob) !== revision) {
            throw new ProfileError("changed", $t("lib.miyoushe-web.text_f25dad049a"));
          }
          const result = await withCaptchaInteraction(() => !task.aborted && job.status === "running", () => manualCheckin.run(target, task, verifyJob));
          await verifyJob();
          job.status = result.status;
          if (validRevision(result.revision)) job.revision = result.revision;
          job.message = result.message?.slice(0, 4000);
        }).catch(() => {
          job.status = "failed";
          job.message = $t("lib.miyoushe-web.text_1b68db9b13");
        }).finally(() => { job.updatedAt = now(); });
        return Response.json(publicJob(job, false), { headers, status: 202 });
      }
      async function serveSettings<Patch, Settings>(source: ProfileSettings<Patch, Settings>,
        decode: (input: unknown) => Patch | undefined, publicSettings: (data: Settings) => object) {
        let settings: Settings;
        if (method === "POST") {
          const patch = decode(await readPanelJson(request).catch(() => undefined));
          if (!patch) return Response.json({ message: $t("lib.miyoushe-web.text_a5fd7cb04e") }, { status: 400, headers });
          await verifyLogin();
          settings = await source.save(target, patch, deadline, verifyLogin);
        } else settings = await source.read(target, deadline, verifyLogin);
        await verifyLogin();
        return Response.json(publicSettings(settings), { headers });
      }
      if (previewRoute && previewSettings) {
        return await serveSettings(previewSettings, previewSettingsPatch, settings => ({
          enabled: settings.enabled, games: settings.games, planet: settings.planet === true, revision: settings.revision,
          canEnable: settings.canEnable !== false, waitingForHistory: settings.waitingForHistory === true,
        }));
      }
      if (checkinRoute && checkinSettings) {
        return await serveSettings(checkinSettings, checkinSettingsPatch, settings => ({
          enabled: settings.enabled, notify: settings.notify, community: settings.community, revision: settings.revision,
          games: Object.fromEntries(miyousheCheckinGames.map(game => [game, settings.games[game]])),
          forums: [...new Set(settings.forums.filter(supportedForum))],
          cloud: Object.fromEntries(cloudCheckinGames.map(game => [game, settings.cloud[game] === true])),
          cloudBound: Object.fromEntries(cloudCheckinGames.map(game => [game, settings.cloudBound?.[game] === true])),
          osEnabled: settings.osEnabled === true,
          os: Object.fromEntries(miyousheInternationalCheckinGames.map(game => [game, settings.os[game] === true])),
          osBound: settings.osBound === true,
          canEnable: settings.canEnable !== false, cnEnabled: settings.cnEnabled !== false,
        }));
      }
      if (plans && part === "api/tracking-targets") {
        if (searchParams.getAll("game").length !== 1 || searchParams.getAll("itemType").length !== 1 ||
          [...searchParams.keys()].some(key => key !== "game" && key !== "itemType")) return error(400);
        const result = await plans.trackerTargets(target, searchParams.get("game"), Number(searchParams.get("itemType")), deadline, verifyLogin);
        await verifyLogin();
        return Response.json(result, { headers });
      }
      if (plans && (part === "api/trackers" || trackingAction)) {
        const body = method === "POST" ? await readPanelJson(request).catch(() => undefined) : undefined;
        const confirmed = body && typeof body === "object" && "confirmed" in body ? body.confirmed : undefined;
        const result = trackingAction ? await plans.setTracker(target, trackingAction[1]!, trackingAction[2] === "resume",
          confirmed, deadline, verifyLogin) : method === "GET" ? await plans.listTrackers(target, verifyLogin)
          : await plans.createTracker(target, body, deadline, verifyLogin, row.receiptRoute ?? undefined);
        await verifyLogin();
        return Response.json(result, { headers });
      }
      if (plans && part === "api/plans") {
        const sessionId = digest(currentToken);
        if (search && (searchParams.getAll("before").length !== 1 || [...searchParams.keys()].some(key => key !== "before"))) return error(400);
        const result = method === "GET" ? await plans.list(target, verifyLogin, sessionId, searchParams.get("before") ?? undefined) : await plans.reserve(target,
          await readPanelJson(request).catch(() => undefined), deadline, verifyLogin, { sessionId, signal: shopSignal, verify: verifySession },
          row.receiptRoute ?? undefined);
        await verifyLogin();
        return Response.json(result, { headers });
      }
      if (plans && planAction) {
        const [, id, action] = planAction;
        const body = action === "resolve" ? await readPanelJson(request).catch(() => undefined) : undefined;
        const redeemed = body && typeof body === "object" && "redeemed" in body ? body.redeemed : undefined;
        const result = action === "cancel" ? await plans.cancel(target, id!, verifyLogin)
          : await plans.resolve(target, id!, redeemed, verifyLogin);
        await verifyLogin();
        return Response.json(result, { headers });
      }
      if (catalog && goodsId) {
        const detail = await catalog.detail(target, goodsId, deadline, verifyLogin);
        const [addresses, accountQuota] = await Promise.all([
          detail.good.type === 1 && shopAddresses ? shopAddresses(target, deadline, verifyLogin).catch(() => undefined) : undefined,
          catalog.accountQuota(target, detail.good, AbortSignal.any([deadline, AbortSignal.timeout(3_000)]), verifyLogin).catch(() => undefined),
        ]);
        await verifyLogin();
        return Response.json({ ...detail, ...(addresses && { addresses }), ...(accountQuota && { accountQuota }), expiresAt: row.expiresAt }, { headers });
      }
      const view = catalog && part === "api/catalog" ? await catalog.list(target, searchParams, deadline, verifyLogin)
        : await overview(target, deadline, verifyLogin);
      await verifyLogin();
      return Response.json({ ...view, ...(part === "api/overview" && {
        previewSettingsAvailable: Boolean(previewSettings), checkinSettingsAvailable: Boolean(checkinSettings),
        manualCheckinAvailable: Boolean(manualCheckin),
      }),
        expiresAt: row.expiresAt }, { headers });
    } catch (failure) {
      if (failure instanceof ProfileError && failure.code === "changed") return error(401);
      if (failure instanceof MiyousheShopError || failure instanceof MiyousheShopPlanError || failure instanceof MiyousheExchangeError ||
          failure instanceof MiyousheSettingsError) {
        return Response.json({ message: failure.message }, { status: failure.status, headers });
      }
      return error(503);
    }
  }

  return { mount, commands, handle, close() { stopJobs.abort(); jobs.clear(); db?.close(); db = undefined; } };
}
