import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { createHash, randomUUID } from "node:crypto";
import { normalizeGameRoles } from "@lotus-yunzai/account";
import { constants, renameSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, open, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { HoyoRequestError } from "@lotus-yunzai/hoyo-client";
import { lockFile } from "./file-lock.ts";

const redeemGames = {
  gs: { name: $t("lib.redeem-code-runner.text_d1597c51ed"), count: 3, regions: ["cn_gf01", "cn_qd01"] },
  sr: { name: $t("lib.redeem-code-runner.text_4548f2ad35"), count: 3, regions: ["prod_gf_cn", "prod_qd_cn"] },
  zzz: { name: $t("lib.redeem-code-runner.text_b1110352c9"), count: 1, regions: ["prod_gf_cn", "prod_qd_cn"] },
} as const;

export type PreviewGame = keyof typeof redeemGames;
export interface PreviewProfile {
  readonly qq: string;
  readonly profileId: number;
  readonly games: readonly PreviewGame[];
  readonly allowNewJournal?: boolean;
}
export interface PreviewRole {
  readonly uid: string;
  readonly region: string;
}

export const redeemResultText = {
  "rate-limited": $t("lib.redeem-code-runner.rate-limited"),
  succeeded: $t("lib.redeem-code-runner.text_5c1578a971"),
  "already-used": $t("lib.redeem-code-runner.text_9845c16515"),
  expired: $t("lib.redeem-code-runner.text_cf21a4e956"),
  invalid: $t("lib.redeem-code-runner.text_26b86354ba"),
  blocked: $t("lib.redeem-code-runner.text_88824a30ba"),
  unknown: $t("lib.redeem-code-runner.text_c891537b43"),
} as const;
export type PreviewSubmissionStatus = keyof typeof redeemResultText;
interface PreviewBinding {
  readonly accountId: string;
  readonly selectedUid: string;
  readonly recordedRole?: PreviewRole;
}

export interface PreviewRoleAccess extends PreviewBinding {
  readonly roles: readonly PreviewRole[];
  readonly submit: (code: string, role: PreviewRole, signal?: AbortSignal) => Promise<{ status: PreviewSubmissionStatus; retryAfterLogin?: boolean; serviceRateLimited?: boolean }>;
  readonly notify?: (reply: string, signal?: AbortSignal) => Promise<unknown>;
}

export interface RedeemLedgerScope {
  readonly current?: () => boolean;
  readonly signal?: AbortSignal;
  readonly historyFiles?: readonly string[];
  readonly previewHistoryFiles?: readonly string[];
}

interface Options extends RedeemLedgerScope {
  readonly journal: string;
  readonly codeJournal?: string;
  readonly codeHistoryFiles?: readonly string[];
  readonly legacyJournal?: string | readonly string[];
  readonly lookup: (game: PreviewGame, signal?: AbortSignal) => Promise<unknown>;
  readonly listProfiles: (signal?: AbortSignal) => Promise<readonly PreviewProfile[]>;
  readonly readBinding?: (profile: PreviewProfile, game: PreviewGame, signal?: AbortSignal) => Promise<PreviewBinding | undefined>;
  readonly readRoles: (profile: PreviewProfile, game: PreviewGame, signal?: AbortSignal) => Promise<PreviewRoleAccess | undefined>;
  readonly notify?: (profile: PreviewProfile, reply: string, signal?: AbortSignal) => Promise<unknown>;
  readonly now?: () => number;
  readonly wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly requireExistingJournal?: boolean;
}

const maxQuietLookup = 5 * 60_000;
const expiryBackoff = 30 * 60_000;
const submissionTimeout = 20_000;
const identity = /^\d{1,20}$/u;
const codePattern = /^[\p{L}\p{N}_-]{1,64}$/u;
type Journal = Record<string, unknown>;
interface BatchCodeResult {
  readonly codeHash: string;
  readonly status: PreviewSubmissionStatus | "not-submitted";
}

const requestErrorText = {
  "invalid-input": $t("lib.redeem-code-runner.text_1c180b0905"), transport: $t("lib.redeem-code-runner.text_89c4766afc"), http: $t("lib.redeem-code-runner.text_1514ef8794"), response: $t("lib.redeem-code-runner.text_ab5b6d99e5"),
  api: $t("lib.redeem-code-runner.text_4bbb739018"), refresh: $t("lib.redeem-code-runner.text_abf7d53ae8"), "profile-changed": $t("lib.redeem-code-runner.text_e71fce8ac7"),
} as const;

function requestFailure(error: unknown) {
  if (!(error instanceof HoyoRequestError)) return $t("lib.redeem-code-runner.text_f07e9519bb");
  const { status, retcode, code } = error;
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) return `HTTP ${status}`;
  if (typeof retcode === "number" && Number.isInteger(retcode) && retcode >= -2_147_483_648 && retcode <= 2_147_483_647) {
    return $t("lib.redeem-code-runner.text_8497899325", { "retcode": retcode });
  }
  return Object.hasOwn(requestErrorText, code) ? requestErrorText[code] : $t("lib.redeem-code-runner.text_f07e9519bb");
}

function record(value: unknown): Journal | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Journal : undefined;
}

function isExpired(expiry: number | null, now: number) {
  return expiry !== null && now >= expiry;
}

function batch(result: unknown, game: PreviewGame, now: number) {
  const row = record(result);
  if (!row || row.status !== "available" || row.game !== game || typeof row.version !== "string" ||
    !/^\d+\.\d+$/u.test(row.version) || typeof row.actId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/u.test(row.actId) ||
    (typeof row.startAt === "number" && row.startAt > now && row.codesPublished !== true) ||
    !Array.isArray(row.codes) || row.codes.length < redeemGames[game].count) return;
  const expiry = row.expiry === null ? null : record(row.expiry)?.ms;
  if (expiry === null) {
    // Without an official deadline, require a valid broadcast start from the provider.
    if (typeof row.startAt !== "number" || !Number.isSafeInteger(row.startAt) || row.startAt <= 0) return;
  } else if (typeof expiry !== "number" || !Number.isSafeInteger(expiry) || isExpired(expiry, now)) return;
  const codes: string[] = [];
  const seen = new Set<string>();
  for (const item of row.codes) {
    const rawCode = record(item)?.code;
    if (typeof rawCode !== "string") return;
    const code = rawCode.trim();
    if (!codePattern.test(code)) return;
    if (seen.has(code.toLowerCase())) continue;
    codes.push(code);
    seen.add(code.toLowerCase());
  }
  if (codes.length < redeemGames[game].count) return;
  return { version: row.version, expiry, codes };
}

function selectRole(access: PreviewRoleAccess, game: PreviewGame) {
  const regions: readonly string[] = redeemGames[game].regions;
  const roles = access.roles.filter(role => identity.test(role.uid) && regions.includes(role.region));
  if (access.selectedUid) {
    const selected = roles.filter(role => role.uid === access.selectedUid);
    return selected.length === 1 ? selected[0] : undefined;
  }
  return roles.length === 1 ? roles[0] : undefined;
}

function legacyBatchKey(accountId: string, game: PreviewGame, version: string, uid: string) {
  return createHash("sha256").update(JSON.stringify([accountId, game, version, uid])).digest("hex");
}

const createdJournal = "__lotusPreviewJournalVersion";
function deferredJournal(entry: Record<string,unknown> | undefined) {
  return entry?.status === "retry-login" || entry?.status === "retry-rate-limit" || entry?.status === "retry-code";
}

function createJournal(file: string, legacy: readonly string[], requireExisting: boolean, scope: RedeemLedgerScope = {}, mergeLegacyCodes = false) {
  const verifyScope = () => {
    scope.signal?.throwIfAborted();
    if (scope.current && !scope.current()) throw new DOMException("redeem-ledger-scope-revoked", "AbortError");
  };
  const directory = dirname(file);
  async function read(inputPath: string): Promise<Journal | undefined> {
    verifyScope();
    try {
      const input = await open(inputPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await input.stat()).isFile()) throw new Error($t("lib.redeem-code-runner.text_ef8a425438"));
        const data = record(JSON.parse(await input.readFile("utf8")));
        if (!data || Object.keys(data).some(key => key !== createdJournal && !/^[a-f0-9]{64}$/u.test(key))) {
          throw new Error($t("lib.redeem-code-runner.text_d4280690a0"));
        }
        verifyScope();
        return data;
      } finally { await input.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async function sources() {
    const [primary, ...historical] = await Promise.all([file, ...legacy].map(read));
    return { primary, historical: historical.filter(journal => journal !== undefined) };
  }

  function hasHistory({ primary, historical }: Awaited<ReturnType<typeof sources>>) {
    return Boolean((primary && !Object.hasOwn(primary, createdJournal)) ||
      historical.some(journal => !Object.hasOwn(journal, createdJournal)));
  }

  function canUse(source: Awaited<ReturnType<typeof sources>>, profile: PreviewProfile) {
    return hasHistory(source) || (!requireExisting && profile.allowNewJournal === true);
  }

  async function edit(change: (data: Journal, source: Awaited<ReturnType<typeof sources>>) => boolean) {
    verifyScope();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lock = await lockFile(join(directory, `.${basename(file)}.sqlite`), $t("lib.redeem-code-runner.text_86d53e605e"));
    try {
      verifyScope();
      const source = await sources();
      verifyScope();
      const data = source.primary ?? { [createdJournal]: 1 };
      let merged = false;
      if (mergeLegacyCodes) {
        for (const history of source.historical) for (const [key, value] of Object.entries(history)) {
          if (key === createdJournal) continue;
          const previous = record(data[key]), saved = record(value);
          if (!Object.hasOwn(data, key) || (deferredJournal(previous) && (saved?.status === "finished" ||
              (deferredJournal(saved) && Number(saved?.retryAt) > Number(previous?.retryAt))))) {
            data[key] = value;
            merged = true;
          }
        }
      }
      const changed = change(data, source);
      if (!changed && !merged) return false;
      const temporary = join(directory, `.${basename(file)}.${randomUUID()}.tmp`);
      try {
        const stage = await open(temporary, "wx", 0o600);
        try {
          await stage.writeFile(JSON.stringify(data));
          await stage.sync();
        } finally { await stage.close(); }
        verifyScope();
        // Publish synchronously so revocation cannot run between the last check and atomic rename.
        renameSync(temporary, file);
        if (process.platform !== "win32") {
          const anchor = await open(directory, constants.O_DIRECTORY);
          try { await anchor.sync(); } finally { await anchor.close(); }
        }
      } finally { await rm(temporary, { force: true }); }
      return changed;
    } finally { lock.close(); }
  }

  return {
    async hasHistory() { return hasHistory(await sources()); },
    async entries() {
      const source = await sources();
      return Object.entries(Object.assign({}, ...source.historical.toReversed(), source.primary));
    },
    async pending(key: string) {
      const source = await sources();
      return record(source.primary?.[key] ?? source.historical.find(data => Object.hasOwn(data, key))?.[key]);
    },
    importFinished(entries: readonly { key: string; time: number; outcome?: PreviewSubmissionStatus; status?: "retry-login" | "retry-rate-limit" | "retry-code"; retryAt?: number }[]) {
      return edit((data, source) => {
        let changed = false;
        for (const entry of entries) {
          const previous = record(data[entry.key] ?? source.historical.find(row => Object.hasOwn(row, entry.key))?.[entry.key]);
          if (previous && !deferredJournal(previous)) continue;
          if (previous && entry.status && Number(previous.retryAt) >= Number(entry.retryAt)) continue;
          data[entry.key] = { time: entry.time, status: entry.status ?? "finished", ...(entry.retryAt !== undefined && { retryAt: entry.retryAt }), ...(entry.outcome && { outcome: entry.outcome }) };
          changed = true;
        }
        return changed;
      });
    },
    retry(keys: readonly string[], time: number, results: readonly BatchCodeResult[], retryAt: number, reason: "login"|"rate-limit"|"code" = "login") {
      return edit(data => {
        if (keys.some(key => { const entry = record(data[key]); return entry?.status !== "started" || entry.time !== time; })) return false;
        for (const key of keys) data[key] = { ...record(data[key]), time, status: reason === "login" ? "retry-login" : reason === "rate-limit" ? "retry-rate-limit" : "retry-code", retryAt, results };
        return true;
      });
    },
    async inventory(profiles: readonly PreviewProfile[], time: number) {
      const source = await sources();
      const recorded = new Set([source.primary, ...source.historical].flatMap(data => data ? Object.keys(data).filter(key => { const entry = record(data[key]); return !deferredJournal(entry) || typeof entry?.retryAt !== "number" || entry.retryAt > time; }) : []));
      return { profiles: profiles.filter(profile => canUse(source, profile)), recorded };
    },
    claim(keys: readonly string[], time: number, profile?: PreviewProfile, metadata?: { codeScope: string; version: string }) {
      return edit((data, source) => {
        if ((profile && !canUse(source, profile)) ||
          keys.some(key => (Object.hasOwn(data, key) && !(deferredJournal(record(data[key])) && Number(record(data[key])?.retryAt) <= time)) || source.historical.some(journal => Object.hasOwn(journal, key) && !(mergeLegacyCodes && deferredJournal(record(journal[key])) && Number(record(journal[key])?.retryAt) <= time)))) return false;
        for (const key of keys) data[key] = { time, status: "started", ...metadata };
        return true;
      });
    },
    finish(keys: readonly string[], time: number, outcome?: PreviewSubmissionStatus, results?: readonly BatchCodeResult[]) {
      return edit(data => {
        if (keys.some(key => {
          const value = record(data[key]);
          return value?.status !== "started" || value.time !== time;
        })) return false;
        for (const key of keys) data[key] = { ...record(data[key]), time, status: "finished", ...(outcome && { outcome }), ...(results && { results }) };
        return true;
      });
    },
    release(key: string, time: number) {
      return edit(data => {
        const value = record(data[key]);
        if (value?.status !== "started" || value.time !== time) return false;
        delete data[key];
        return true;
      });
    },
  };
}

export function createManualRedeemLedger(file: string, scope: RedeemLedgerScope = {}) {
  const path = resolve(file);
  const store = createJournal(path, [...new Set(scope.historyFiles?.map(value => resolve(value)))].filter(value => value !== path), false, scope, true);
  const codeKey = (account: string, game: PreviewGame | "planet", role: PreviewRole, code: string) =>
    createHash("sha256").update(JSON.stringify([account, game, role.region, role.uid, code.toLowerCase()])).digest("hex");
  const previewPaths = [...new Set([join(dirname(path), "auto.json"), ...scope.previewHistoryFiles ?? []].map(value => resolve(value)))].filter(value => value !== path);
  const previewStore = createJournal(previewPaths[0] ?? path, previewPaths.slice(1), false, scope);
  const scopeKey = (account: string, game: PreviewGame | "planet", role: PreviewRole) =>
    createHash("sha256").update(JSON.stringify([account, game, role.region, role.uid])).digest("hex");
  async function previewHistory(account: string, game: PreviewGame | "planet", role: PreviewRole, code: string) {
    if (game === "planet") return false;
    const hash = createHash("sha256").update(code.toLowerCase()).digest("hex");
    let ambiguous = false;
    for (const [key, raw] of await previewStore.entries()) {
      const saved = record(raw);
      if (!saved || !Array.isArray(saved.results)) continue;
      const result = saved.results.map(record).find(row => row?.codeHash === hash &&
        ["succeeded", "already-used", "expired", "invalid", "unknown"].includes(String(row.status)));
      if (!result) continue;
      if (typeof saved.codeScope !== "string" || typeof saved.version !== "string") { ambiguous = true; continue; }
      if (saved.codeScope !== scopeKey(account, game, role) ||
          ![legacyBatchKey(account, game, saved.version, role.uid), legacyBatchKey(account, game, saved.version, "implicit")].includes(key)) continue;
      await store.importFinished([{ key: codeKey(account, game, role, code), time: Number(saved.time) || Date.now(), outcome: result.status as PreviewSubmissionStatus }]);
      return false;
    }
    return ambiguous;
  }
  const importKey = (key: string) => createHash("sha256").update(JSON.stringify(["preview-code-import", key])).digest("hex");
  return {
    async entry(account: string, game: PreviewGame | "planet", role: PreviewRole, code: string) {
      const ambiguous = await previewHistory(account, game, role, code);
      return await store.pending(codeKey(account, game, role, code)) ?? (ambiguous ? { status: "retry-code", retryAt: Date.now() + maxQuietLookup, historyUnresolved: true } : undefined);
    },
    async imported(keys: readonly string[]) { return (await Promise.all(keys.map(key => store.pending(importKey(key))))).every(entry => entry?.status === "finished"); },
    importBatch(account: string, game: PreviewGame, role: PreviewRole, codes: readonly string[], results: readonly BatchCodeResult[], time: number, completedKeys: readonly string[] = [], deferred?: { status: "retry-login" | "retry-rate-limit" | "retry-code"; retryAt: number }) {
      const entries = codes.flatMap<{ key: string; time: number; outcome?: PreviewSubmissionStatus; status?: "retry-login" | "retry-rate-limit" | "retry-code"; retryAt?: number }>(code => {
        const hash = createHash("sha256").update(code.toLowerCase()).digest("hex");
        const saved = results.find(result => result.codeHash === hash);
        if (saved && ["succeeded", "already-used", "expired", "invalid", "unknown"].includes(saved.status))
          return [{ key: codeKey(account, game, role, code), time, outcome: saved.status as PreviewSubmissionStatus }];
        return deferred && saved && ["blocked", "rate-limited"].includes(saved.status)
          ? [{ key: codeKey(account, game, role, code), time, outcome: saved.status as PreviewSubmissionStatus, ...deferred }] : [];
      });
      return store.importFinished([...entries, ...completedKeys.map(key => ({ key: importKey(key), time }))]);
    },
    async claim(verifiedAccount: string, game: PreviewGame | "planet", role: PreviewRole, code: string) {
      const key = codeKey(verifiedAccount, game, role, code);
      const ambiguous = await previewHistory(verifiedAccount, game, role, code);
      if (ambiguous && !await store.pending(key)) return;
      const time = Date.now();
      if (!await store.claim([key], time)) return;
      return { finish: (outcome?: PreviewSubmissionStatus) => store.finish([key], time, outcome), release: () => store.release(key, time),
        retryAfter: (milliseconds: number, reason: "login" | "rate-limit" | "code" = "login") => store.retry([key], time, [], Date.now() + milliseconds, reason) };
    },
  };
}

export function recordedPreviewRole(gameRoles: unknown, selectedUid: string, game: PreviewGame): PreviewRole | undefined {
  const roles = normalizeGameRoles(gameRoles).filter(role => (redeemGames[game].regions as readonly string[]).includes(role.region));
  const matches = selectedUid ? roles.filter(role => role.uid === selectedUid) : roles;
  return matches.length === 1 ? matches[0] : undefined;
}

export function createPreviewRedeemRunner({ journal, legacyJournal, lookup, listProfiles, readBinding, readRoles, notify, now = Date.now, wait = (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
  requireExistingJournal = false, current, signal: scopeSignal, codeJournal, codeHistoryFiles }: Options) {
  const journalPath = resolve(journal);
  const historicalPaths = new Set((typeof legacyJournal === "string" ? [legacyJournal] : legacyJournal ?? []).map(path => resolve(path)));
  historicalPaths.delete(journalPath);
  const store = createJournal(journalPath, [...historicalPaths], requireExistingJournal, { current, signal: scopeSignal });
  const codeLedger = codeJournal ? createManualRedeemLedger(codeJournal, { current, signal: scopeSignal, historyFiles: codeHistoryFiles, previewHistoryFiles: [journalPath, ...historicalPaths] }) : undefined;
  const nextLookup = new Map<PreviewGame, number>();
  const cooldown = new Map<string, number>();
  let running: Promise<void> | undefined;

  async function redeem(profile: PreviewProfile, game: PreviewGame, current: NonNullable<ReturnType<typeof batch>>,
    recorded: Set<string>, signal?: AbortSignal) {
    const retryKey = JSON.stringify([profile.qq, profile.profileId, game, current.version]);
    if (signal?.aborted || isExpired(current.expiry, now()) || (cooldown.get(retryKey) ?? 0) > now()) return;
    if (readBinding) {
      const binding = await readBinding(profile, game, signal);
      if (!binding || !identity.test(binding.accountId) || (binding.selectedUid && !identity.test(binding.selectedUid)) ||
          signal?.aborted || isExpired(current.expiry, now())) return;
      const known = legacyBatchKey(binding.accountId, game, current.version, binding.selectedUid || "implicit");
      if (recorded.has(known)) {
        if (!codeLedger || await codeLedger.imported([known])) return;
        const saved = await store.pending(known);
        const finished = saved?.status === "finished";
        if (!finished && !deferredJournal(saved)) return;
        if (binding.recordedRole && (!binding.selectedUid || binding.recordedRole.uid === binding.selectedUid) &&
            identity.test(binding.recordedRole.uid) && (redeemGames[game].regions as readonly string[]).includes(binding.recordedRole.region)) {
          await codeLedger.importBatch(binding.accountId, game, binding.recordedRole, current.codes,
            Array.isArray(saved?.results) ? saved.results : [], Number(saved?.time) || now(), finished ? [known] : [],
            !finished && Number.isFinite(saved?.retryAt) ? { status: saved!.status as "retry-login" | "retry-rate-limit" | "retry-code", retryAt: Number(saved!.retryAt) } : undefined);
          return;
        }
      }
    }
    const access = await readRoles(profile, game, signal);
    if (!access || typeof access.accountId !== "string" || !identity.test(access.accountId)) return;
    const role = selectRole(access, game);
    if (!role) return;
    const keys = [legacyBatchKey(access.accountId, game, current.version, role.uid)];
    if (!access.selectedUid) keys.push(legacyBatchKey(access.accountId, game, current.version, "implicit"));
    const pending = await store.pending(keys[0]!);
    const time = now();
    if (signal?.aborted || isExpired(current.expiry, time)) return;
    if (keys.some(key => recorded.has(key))) {
      if (codeLedger && pending?.status === "finished" && !await codeLedger.imported(keys))
        await codeLedger.importBatch(access.accountId, game, role, current.codes, Array.isArray(pending.results) ? pending.results : [], Number(pending.time) || time, keys);
      return;
    }
    if (codeLedger && Array.isArray(pending?.results))
      await codeLedger.importBatch(access.accountId, game, role, current.codes, pending.results, Number(pending.time) || time, [],
        deferredJournal(pending) && Number.isFinite(pending.retryAt) ? { status: pending.status as "retry-login" | "retry-rate-limit" | "retry-code", retryAt: Number(pending.retryAt) } : undefined);
    if (!await store.claim(keys, time, profile, {
      codeScope: createHash("sha256").update(JSON.stringify([access.accountId, game, role.region, role.uid])).digest("hex"), version: current.version,
    })) return;
    for (const key of keys) recorded.add(key);

    const lines: string[] = [];
    const results: { codeHash: string; status: BatchCodeResult["status"] }[] = current.codes.map(code => ({
      codeHash: createHash("sha256").update(code.toLowerCase()).digest("hex"), status: "not-submitted",
    }));
    if (deferredJournal(pending) && Array.isArray(pending?.results)) {
      for (const result of results) {
        const saved = pending.results.map(record).find(entry => entry?.codeHash === result.codeHash);
        if (saved && ["succeeded", "already-used", "expired", "invalid", "unknown"].includes(String(saved.status))) result.status = saved.status as BatchCodeResult["status"];
      }
    }
    let stopped = false, throttled = false, retryAfterLogin = false, serviceRateLimited = false, confirmedThisRun = false, lastSubmissionAt: number | undefined;
    let deferredUntil: number | undefined, codePending = false;
    const active = signal ?? new AbortController().signal;
    for (const [index, code] of current.codes.entries()) {
      if (signal?.aborted) return;
      if (results[index]!.status !== "not-submitted") continue;
      if (stopped || isExpired(current.expiry, now())) {
        lines.push($t("lib.redeem-code-runner.text_8b917e12c0", { "code": code }));
        continue;
      }
      const codeClaim = await codeLedger?.claim(access.accountId, game, role, code);
      if (codeLedger && !codeClaim) {
        const existing = await codeLedger.entry(access.accountId, game, role, code);
        if (deferredJournal(existing)) {
          retryAfterLogin ||= existing?.status === "retry-login";
          throttled ||= existing?.status === "retry-rate-limit";
          if (typeof existing?.retryAt === "number" && Number.isFinite(existing.retryAt) && existing.retryAt > now()) deferredUntil = existing.retryAt;
          if (existing?.status === "retry-code") codePending = true;
          else stopped = true;
        } else if (existing?.status !== "finished") {
          codePending = true;
        } else {
          const outcome = String(existing?.outcome ?? "unknown");
          results[index]!.status = Object.hasOwn(redeemResultText, outcome) ? outcome as PreviewSubmissionStatus : "unknown";
        }
        continue;
      }
      let status: PreviewSubmissionStatus = "unknown", attempted = false;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (lastSubmissionAt !== undefined) {
            const pause = Math.max(0, 6_000 - (now() - lastSubmissionAt));
            if (pause) await wait(pause, active);
          }
          if (active.aborted) return;
          const remaining = current.expiry === null ? submissionTimeout : current.expiry - now();
          if (remaining <= 0) break;
          const deadline = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
          const request = signal ? AbortSignal.any([signal, deadline]) : deadline;
          status = "unknown";
          attempted = true;
          lastSubmissionAt = now();
          try {
            const result = await access.submit(code, role, request);
            if (Object.hasOwn(redeemResultText, result?.status)) status = result.status;
            retryAfterLogin ||= result?.retryAfterLogin === true && status === "blocked";
            serviceRateLimited ||= result?.serviceRateLimited === true && status === "rate-limited";
          } catch { /* A result may have been lost after the request reached the server. */ }
          if (status !== "rate-limited" || serviceRateLimited) break;
        }
      } finally { if (!attempted) await codeClaim?.release(); }
      if (!attempted) {
        lines.push($t("lib.redeem-code-runner.text_8b917e12c0", { "code": code }));
        continue;
      }
      results[index]!.status = status;
      if (codeClaim) {
        if ((status === "blocked" && retryAfterLogin) || status === "rate-limited") await codeClaim.retryAfter(expiryBackoff, retryAfterLogin ? "login" : "rate-limit");
        else await codeClaim.finish(status);
      }
      confirmedThisRun ||= status === "succeeded" || status === "already-used";
      if (status !== "unknown") lines.push(`${code}：${redeemResultText[status]}`);
      throttled = status === "rate-limited";
      stopped = status === "blocked" || status === "unknown" || throttled;
    }
    if (signal?.aborted) return;
    if (retryAfterLogin) {
      const retryAt = deferredUntil ?? now() + expiryBackoff;
      if (!await store.retry(keys, time, results, retryAt)) return;
      cooldown.set(retryKey, retryAt);
    } else if (throttled) {
      const retryAt = deferredUntil ?? now() + expiryBackoff;
      if (!await store.retry(keys,time,results,retryAt,"rate-limit")) return;
      cooldown.set(retryKey, retryAt);
    } else if (codePending) {
      const retryAt = deferredUntil ?? now() + maxQuietLookup;
      if (!await store.retry(keys, time, results, retryAt, "code")) return;
      cooldown.set(retryKey, retryAt);
    } else if (!await store.finish(keys, time, undefined, results)) return;
    if (!lines.length || !confirmedThisRun) return serviceRateLimited;
    const reply = $t("lib.redeem-code-runner.text_20218dea25", { "name": redeemGames[game].name, "version": current.version, "profileId": profile.profileId, "uid": role.uid, "value5": lines.join("\n") });
    if (access.notify) await access.notify(reply, signal);
    else await notify?.(profile, reply, signal);
    return serviceRateLimited;
  }

  function scan(signal?: AbortSignal, onError?: (diagnostic: string) => void) {
    return running ??= (async () => {
      if (signal?.aborted) return;
      const available = (await listProfiles(signal)).filter(profile => profile.games.length);
      if (signal?.aborted || !available.length) return;
      const { profiles, recorded } = await store.inventory(available, now());
      if (signal?.aborted || !profiles.length) return;
      for (const game of Object.keys(redeemGames) as PreviewGame[]) {
        if (signal?.aborted) return;
        const subscribers = profiles.filter(profile => profile.games.includes(game));
        if (!subscribers.length || (nextLookup.get(game) ?? 0) > now()) continue;
        let value: unknown;
        try { value = await lookup(game, signal); }
        catch (error) {
          if (!signal?.aborted) onError?.($t("lib.redeem-code-runner.text_08b9ce38fb", { "name": redeemGames[game].name, "value2": requestFailure(error) }));
          continue;
        }
        if (signal?.aborted) return;
        const checked = now();
        const info = record(value);
        if (info?.status !== "available" && typeof info?.startAt === "number" && info.startAt > checked) nextLookup.set(game, Math.min(info.startAt, checked + maxQuietLookup));
        else if (info?.status === "expired" || info?.status === "unavailable") nextLookup.set(game, checked + expiryBackoff);
        const current = batch(value, game, checked);
        if (!current) continue;
        for (const profile of subscribers) {
          if (signal?.aborted || isExpired(current.expiry, now())) break;
          try { if (await redeem(profile, game, current, recorded, signal)) {
            nextLookup.set(game,now()+expiryBackoff);
            break;
          } }
          catch (error) {
            if (!signal?.aborted) onError?.($t("lib.redeem-code-runner.text_adc4a5b606", { "name": redeemGames[game].name, "version": current.version, "value3": requestFailure(error) }));
          }
        }
      }
    })().finally(() => { running = undefined; });
  }

  return { scan, hasHistory: store.hasHistory };
}
