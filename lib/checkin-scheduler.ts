import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import {
  checkinScheduleClock, checkinScheduleMinute, generateCheckinSchedulePlan, legacyUnconfirmedStage, reconcileCheckinSchedulePlan,
  type CheckinCommunityWriteStatus, type CheckinGameWriteStatus, type CheckinScheduleConfig, type CheckinScheduleEntry, type CheckinScheduleGame, type CheckinScheduleProfile,
} from "./checkin-schedule-plan.ts";
import type { createCheckinScheduleStore } from "./checkin-schedule-store.ts";
import type { MessageReply } from "./messages.ts";

const stages = ["precheck", "refresh", "runner", "checkin", "schedule"] as const;

export interface CheckinRetryTargets {
  readonly forums: readonly string[];
  readonly games?: readonly CheckinScheduleGame[];
}

export interface CheckinRetryRequest extends CheckinRetryTargets {
  readonly emptyGames?: readonly CheckinScheduleGame[];
  readonly confirmedRevision?: string | null;
  readonly otherFailure: boolean;
  readonly accountKey: string;
}

interface CheckinScheduledCompletion {
  readonly status: "complete";
  readonly ok: boolean;
  readonly stage: typeof stages[number];
  readonly reply?: MessageReply;
  readonly revision?: string;
  readonly confirmedToday?: boolean;
  readonly retryCommunity?: CheckinRetryRequest;
}

export type CheckinScheduledOutcome = { readonly status: "busy" } | CheckinScheduledCompletion;

export class CheckinScheduleWriteError extends Error {}

export interface CheckinScheduledRunContext {
  readonly date: string;
  readonly signal: AbortSignal;
  readonly verifyDay: () => void;
  readonly communityRetryForums?: readonly string[];
  readonly gameRetryKeys?: readonly CheckinScheduleGame[];
  readonly gameRetryEmptyKeys?: readonly CheckinScheduleGame[];
  readonly retryConfirmedRevision?: string | null;
  readonly communityAccountKey?: string;
  readonly communityWrites?: {
    readonly previous: NonNullable<CheckinScheduleEntry["communityWrites"]>;
    readonly start: (forum: string, accountKey?: string) => Promise<void>;
    readonly settle: (forum: string, status: Exclude<CheckinCommunityWriteStatus, "pending">) => Promise<void>;
  };
  readonly gameWrites?: {
    readonly previous: NonNullable<CheckinScheduleEntry["gameWrites"]>;
    readonly accountKey?: string;
    readonly unknown: boolean;
    readonly start: (target: string, accountKey: string) => Promise<void>;
    readonly settle: (target: string, status: Exclude<CheckinGameWriteStatus, "pending">, accountKey: string) => Promise<void>;
  };
}

interface CheckinRetryAttempt extends CheckinRetryTargets {
  readonly number: number;
}

interface SchedulerOptions {
  readonly scopedOwner?: string;
  readonly store: Pick<ReturnType<typeof createCheckinScheduleStore>, "update" | "withExecutionLock">;
  readonly config: CheckinScheduleConfig;
  readonly listProfiles: (signal: AbortSignal) => Promise<readonly CheckinScheduleProfile[]>;
  // Recheck the live registration and revision before side effects. If stale, return busy.
  readonly runProfile: (entry: CheckinScheduleEntry, context: CheckinScheduledRunContext) => Promise<CheckinScheduledOutcome>;
  readonly onComplete?: (entry: CheckinScheduleEntry, result: CheckinScheduledCompletion,
    retry?: CheckinRetryAttempt) => void | Promise<void>;
  readonly now?: () => Date | number;
  readonly random?: () => number;
}

interface TickResult {
  readonly date: string;
  readonly status: "disabled" | "locked" | "complete" | "interrupted";
  readonly completed: number;
  readonly deferred: number;
  readonly entries: readonly CheckinScheduleEntry[];
}

function sameProfile(left: CheckinScheduleEntry, right: CheckinScheduleEntry) {
  return left.qq === right.qq && left.profileId === right.profileId;
}

function due(entry: CheckinScheduleEntry, date: string, at: number) {
  if (entry.done || entry.runningAt || entry.manualOnly) return false;
  const retry = entry.communityRetry;
  if (retry) {
    const next = Date.parse(retry.nextAt);
    return retry.verifiedUnsent === true && next <= at && checkinScheduleClock(next).date === date;
  }
  return checkinScheduleMinute(entry.time) <= checkinScheduleClock(at).minute;
}

function nextAttempt(date: string, started: number, settled: number, isRetry: boolean, attempts: number) {
  const cutoff = Date.parse(`${date}T23:50:00+08:00`);
  if (isRetry && started >= cutoff) return;
  const delays = [10, 60, 180];
  const next = settled < cutoff ? Math.min(settled + (delays[attempts] ?? 360) * 60_000, cutoff)
    : Date.parse(`${date}T23:59:00+08:00`);
  if (next > settled) return new Date(next).toISOString();
}

function clearRunning(entry: CheckinScheduleEntry): CheckinScheduleEntry {
  if (entry.stage === legacyUnconfirmedStage) return entry;
  const { runningAt: _runningAt, ...rest } = entry;
  return entry.runningAt && entry.gameWrites === undefined ? { ...rest, gameWritesUnknown: true } : rest;
}

type CheckinJournals = Pick<CheckinScheduledRunContext, "communityAccountKey" | "communityWrites" | "gameWrites">;
type UpdateJournal = (change: (entry: CheckinScheduleEntry) => CheckinScheduleEntry) => Promise<void>;

function checkinWriteJournals(initial: CheckinScheduleEntry, update: UpdateJournal, manual = false): CheckinJournals {
  async function community(forum: string, status: CheckinCommunityWriteStatus, accountKey?: string) {
    try {
      await update(entry => {
        const previous = entry.communityWrites?.[forum];
        const retry = (previous === "retryable" && (manual || initial.communityRetry?.forums.includes(forum))) ||
          (previous === "rejected" && manual);
        if ((status === "pending" ? previous !== undefined && !retry : previous !== "pending") ||
            (accountKey && entry.communityWriteAccount && accountKey !== entry.communityWriteAccount)) {
          throw new Error($t("lib.checkin-scheduler.text_caa544edcc"));
        }
        return { ...entry, communityWrites: { ...entry.communityWrites, [forum]: status },
          ...(accountKey && { communityWriteAccount: accountKey }) };
      });
    } catch {
      throw new CheckinScheduleWriteError($t("lib.checkin-scheduler.text_697f87f16f"));
    }
  }
  async function game(target: string, status: CheckinGameWriteStatus, accountKey: string) {
    try {
      await update(entry => {
        const previous = entry.gameWrites?.[target];
        const allowed = status === "pending" ? !entry.gameWritesUnknown && (previous === undefined || (previous === "rejected" && manual))
          : previous === "pending" || (status === "confirmed" && previous === "unconfirmed");
        if (!allowed || (entry.gameWriteAccount && entry.gameWriteAccount !== accountKey)) {
          throw new Error($t("lib.checkin-scheduler.text_ef0ae0ed13"));
        }
        return { ...entry, gameWriteAccount: accountKey, gameWrites: { ...entry.gameWrites, [target]: status } };
      });
    } catch {
      throw new CheckinScheduleWriteError($t("lib.checkin-scheduler.text_e298d3467d"));
    }
  }
  return {
    communityAccountKey: initial.communityRetry?.accountKey ?? initial.communityWriteAccount,
    communityWrites: { previous: initial.communityWrites ?? {}, start: (forum, owner) => community(forum, "pending", owner), settle: community },
    gameWrites: { previous: initial.gameWrites ?? {}, accountKey: initial.gameWriteAccount, unknown: initial.gameWritesUnknown === true,
      start: (target, owner) => game(target, "pending", owner), settle: game },
  };
}

export async function withManualCheckinJournals<Result>(
  store: Pick<ReturnType<typeof createCheckinScheduleStore>, "read" | "update" | "withExecutionLock">,
  qq: string, profileId: number, signal: AbortSignal,
  run: (context: CheckinJournals & { readonly verifyDay: () => void; readonly recordCompletion: (revision?: string) => Promise<void> }) => Promise<Result>,
  now = Date.now,
) {
  const started = now();
  const clock = checkinScheduleClock(started);
  const { date } = clock;
  function verifyDay() {
    signal.throwIfAborted();
    if (checkinScheduleClock(now()).date !== date) throw new DOMException($t("lib.checkin-scheduler.text_769e074f50"), "AbortError");
  }
  return store.withExecutionLock(date, async () => {
    verifyDay();
    const dormant: CheckinScheduleEntry = { qq, profileId, name: "", time: clock.time, mode: "fixed", notified: false,
      done: false, gameWrites: {}, manualOnly: true };
    const locate = (entries: readonly CheckinScheduleEntry[]) => entries.find(item => sameProfile(item, dormant));
    const initial = locate((await store.read(date))?.entries ?? []) ?? dormant;
    if (initial.stage === legacyUnconfirmedStage) throw new CheckinScheduleWriteError($t("lib.checkin-scheduler.text_1dca111258"));
    const update: UpdateJournal = async change => {
      await store.update(date, previous => {
        verifyDay();
        const plan = previous ?? { ...generateCheckinSchedulePlan({ date, now: started }), manualSeed: true as const };
        const stored = locate(plan.entries);
        if (stored?.stage === legacyUnconfirmedStage) throw new Error($t("lib.checkin-scheduler.text_1dca111258"));
        const entry = stored ?? dormant;
        const next = change(stored?.runningAt && stored.gameWrites === undefined ? { ...entry, gameWritesUnknown: true } : entry);
        const entries = stored ? plan.entries.map(item => item === stored ? next : item) : [...plan.entries, next];
        return { plan: { ...plan, entries }, result: undefined };
      });
    };
    const journal = checkinWriteJournals(clearRunning(initial), update, true);
    return run({ ...journal, verifyDay,
      recordCompletion: revision => update(entry => ({ ...entry, completedRevision: revision ?? null })),
    });
  });
}

export function createCheckinScheduler({ store, config, listProfiles, runProfile, onComplete, now = Date.now, random, scopedOwner }: SchedulerOptions) {
  async function tick(shutdown?: AbortSignal, { communityRetriesOnly = false } = {}): Promise<TickResult> {
    const started = now();
    const clock = checkinScheduleClock(started);
    const { date } = clock;
    let completed = 0;
    let deferred = 0;
    const entries: CheckinScheduleEntry[] = [];
    const result = (status: TickResult["status"]): TickResult => ({ date, status, completed, deferred, entries });
    if (shutdown?.aborted) return result("interrupted");
    if (config.enable === false) return result("disabled");

    const day = new AbortController();
    const midnight = Date.parse(`${clock.tomorrow}T00:00:00+08:00`);
    const expiry = setTimeout(() => day.abort(), midnight - Number(started));
    expiry.unref();
    const signal = shutdown ? AbortSignal.any([shutdown, day.signal]) : day.signal;
    function verifyDay() {
      if (checkinScheduleClock(now()).date !== date) day.abort();
      signal.throwIfAborted();
    }
    const context = { date, signal, verifyDay };
    try {
      const lock = await store.withExecutionLock(date, async () => {
        verifyDay();
        const profiles = await listProfiles(signal);
        const enabledProfiles = new Set(profiles.filter(profile => profile.enabled).map(profile => `${profile.qq}/${profile.profileId ?? 1}`));
        const planned = await store.update(date, previous => {
          verifyDay();
          if (communityRetriesOnly) {
            const plan = previous && { ...previous, entries: previous.entries.map(entry =>
              entry.communityRetry?.verifiedUnsent ? clearRunning(entry) : entry) };
            return { plan, result: plan };
          }
          const observed = now();
          const valid = previous && { ...previous, entries: previous.entries.map(clearRunning) };
          const plan = valid
            ? reconcileCheckinSchedulePlan(valid, { config, profiles, now: observed, scopedOwner })
            : generateCheckinSchedulePlan({ config, profiles, now: observed, date, random, scopedOwner });
          return { plan, result: plan };
        });
        for (const pending of planned?.entries ?? []) {
          verifyDay();
          if (communityRetriesOnly && !pending.communityRetry?.verifiedUnsent) continue;
          if (!due(pending, date, Number(now())) || !enabledProfiles.has(`${pending.qq}/${pending.profileId}`)) continue;
          const claim = await store.update<CheckinScheduleEntry | undefined>(date, plan => {
            verifyDay();
            const at = Number(now());
            const entry = plan?.entries.find(item => sameProfile(item, pending));
            if (!plan || !entry || !due(entry, date, at) ||
                (communityRetriesOnly && !entry.communityRetry?.verifiedUnsent)) return { result: undefined };
            const running = { ...entry, runningAt: checkinScheduleClock(at).iso, gameWrites: entry.gameWrites ?? {} };
            return { plan: { ...plan, entries: plan.entries.map(item => item === entry ? running : item) }, result: running };
          });
          if (!claim) continue;
          verifyDay();
          const journal = checkinWriteJournals(claim, async change => {
            await store.update(date, plan => {
              verifyDay();
              const entry = plan?.entries.find(item => sameProfile(item, claim));
              if (!plan || !entry || entry.runningAt !== claim.runningAt || entry.done) {
                throw new Error($t("lib.checkin-scheduler.text_4c790b35a6"));
              }
              const next = change(entry);
              return { plan: { ...plan, entries: plan.entries.map(item => item === entry ? next : item) }, result: undefined };
            });
          });
          let outcome: CheckinScheduledOutcome;
          try {
            outcome = await runProfile(claim, {
              ...context,
              communityRetryForums: claim.communityRetry?.forums,
              gameRetryKeys: claim.communityRetry?.games,
              gameRetryEmptyKeys: claim.communityRetry?.emptyGames,
              retryConfirmedRevision: claim.communityRetry?.confirmedRevision,
              ...journal,
            });
          } catch {
            // The request may have been sent. Leave the claim for a later read-backed recovery.
            return result("interrupted");
          }
          verifyDay();
          if (outcome?.status !== "busy" &&
              (outcome?.status !== "complete" || typeof outcome.ok !== "boolean" || !stages.includes(outcome.stage))) {
            return result("interrupted");
          }
          const settled = await store.update<CheckinScheduleEntry | undefined>(date, plan => {
            verifyDay();
            const entry = plan?.entries.find(item => sameProfile(item, claim));
            if (!plan || !entry || entry.runningAt !== claim.runningAt || entry.done) return { result: undefined };
            const ready = clearRunning(entry);
            if (outcome.status === "busy") {
              // A due retry must not remain overdue while the profile is busy:
              // the default minute tick would reclaim it every minute. Do not
              // consume a retry attempt, and keep the final same-day opportunity.
              const retry = ready.communityRetry;
              const at = Number(now());
              const nextAt = Math.min(at + 10 * 60_000, Date.parse(`${date}T23:59:00+08:00`));
              const deferred = retry?.verifiedUnsent && nextAt > at
                ? { ...ready, communityRetry: { ...retry, nextAt: new Date(nextAt).toISOString() } }
                : ready;
              return { plan: { ...plan, entries: plan.entries.map(item => item === entry ? deferred : item) }, result: deferred };
            }
            const { communityRetry: previous, completedRevision: _completedRevision, ...settledEntry } = ready;
            const at = Number(now());
            const attempts = previous ? previous.attempts + 1 : 0;
            const requested = outcome.retryCommunity;
            const nextAt = requested && (requested.forums.length || requested.games?.length)
              ? nextAttempt(date, Date.parse(claim.runningAt!), at, !!previous, attempts) : undefined;
            const unresolvedWrite = settledEntry.gameWritesUnknown ||
              [...Object.values(settledEntry.gameWrites ?? {}), ...Object.values(settledEntry.communityWrites ?? {})]
                .some(status => status === "pending" || status === "unconfirmed");
            const ok = outcome.ok && outcome.confirmedToday !== false && !previous?.otherFailure && !nextAt && !unresolvedWrite;
            const next: CheckinScheduleEntry = {
              ...settledEntry, done: !nextAt, stage: outcome.stage, ok,
              ...(_completedRevision !== undefined && { completedRevision: null }),
              ...(ok && outcome.confirmedToday && outcome.revision && { completedRevision: outcome.revision }),
              ...(nextAt && requested ? { communityRetry: {
                forums: requested.forums, ...(requested.games?.length && { games: requested.games }),
                ...(requested.emptyGames?.length && { emptyGames: requested.emptyGames }),
                ...(requested.confirmedRevision !== undefined && { confirmedRevision: requested.confirmedRevision }),
                attempts, nextAt, verifiedUnsent: true, accountKey: requested.accountKey,
                otherFailure: Boolean(previous?.otherFailure || requested.otherFailure),
              } } : { doneAt: checkinScheduleClock(at).iso }),
              message: nextAt ? requested?.games?.length ? $t("lib.checkin-scheduler.text_014eb113d7") : $t("lib.checkin-scheduler.text_6e9def73a6") : ok ? $t("lib.checkin-scheduler.text_a2b66421c0") : $t("lib.checkin-scheduler.text_5aeb802f66"),
            };
            return { plan: { ...plan, entries: plan.entries.map(item => item === entry ? next : item) }, result: next };
          });
          if (!settled) continue;
          if (outcome.status === "busy" || !settled.done) {
            deferred++;
          } else completed++;
          if (outcome.status === "busy") continue;
          entries.push(settled);
          verifyDay();
          try {
            const retry = claim.communityRetry;
            await onComplete?.(settled, outcome, retry && {
              forums: retry.forums, ...(retry.games?.length && { games: retry.games }), number: retry.attempts + 1,
            });
          } catch {
            // Delivery failure cannot reopen a saved check-in.
          }
        }
        return result("complete");
      });
      return lock.acquired ? lock.value : result("locked");
    } catch (error) {
      if (signal.aborted) return result("interrupted");
      throw error;
    } finally {
      clearTimeout(expiry);
    }
  }
  return { tick };
}
