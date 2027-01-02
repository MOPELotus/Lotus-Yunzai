import { readAuthorizedCloudWallet } from "./cloud-game-session.ts";
import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { CaptchaBusinessRejectedError, getDefaultCaptchaSolver, withoutReadRetries } from "@lotus-yunzai/hoyo-client";
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createProfileStore, MAX_PROFILE_ID, ProfileError, profileCookieAccountId, type ProfileAccountContext } from "@lotus-yunzai/account";
import { CloudAuthError, BbsCheckinRequestError, BbsMissionUnavailableError, CloudGenshinWalletError, CloudZzzWalletError, createProfileHoyoClient, GameCheckinChallengeError, GameRecordRequestError,
  HoyoRequestError, type BbsCheckinForum, type BbsMissionState, type CnGameCheckinSource } from "@lotus-yunzai/hoyo-client";
import { renderCheckinReceiptCard, type CheckinReceiptCardModel } from "@lotus-yunzai/skia/checkin-receipt";
import type { CheckinAuditEntry, createCheckinAudit } from "./checkin-audit.ts";
import type { CommandModule } from "./commands.ts";
import type { createManualCaptchaRelay } from "./captcha/manual-relay.ts";
import { runGameCheckinSequence, type CheckinSequence, type GameCheckinResult } from "./game-checkin-sequence.ts";
import { checkinScheduleClock, legacyGameWriteKey, type CheckinScheduleGame } from "./checkin-schedule-plan.ts";
import type { createCheckinScheduleStore } from "./checkin-schedule-store.ts";
import { CheckinScheduleWriteError, withManualCheckinJournals, type CheckinRetryRequest, type CheckinScheduledRunContext } from "./checkin-scheduler.ts";
import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";
import { segment, type MessageReply } from "./messages.ts";

const manual = /^#(?:测试签到|开始签到|手动签到|补签)([1-9]\d{0,2})?$/u;
const namedManual = /^#*(米游社|mys|社区)?([^#\s]+)签到([1-9]\d{0,2})?$/u;
const namedGames = new Map<string, CheckinScheduleGame>([
  ["原神", "genshin"],
  ["星铁", "honkai_sr"], ["穹轨", "honkai_sr"], ["崩坏星穹铁道", "honkai_sr"], ["sr", "honkai_sr"],
  ["绝区零", "zzz"], ["zzz", "zzz"],
  ["星布谷地", "planet"], ["星谷", "planet"], ["planet", "planet"], ["petitplanet", "planet"],
  ["崩三", "honkai3rd"], ["崩坏3", "honkai3rd"], ["崩崩崩", "honkai3rd"], ["bh3", "honkai3rd"],
  ["崩二", "honkai2"], ["崩坏2", "honkai2"], ["崩崩", "honkai2"], ["bh2", "honkai2"],
  ["未定", "tears_of_themis"], ["未定事件簿", "tears_of_themis"], ["事件簿", "tears_of_themis"],
]);
const namedForums = new Map<string, BbsCheckinForum>([
  ["崩坏3", "1"], ["原神", "2"], ["崩坏2", "3"], ["未定事件簿", "4"], ["大别野", "5"], ["崩坏星穹铁道", "6"], ["绝区零", "8"], ["星布谷地", "10"], ["星谷", "10"],
]);
type ManualTarget = { readonly kind: "game"; readonly game: CheckinScheduleGame } |
  { readonly kind: "community"; readonly forum: BbsCheckinForum };

export function namedCheckinCommand(message: string): { readonly profileId: number; readonly target: ManualTarget } | undefined {
  const named = namedManual.exec(message);
  if (!named) return;
  const [, community, name, profile] = named;
  const profileId = Number(profile ?? 1);
  if (community) {
    const forum = namedForums.get(name!);
    if (forum) return { profileId, target: { kind: "community", forum } };
  } else {
    const game = namedGames.get(name!);
    if (game) return { profileId, target: { kind: "game", game } };
  }
}

const targets = {
  genshin: "gs", honkai_sr: "sr", zzz: "zzz", tears_of_themis: "nxx", honkai3rd: "bh3", honkai2: "bh2", planet: "hyg",
} as const satisfies Readonly<Record<CheckinScheduleGame, CnGameCheckinSource["game"]>>;
const labels = [
  [$t("lib.game-checkin-commands.text_d1597c51ed"), "genshin", "2"], [$t("lib.game-checkin-commands.text_7deeae4b7e"), "honkai2", "3"], [$t("lib.game-checkin-commands.text_6d3d8653d7"), "honkai3rd", "1"],
  [$t("lib.game-checkin-commands.text_a6e4fbed57"), "tears_of_themis", "4"], [$t("lib.game-checkin-commands.text_102f77a733"), "", "5"], [$t("lib.game-checkin-commands.text_a2927891f0"), "honkai_sr", "6"],
  [$t("lib.game-checkin-commands.text_b1110352c9"), "zzz", "8"], [$t("lib.game-checkin-commands.text_467c7ad0b9"), "hna", "9"], [$t("lib.game-checkin-commands.text_6f70b509e8"), "planet", "10"],
] as const;
const gameDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const changed = $t("lib.game-checkin-commands.text_0f8bfc9c7b");
type Settings = Awaited<ReturnType<ReturnType<typeof createProfileStore>["checkinSettings"]>>;
type CheckinCount = keyof NonNullable<CheckinAuditEntry["counts"]>;
type ManualRelay = Pick<ReturnType<typeof createManualCaptchaRelay>, "register" | "readResult">;
type CheckinRun = { readonly status: "busy"; readonly reply?: MessageReply } |
  { readonly status: "complete"; readonly stage: CheckinAuditEntry["stage"]; readonly ok: boolean;
    readonly reply?: MessageReply; readonly revision?: string;
    readonly confirmedToday?: boolean;
    readonly retryCommunity?: CheckinRetryRequest };

function completedRun(stage: CheckinAuditEntry["stage"], ok: boolean, reply?: MessageReply, revision?: string,
  retryCommunity?: Extract<CheckinRun, { status: "complete" }>["retryCommunity"]): Extract<CheckinRun, { status: "complete" }> {
  return { status: "complete", stage, ok, reply, revision, retryCommunity };
}

const cloudRows = { genshin: "genshin", honkai_sr: "starrail", zzz: "zzz" } as const;
function cloudForRow(key: string) { return cloudRows[key as keyof typeof cloudRows]; }

function rowsFor(settings: Settings) {
  return labels.map(([label, key, forum]) => {
    let gamePending = Boolean(key && settings.games[key]?.enabled);
    let communityPending = settings.communityForums.includes(forum);
    let game = key ? (gamePending ? $t("lib.game-checkin-commands.text_231fe22042") : $t("lib.game-checkin-commands.text_3fd47edce4")) : $t("lib.game-checkin-commands.text_484d556139");
    let community = communityPending ? $t("lib.game-checkin-commands.text_231fe22042") : $t("lib.game-checkin-commands.text_3fd47edce4");
    const cloudKey = cloudForRow(key);
    let cloud = cloudKey ? settings.cloudGames[cloudKey] ? $t("lib.game-checkin-commands.text_231fe22042")
      : $t("lib.game-checkin-commands.cloud-disabled") : "—";
    return {
      label, key, forum,
      get cloudEnabled() { return Boolean(cloudKey && settings.cloudGames[cloudKey]); },
      get cloud() { return cloud; },
      set cloud(value: string) { cloud = value; },
      get gamePending() { return gamePending; },
      get communityPending() { return communityPending; },
      get game() { return game; },
      set game(value: string) { game = value; gamePending = false; },
      get community() { return community; },
      set community(value: string) { community = value; communityPending = false; },
    };
  });
}

function bbsIssue(error: unknown) {
  if (error instanceof CaptchaBusinessRejectedError) return error.message;
  if (error instanceof BbsCheckinRequestError) return error.message;
  if (error instanceof HoyoRequestError && error.code === "invalid-input") return error.message;
  return $t("lib.game-checkin-commands.text_7ae7a2707b");
}

function bbsReadMayRetry(error: unknown) {
  if (error instanceof BbsCheckinRequestError) return error.reason === "rate-limited";
  return error instanceof HoyoRequestError && (error.code === "transport" ||
    (error.code === "http" && (error.status === 403 || (error.status !== undefined && error.status >= 500))));
}

function checkinRoleReadMayRetry(error: unknown): error is HoyoRequestError {
  return error instanceof HoyoRequestError && (error.code === "transport" || (error.code === "http" &&
    (error.status === 410 || error.status === 429 || error.status === 403 || (error.status !== undefined && error.status >= 500))));
}

function bbsPoints(state: BbsMissionState, receivedBefore?: number) {
  const lines: string[] = [];
  if (receivedBefore !== undefined && state.receivedPoints !== undefined && state.receivedPoints >= receivedBefore) {
    lines.push($t("lib.game-checkin-commands.text_b6f4a0ed1b", { "value1": state.receivedPoints - receivedBefore }));
  }
  if (state.totalPoints !== undefined) lines.push($t("lib.game-checkin-commands.text_a38c404360", { "totalPoints": state.totalPoints }));
  if (state.receivedPoints !== undefined) {
    lines.push($t("lib.game-checkin-commands.text_98b7799b87", { "receivedPoints": state.receivedPoints, "value2": state.todayTotalPoints === undefined ? "" : `/${state.todayTotalPoints}` }));
  }
  return lines.join("\n");
}

function httpDetails(error: unknown) {
  const status = error instanceof HoyoRequestError ? error.status : undefined;
  const retcode = error instanceof HoyoRequestError ? error.retcode : undefined;
  return [
    ...(status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? [`HTTP ${status}`] : []),
    ...(retcode !== undefined && Number.isSafeInteger(retcode) ? [`retcode=${retcode}`] : []),
  ].join(" ");
}

export function gameCheckinOutcome(rows: readonly GameCheckinResult[], officialClient = $t("lib.game-checkin-commands.text_6ca05b2485")) {
  const unconfirmed = rows.filter(row => row.status === "unconfirmed").length;
  const failed = rows.filter(row => row.status === "failed").length;
  const firstBind = rows.filter(row => row.status === "first-bind").length;
  const signed = rows.filter(row => row.status === "signed").length;
  const reasons = new Set<string>();
  for (const row of rows) {
    if (row.status !== "failed") continue;
    if (!(row.error instanceof GameRecordRequestError)) {
      const error = row.error;
      const reason = error instanceof CaptchaBusinessRejectedError ? $t("lib.game-checkin-commands.text_68da06d2ec", { officialClient }) :
        error instanceof HoyoRequestError && error.code === "transport" ? $t("lib.game-checkin-commands.network") :
        error instanceof HoyoRequestError && error.code === "response" ? $t("lib.game-checkin-commands.response") :
        error instanceof HoyoRequestError && (error.code === "api" || error.code === "http") ? $t("lib.game-checkin-commands.request") :
        $t("lib.game-checkin-commands.text_83f284063b");
      const details = httpDetails(error);
      reasons.add(details ? `${reason}（${details}）` : reason);
      continue;
    }
    reasons.add({ risk: $t("lib.game-checkin-commands.text_68da06d2ec", { "officialClient": officialClient }), expired: $t("lib.game-checkin-commands.text_18cfa9fd55"), "rate-limited": $t("lib.game-checkin-commands.text_4ca522dfe8"),
      account: $t("lib.game-checkin-commands.text_0adc48c24f") }[row.error.reason]);
  }
  const unsent = (firstBind ? [$t("lib.game-checkin-commands.text_285cb231e6", { "officialClient": officialClient })] : []).concat([...reasons]);
  if (unconfirmed) return { label: $t("lib.game-checkin-commands.text_c098e854e6"), reason: [$t("lib.game-checkin-commands.text_0e7f6f8bdf", { "officialClient": officialClient }), ...unsent].join("，"), genericFailure: false };
  if (failed || firstBind) return {
    label: failed ? $t("lib.game-checkin-commands.text_28384d7afd") : $t("lib.game-checkin-commands.text_08fcbb5ef4"),
    reason: [...unsent, ...(signed ? [$t("lib.game-checkin-commands.text_d24d228628", { "signed": signed })] : [])].join("，") || $t("lib.game-checkin-commands.text_83f284063b"),
    genericFailure: reasons.size === 1 && reasons.has($t("lib.game-checkin-commands.text_83f284063b")) && !firstBind && !signed,
  };
  return { label: signed ? $t("lib.game-checkin-commands.text_053461ce86") : $t("lib.game-checkin-commands.text_f28461bb49"), genericFailure: false };
}

export function gameCheckinCommands(directory: string | undefined, lifecycleSignal: AbortSignal,
  { profiles: providedProfiles, profileScope, makeClient = createProfileHoyoClient, transport, renderReceipt = renderCheckinReceiptCard, manualRelay, audit, scheduleStore, prepareDevice,
    waitForReadRetry = (milliseconds, signal) => setTimeout(milliseconds, undefined, { signal }) }: {
    readonly profiles?: ReturnType<typeof createProfileStore>;
    readonly profileScope?: GameCommandIdentity;
    readonly makeClient?: typeof createProfileHoyoClient;
    readonly transport?: Parameters<typeof createProfileHoyoClient>[1];
    readonly renderReceipt?: typeof renderCheckinReceiptCard;
    readonly manualRelay?: () => ManualRelay | undefined;
    readonly audit?: Pick<ReturnType<typeof createCheckinAudit>, "append">;
    readonly scheduleStore?: ReturnType<typeof createCheckinScheduleStore>;
    readonly prepareDevice?: (qq: string, profileId: number) => Promise<unknown>;
    readonly waitForReadRetry?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  } = {}) {
  if (profileScope && (!isScopedBusinessIdentity(profileScope) || !profileScope.current())) throw new DOMException("profile-scope-invalid", "AbortError");
  if (profileScope) lifecycleSignal = AbortSignal.any([lifecycleSignal, profileScope.signal]);
  const profiles = profileScope?.store ?? providedProfiles ?? createProfileStore(directory);
  const verifyOwner = async (qq: string) => {
    lifecycleSignal.throwIfAborted();
    if (profileScope) {
      await profileScope.verify();
      if (qq !== profileScope.owner) throw new DOMException("profile-scope-owner-invalid", "AbortError");
    }
  };
  const client = makeClient(profiles, transport);
  const active = new Set<string>();
  const batchUsers = new Set<string>();
  const activeOverseas = new Set<string>();
  const overseasDeviceId = crypto.randomUUID();
  const cloudDeviceId = crypto.randomUUID();

  async function retryRead<Value>(read: () => Promise<Value>, signal: AbortSignal, mayRetry: (error: unknown) => boolean) {
    const delays = [5_000, 15_000];
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await withoutReadRetries(read);
      } catch (error) {
        const delay = delays[attempt];
        if (delay === undefined || !mayRetry(error) || (error instanceof HoyoRequestError && error.status === 429)) throw error;
        await waitForReadRetry(delay, signal);
      }
    }
  }

  async function receipt(settings: Settings, profileId: number, rows: CheckinReceiptCardModel["rows"],
    notes: readonly string[], { points, cloud, cloudHasZzz = false, textOnly }: { readonly points?: string; readonly cloud?: string;
      readonly cloudHasZzz?: boolean;
      readonly textOnly?: boolean } = {}) {
    const extras = [points, cloud].filter(Boolean).join("\n");
    const text = () => [$t("lib.game-checkin-commands.text_896112d097", { "profileId": profileId }), ...rows.map(({ label, game, community, cloud }) =>
      $t("lib.game-checkin-commands.text_ab750459d3", { "label": label, "game": game, "community": community }) +
        (cloud ? " · " + $t("lib.game-checkin-commands.cloud-text-cell", { value: cloud }) : "")), ...notes, ...(extras ? [extras] : [])].join("\n");
    if (textOnly) return text();
    try {
      const detail: CheckinReceiptCardModel["detail"] = notes.length
        ? { title: $t("lib.game-checkin-commands.text_28384d7afd"), message: [notes.join("\n").slice(0, 180), cloud].filter(Boolean).join("\n") }
        : extras ? { title: points ? $t("lib.game-checkin-commands.text_3f1ac515d8") : cloudHasZzz ? $t("lib.game-checkin-commands.cloud-title") : $t("lib.game-checkin-commands.text_8d17468984"), message: extras } : undefined;
      const { png } = await renderReceipt({ displayName: profileScope && settings.displayName.includes(profileScope.owner)
        ? $t("lib.game-checkin-commands.qqbot-display-name") : settings.displayName, profileId, rows, detail },
        { resourceDirectory: Bun.env.LOTUS_PASSPORT_QR_RESOURCES?.trim() || undefined });
      if (png.byteLength && png.byteLength <= 16 * 1024 * 1024) return segment.image(png);
    } catch {
      // The result is still available via the same rows if the old render resources are missing.
    }
    return text();
  }

  async function submit(source: CnGameCheckinSource, verifyCurrent: () => Promise<void>,
    notify: ((message: string) => unknown) | undefined, label: string, signal: AbortSignal, allowManual: boolean) {
    try {
      return await client.submitCnGameCheckin(source, { signal });
    } catch (error) {
      const solver = getDefaultCaptchaSolver();
      if (solver && error instanceof GameCheckinChallengeError) {
        let first = true;
        let challengeReads = 0, proofChecks = 0;
        let phase = "start";
        const solved = await solver.run<"already" | "accepted">({
          signal, verify: verifyCurrent, context: { qq: source.qq, profileId: source.profileId },
          allowManual,
          notify: notify ? event => notify(event.type === "manual"
            ? $t("lib.game-checkin-commands.text_6f04dd9a3c", { "label": label, "link": event.link })
            : event.type === "automatic" ? $t("lib.game-checkin-commands.text_3fc0689653", { "label": label })
            : event.type === "accepted" ? $t("lib.game-checkin-commands.text_1787d8c657") : $t("lib.game-checkin-commands.text_0e80a9f1c5")) : undefined,
          async challenge() {
            challengeReads++;
            phase = "challenge";
            if (first) { first = false; return error.challenge; }
            const state = await client.fetchCnGameCheckinInfo(source, { signal, recoverCookie: false });
            await verifyCurrent();
            if (state.signed) return { completed: "already" };
            if (state.firstBind) throw error;
            try {
              const result = await client.submitCnGameCheckin(source, { signal });
              return { completed: result };
            } catch (fresh) {
              if (fresh instanceof GameCheckinChallengeError) return fresh.challenge;
              throw fresh;
            }
          },
          async accept(proof, challenge) {
            proofChecks++;
            phase = "accept";
            if (challenge.captchaVersion === 4) {
              if (!("captchaVersion" in proof) || proof.captchaVersion !== 4 || proof.captchaId !== challenge.captchaId) return { accepted: false };
            } else if (!("validate" in proof)) return { accepted: false };
            const state = await client.fetchCnGameCheckinInfo(source, { signal, recoverCookie: false });
            await verifyCurrent();
            if (state.signed) return { accepted: true, value: "already" };
            if (state.firstBind) throw error;
            try {
              const value = await client.submitCnGameCheckin(source, { signal, proof });
              await verifyCurrent();
              // The sequence owns the independent status read. Once this POST is
              // accepted, a failed or delayed read must never request another proof.
              return { accepted: true, value };
            } catch (rejected) {
              if (rejected instanceof GameRecordRequestError && rejected.reason === "risk" &&
                  [0, 1034, 10035].includes(rejected.retcode ?? -1)) return { accepted: false };
              throw rejected;
            }
          },
        }).then(result => {
          console.info(`[checkin-verification] game=${source.game} challenges=${challengeReads} checks=${proofChecks} result=${result.ok ? "accepted" : "failed"}`);
          return result;
        }, failure => {
          console.warn(`[checkin-verification] game=${source.game} challenges=${challengeReads} checks=${proofChecks} lastPhase=${phase} result=interrupted ${httpDetails(failure)}`);
          throw failure;
        });
        if (solved.ok) return solved.value;
        throw error;
      }
      const relay = notify && error instanceof GameCheckinChallengeError ? manualRelay?.() : undefined;
      if (!relay || !notify || !(error instanceof GameCheckinChallengeError)) throw error;
      await verifyCurrent();
      const registration = await relay.register(error.challenge, signal);
      if (!registration) throw error;
      await verifyCurrent();
      if (await notify($t("lib.game-checkin-commands.text_6f04dd9a3c", { "label": label, "link": registration.link })) === false) throw error;
      while (Date.now() < registration.expiresAt) {
        await setTimeout(Math.min(1_500, Math.max(1, registration.expiresAt - Date.now())), undefined, { signal });
        await verifyCurrent();
        const read = await relay.readResult(registration.ticket);
        if (read.status === "pending") continue;
        if (read.status !== "complete" || "ok" in read.result) throw error;
        if (error.challenge.captchaVersion === 4) {
          if (!("captchaVersion" in read.result) || read.result.captchaVersion !== 4 || read.result.captchaId !== error.challenge.captchaId) throw error;
        } else if (!("validate" in read.result)) throw error;
        await verifyCurrent();
        const state = await client.fetchCnGameCheckinInfo(source, { signal, recoverCookie: false });
        await verifyCurrent();
        if (state.signed) return "already";
        if (state.firstBind || Date.now() >= registration.expiresAt) throw error;
        return client.submitCnGameCheckin(source, { signal, proof: read.result });
      }
      throw error;
    }
  }

  async function runProfile(qq: string, profileId: number, input: {
    readonly source: CheckinAuditEntry["source"];
    readonly signal: AbortSignal;
    readonly announceStart?: () => unknown;
    readonly notify?: (message: string) => unknown;
    readonly verifySession?: () => Promise<void>;
    readonly textOnly?: boolean;
    readonly verifyDay?: () => void;
    readonly communityWrites?: CheckinScheduledRunContext["communityWrites"];
    readonly gameWrites?: CheckinScheduledRunContext["gameWrites"];
    readonly communityRetryForums?: readonly string[];
    readonly gameRetryKeys?: readonly CheckinScheduleGame[];
    readonly gameRetryEmptyKeys?: readonly CheckinScheduleGame[];
    readonly retryConfirmedRevision?: string | null;
    readonly communityAccountKey?: string;
    readonly manualTarget?: ManualTarget;
  }): Promise<CheckinRun> {
    const signal = AbortSignal.any([lifecycleSignal, input.signal]);
    input = { ...input, signal };
    if (signal.aborted) return { status: "busy" };
    await verifyOwner(qq);
    input.verifyDay?.();
    const counts: Partial<Record<CheckinCount, number>> = {};
    let confirmedCloud = false;
    let missingTargets = false;
    const auditResult = async (stage: CheckinAuditEntry["stage"], ok: boolean) => {
      if (signal.aborted) return;
      try {
        await audit?.append({ qq, profileId, stage, ok, source: input.source, counts });
      } catch {
        console.warn($t("lib.game-checkin-commands.text_64198c77ef"));
      }
    };
    const count = (status: keyof typeof counts) => { counts[status] = (counts[status] ?? 0) + 1; };
    const startedDay = gameDay.format(Date.now());
    let account: ProfileAccountContext;
    let settings: Settings;
    let knownRevision: string | undefined;
    try {
      await input.verifySession?.();
      signal.throwIfAborted();
      await prepareDevice?.(qq, profileId);
      signal.throwIfAborted();
      await input.verifySession?.();
      input.verifyDay?.();
      settings = await profiles.checkinSettings(qq, profileId);
      knownRevision = settings.revision;
      if (input.source !== "manual" && !settings.enabled) return { status: "busy" };
      account = await profiles.checkinAccountContext(qq, profileId);
      if (account.revision !== settings.revision) return { status: "busy", reply: changed };
    } catch (error) {
      if (signal.aborted) return { status: "busy" };
      await auditResult("precheck", false);
      if (error instanceof ProfileError && (error.code === "missing" || error.code === "login-required")) {
        return completedRun("precheck", false, $t("lib.game-checkin-commands.text_76720712c8", { "profileId": profileId }), knownRevision);
      }
      return completedRun("precheck", false, $t("lib.game-checkin-commands.text_009b08b3ab"), knownRevision);
    }
    const key = account.account.ltuid || account.account.stuid || `${qq}/${profileId}`;
    if (active.has(key)) return { status: "busy", reply: $t("lib.game-checkin-commands.text_475bfb3a5f") };
    active.add(key);
    let revision = account.revision;
    try {
      function verifyDay() {
        signal.throwIfAborted();
        input.verifyDay?.();
        if (gameDay.format(Date.now()) !== startedDay) {
          throw new HoyoRequestError("profile-changed", $t("lib.game-checkin-commands.text_792d480123"));
        }
      }
      async function verifyCurrent() {
        verifyDay();
        await verifyOwner(qq);
        await input.verifySession?.();
        const current = await profiles.checkinAccountContext(qq, profileId).catch(() => undefined);
        verifyDay();
        if (current?.revision !== revision) throw new ProfileError("changed", changed);
      }
      const captchaOptions = {
        allowManualCaptcha: input.source === "manual", verifyBinding: verifyCurrent,
        notifyCaptcha: input.notify ? (event: import("@lotus-yunzai/hoyo-client").CaptchaEvent) => input.notify!(
          event.type === "manual" ? $t("lib.game-checkin-commands.text_4d294c8744", { "link": event.link }) :
          event.type === "automatic" ? $t("lib.game-checkin-commands.text_bc666af15a") :
          event.type === "accepted" ? $t("lib.game-checkin-commands.text_1787d8c657") : $t("lib.game-checkin-commands.text_0e80a9f1c5")) : undefined,
      };
      const { manualTarget } = input;
      let rows = rowsFor(settings);
      const notes: string[] = [];
      if (manualTarget?.kind === "game") {
        rows = rows.filter(row => row.key === manualTarget.game);
        for (const row of rows) row.community = $t("lib.game-checkin-commands.text_ba0071bf1e");
        if (!settings.games[manualTarget.game]?.enabled) {
          notes.push($t("lib.game-checkin-commands.text_540de5ee53"));
          count("failed");
        }
      } else if (manualTarget?.kind === "community") {
        rows = rows.filter(row => row.forum === manualTarget.forum);
        for (const row of rows) row.game = $t("lib.game-checkin-commands.text_ba0071bf1e");
        if (!settings.communityForums.includes(manualTarget.forum)) {
          notes.push($t("lib.game-checkin-commands.text_4f0aff19c9"));
          count("failed");
        }
      }
      const scoped = input.communityRetryForums;
      const gameScope = input.gameRetryKeys;
      const retrying = scoped !== undefined || gameScope !== undefined;
      const shortReadRetry = input.source === "scheduled" || !!gameScope?.length || manualTarget?.kind === "game";
      const includeAllServices = !manualTarget && !retrying;
      if (!includeAllServices) for (const row of rows) if (row.cloudEnabled) row.cloud = $t("lib.game-checkin-commands.text_ba0071bf1e");
      // A refreshed device or login ticket does not change the account that owns the retry.
      // Keep accepting the original MID-based key for an existing community write journal.
      const accountIdentity = [qq, profileId, account.account.stuid || account.account.ltuid] as const;
      const legacyAccountKey = createHash("sha256").update(JSON.stringify([...accountIdentity, account.account.mid])).digest("hex");
      const accountKey = accountIdentity[2] ? createHash("sha256").update(JSON.stringify(accountIdentity)).digest("hex") : legacyAccountKey;
      if (manualTarget?.kind !== "game" && input.communityAccountKey &&
          input.communityAccountKey !== accountKey && input.communityAccountKey !== legacyAccountKey) {
        await verifyCurrent();
        await auditResult("precheck", false);
        await verifyCurrent();
        return completedRun("precheck", false, $t("lib.game-checkin-commands.text_d667c3be79"), revision);
      }
      const communityAccountKey = input.communityAccountKey ?? accountKey;
      const gameJournal = manualTarget?.kind === "community" ? undefined : input.gameWrites;
      const digest = (fields: readonly unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
      const gameOwner = profileCookieAccountId(account.account);
      const gameAccountKey = gameOwner ? digest([qq, profileId, gameOwner]) : undefined;
      if (gameJournal?.accountKey && gameJournal.accountKey !== gameAccountKey) {
        await verifyCurrent();
        await auditResult("precheck", false);
        await verifyCurrent();
        return completedRun("precheck", false, $t("lib.game-checkin-commands.text_8bf8c1c0ba"), revision);
      }
      // The retry is scoped to outstanding targets; rows completed in the full scan
      // are not counted again. Preserve positive evidence only for the same profile
      // revision (before credential refresh). Old queues may have a same-account
      // confirmed game write but no completion marker; use only still-enabled games.
      const confirmedEarlier = retrying && (input.retryConfirmedRevision !== undefined
        ? input.retryConfirmedRevision === revision
        : Boolean(gameAccountKey && gameJournal?.accountKey === gameAccountKey &&
          Object.entries(gameJournal.previous).some(([target, status]) => {
            const game = target.split(":")[0]!;
            return status === "confirmed" && target.startsWith(game + ":cn:") &&
              settings.games[game]?.enabled && !settings.games[game]?.blacklist.length;
          })));
      const previousUnconfirmed = new Set(Object.entries(gameJournal?.previous ?? {})
        .filter(([key, state]) => (state === "pending" || state === "unconfirmed") &&
          (manualTarget?.kind !== "game" || key.startsWith(manualTarget.game + ":cn:"))).map(([key]) => key));
      function gameTarget(game: CheckinScheduleGame, role: { uid: string; region: string }) {
        return `${game}:cn:${digest([role.region, role.uid])}`;
      }
      async function runGame(target: string, sequence: CheckinSequence,
        { compatibleOwner = true, legacyGame }: { readonly compatibleOwner?: boolean; readonly legacyGame?: CheckinScheduleGame } = {},
      ): Promise<GameCheckinResult> {
        if (!gameJournal) return runGameCheckinSequence(sequence);
        const owner = gameAccountKey;
        if (!compatibleOwner) return { status: "unconfirmed" };
        const previous = owner ? gameJournal.previous[target] : undefined;
        const legacyScope = legacyGame && gameJournal.previous[legacyGameWriteKey(legacyGame)];
        previousUnconfirmed.delete(target);
        if (previous === "confirmed") return { status: "already" };
        let started = false;
        const allowed = Boolean(owner && !gameJournal.unknown && !legacyScope &&
          (!previous || (previous === "rejected" && input.source === "manual")));
        const result = await runGameCheckinSequence({ ...sequence, canSubmit: allowed,
          beforeSubmit: async () => {
            await gameJournal.start(target, owner!);
            started = true;
          },
        });
        if ((result.status === "failed" || result.status === "unconfirmed") && result.error) {
          const error = result.error;
          const code = error instanceof GameRecordRequestError ? error.reason : error instanceof HoyoRequestError ? error.code : "unknown";
          const stage = !started ? "info" : result.status === "failed" ? "submit" : "confirm";
          console.warn(`[checkin] game=${legacyGame ?? "overseas"} stage=${stage} result=${result.status} code=${code} ${httpDetails(error)}`);
        }
        if (owner && started) {
          const state = result.status === "signed" || result.status === "already" ? "confirmed" :
            result.status === "unconfirmed" ? "unconfirmed" : "rejected";
          await gameJournal.settle(target, state, owner);
        } else if (owner && (previous === "pending" || previous === "unconfirmed") && result.status === "already") {
          await gameJournal.settle(target, "confirmed", owner);
        } else if (owner && previous === "pending") {
          await gameJournal.settle(target, "unconfirmed", owner);
        }
        return result;
      }
      const gameRows = rows.filter(row => row.gamePending && Object.hasOwn(targets, row.key) &&
        (!retrying || gameScope?.includes(row.key as CheckinScheduleGame)));
      if (input.announceStart) {
        await verifyCurrent();
        try { await input.announceStart(); } catch { /* A failed progress reply does not cancel the request. */ }
        await verifyCurrent();
      }
      const retryForums: string[] = [];
      const retryGames: CheckinScheduleGame[] = [];
      const emptyGames: CheckinScheduleGame[] = [];
      const hna = rows.find(row => row.key === "hna");
      if (includeAllServices && hna?.gamePending) {
        hna.game = $t("lib.game-checkin-commands.text_fc50a99caa");
        count("skipped");
      }
      if (retrying) {
        for (const row of rows) {
          if (row.gamePending && !gameRows.includes(row)) row.game = $t("lib.game-checkin-commands.text_d7c6c11ace");
          if (row.communityPending && !scoped?.includes(row.forum)) row.community = $t("lib.game-checkin-commands.text_ba0071bf1e");
        }
        if (gameScope && gameRows.length !== gameScope.length) {
          notes.push($t("lib.game-checkin-commands.text_2f183c3384"));
          count("failed");
        }
      }
      async function runCommunity() {
        const selected = rows.filter(row => row.communityPending);
        if (scoped && selected.length !== scoped.length) {
          notes.push($t("lib.game-checkin-commands.text_5d8bbf9ad0"));
          count("failed");
        }
        if (!selected.length) return;
        if (!account.account.cookie.trim()) {
          for (const row of selected) {
            row.community = $t("lib.game-checkin-commands.text_fc50a99caa");
            count("skipped");
          }
          if (manualTarget?.kind === "community") {
            notes.push($t("lib.game-checkin-commands.text_9a361d5730", { name: $t("lib.game-checkin-commands.text_6ca05b2485") }));
            count("failed");
          }
          return;
        }
        const journal = input.communityWrites;
        function deferRemaining() {
          for (const waiting of selected.filter(item => item.communityPending)) {
            const previous = journal?.previous[waiting.forum];
            if (previous && previous !== "retryable") continue;
            waiting.community = $t("lib.game-checkin-commands.text_91819bb3f1");
            retryForums.push(waiting.forum);
          }
        }
        let state: BbsMissionState | undefined;
        let missionRead = false;
        let accepted = false;
        let recoverCommunityCookie = gameRows.length === 0;
        for (const row of selected) {
          await verifyCurrent();
          const previous = journal?.previous[row.forum];
          if (previous === "already" || previous === "accepted") {
            row.community = previous === "already" ? $t("lib.game-checkin-commands.text_21c05833ab") : $t("lib.game-checkin-commands.text_ecbe5b91b8");
            count(previous === "already" ? "community-already" : "community-accepted");
            continue;
          }
          if (previous === "retryable" && !scoped && input.source !== "manual") {
            deferRemaining();
            notes.push($t("lib.game-checkin-commands.text_931144a60e"));
            break;
          }
          if (previous && previous !== "retryable" && (previous !== "rejected" || input.source !== "manual")) {
            const rejected = previous === "rejected" || previous === "blocked";
            row.community = rejected ? $t("lib.game-checkin-commands.text_28384d7afd") : $t("lib.game-checkin-commands.text_c098e854e6");
            count(rejected ? "failed" : "unconfirmed");
            notes.push($t("lib.game-checkin-commands.text_3d916a2386", { "label": row.label, "value2": rejected ? $t("lib.game-checkin-commands.text_290dffbc4d") : $t("lib.game-checkin-commands.text_cfde2cdd92") }));
            if (previous === "pending" || previous === "unconfirmed") {
              if (input.source === "manual") continue;
              deferRemaining();
            }
            if (previous !== "rejected") break;
            continue;
          }
          if (!missionRead) {
            missionRead = true;
            try {
              const readState = async () => {
                await verifyCurrent();
                return client.fetchBbsMissionState(account, {
                  signal, ...captchaOptions, allowPointsOnly: true, recoverCookie: recoverCommunityCookie,
                  onCredentialRefresh(current) {
                    recoverCommunityCookie = false;
                    account = current;
                    revision = current.revision;
                  },
                });
              };
              state = shortReadRetry && account.device.id && account.device.fp
                ? await retryRead(readState, signal, error => !(error instanceof BbsCheckinRequestError) && bbsReadMayRetry(error))
                : await readState();
              await verifyCurrent();
            } catch (error) {
              await verifyCurrent();
              if (!(error instanceof BbsMissionUnavailableError)) {
                if (journal && bbsReadMayRetry(error)) {
                  deferRemaining();
                } else {
                  for (const waiting of selected.filter(item => item.communityPending)) {
                    waiting.community = $t("lib.game-checkin-commands.text_28384d7afd");
                    count("failed");
                  }
                }
                notes.push(bbsIssue(error));
                return;
              }
            }
          }
          await journal?.start(row.forum, communityAccountKey);
          await verifyCurrent();
          let result: "accepted" | "already";
          try {
            result = await client.submitBbsCheckin(account, row.forum, { signal, ...captchaOptions });
          } catch (error) {
            await verifyCurrent();
            if (journal && error instanceof BbsCheckinRequestError && error.status === 429 && error.reason === "rate-limited") {
              await journal.settle(row.forum, "retryable");
              deferRemaining();
              notes.push($t("lib.game-checkin-commands.text_3d916a2386", { "label": row.label, "value2": bbsIssue(error) }));
              break;
            }
            const explicit = error instanceof BbsCheckinRequestError ||
              (error instanceof HoyoRequestError && (error.code === "api" || error.code === "invalid-input"));
            const blocked = !(error instanceof CaptchaBusinessRejectedError) &&
              (!(error instanceof HoyoRequestError) || error instanceof BbsCheckinRequestError || error.code !== "api");
            await journal?.settle(row.forum, explicit ? (blocked ? "blocked" : "rejected") : "unconfirmed");
            row.community = explicit ? $t("lib.game-checkin-commands.text_28384d7afd") : $t("lib.game-checkin-commands.text_c098e854e6");
            count(explicit ? "failed" : "unconfirmed");
            notes.push($t("lib.game-checkin-commands.text_3d916a2386", { "label": row.label, "value2": bbsIssue(error) }));
            if (blocked) {
              if (journal && !explicit) deferRemaining();
              break;
            }
            continue;
          }
          await verifyCurrent();
          await journal?.settle(row.forum, result);
          row.community = result === "accepted" ? $t("lib.game-checkin-commands.text_ecbe5b91b8") : $t("lib.game-checkin-commands.text_21c05833ab");
          accepted ||= result === "accepted";
          count(result === "accepted" ? "community-accepted" : "community-already");
        }
        for (const row of selected) {
          if (row.communityPending) row.community = $t("lib.game-checkin-commands.text_fc50a99caa");
        }
        let receivedBefore: number | undefined;
        if (accepted) {
          try {
            receivedBefore = state?.receivedPoints;
            state = await client.fetchBbsMissionState(account, { signal, ...captchaOptions, allowPointsOnly: true, recoverCookie: false });
          } catch {
            await verifyCurrent();
            return;
          }
        }
        return state ? bbsPoints(state, receivedBefore) : undefined;
      }
      if (gameRows.length) {
        try {
          await verifyCurrent();
          account = await client.refreshCredentials(account);
          revision = account.revision;
          await verifyCurrent();
        } catch {
          await verifyCurrent();
          await auditResult("refresh", false);
          const reply = await receipt(settings, profileId, rows, [$t("lib.game-checkin-commands.text_06fa237571")],
            { textOnly: input.textOnly });
          await verifyCurrent();
          return completedRun("refresh", false, reply, revision);
        }
        const scheduled = input.source !== "manual";
        const catalog = scheduled || manualTarget?.kind === "game" ? undefined : client.fetchRoleCatalog(account, signal);
        for (const row of gameRows) {
          const key = row.key as CheckinScheduleGame;
          const game = targets[key];
          let roles: Awaited<ReturnType<typeof client.fetchCheckinRoles>>;
          try {
            if (catalog) roles = (await catalog)[game];
            else {
              roles = await retryRead(async () => {
                await verifyCurrent();
                return client.fetchCheckinRoles(account, game, signal);
              }, signal, checkinRoleReadMayRetry);
            }
          } catch (error) {
            if (error instanceof ProfileError ||
                (error instanceof HoyoRequestError && error.code === "profile-changed")) throw error;
            await verifyCurrent();
            if (scheduled && accountIdentity[2] && checkinRoleReadMayRetry(error)) {
              row.game = $t("lib.game-checkin-commands.text_91819bb3f1");
              retryGames.push(key);
              notes.push($t("lib.game-checkin-commands.text_11b59bee27", { "label": row.label }));
            } else {
              row.game = $t("lib.game-checkin-commands.text_28384d7afd");
              count("failed");
              notes.push($t("lib.game-checkin-commands.text_048e977ee4", { "label": row.label }));
            }
            continue;
          }
          await verifyCurrent();
          const blacklist = new Set(settings.games[row.key]?.blacklist);
          const eligible = roles.filter(role => !blacklist.has(role.uid));
          if (!eligible.length) {
            row.game = $t("lib.game-checkin-commands.text_fc50a99caa");
            count("skipped");
            if (!roles.length) {
              if (!scheduled || !accountIdentity[2]) {
                missingTargets = true;
              } else if (!input.gameRetryEmptyKeys?.includes(key)) {
                // One delayed verification distinguishes a transient empty directory
                // from a game without an applicable role. Read errors use the normal
                // retry path and do not count as successful empty observations.
                missingTargets = true;
                retryGames.push(key);
                emptyGames.push(key);
              }
            }
            continue;
          }
          const results: GameCheckinResult[] = [];
          for (const role of eligible) {
            const source = { ...account, game, role };
            const result = await runGame(gameTarget(key, role), {
              signal, verifyCurrent,
              readInfo: () => client.fetchCnGameCheckinInfo(source, { signal, recoverCookie: false }),
              submit: () => submit(source, verifyCurrent, input.notify, row.label, signal, input.source === "manual"),
            }, { legacyGame: key });
            results.push(result);
            count(result.status);
          }
          const finished = gameCheckinOutcome(results);
          row.game = finished.label;
          if (finished.reason) notes.push(`${row.label}：${finished.reason}`);
        }
      }
      if (includeAllServices) {
        const roleCheckins = {
          honkai_sr: client.openHoYoLabStarRailCheckin,
          zzz: client.openHoYoLabZzzCheckin,
          tears_of_themis: client.openHoYoLabNxxCheckin,
        } as const;
        for (const game of ["genshin", "honkai_sr", "zzz", "tears_of_themis", "honkai3rd"] as const) {
          const overseas = await profiles.internationalCheckin(qq, profileId, game);
          await verifyCurrent();
          if (overseas.revision !== revision) throw new ProfileError("changed", changed);
          if (overseas.status === "disabled") continue;
          const row = rows.find(item => item.key === game)!;
          if (overseas.status === "unverified") {
            row.game += $t("lib.game-checkin-commands.text_ca993efa52");
            count("skipped");
            continue;
          }
          const overseasKey = `${overseas.realm}/${overseas.accountId}/${game}`;
          if (activeOverseas.has(overseasKey)) {
            row.game += $t("lib.game-checkin-commands.text_8ddb49e744");
            count("failed");
            notes.push($t("lib.game-checkin-commands.text_7b55292bc1", { "label": row.label }));
            continue;
          }
          activeOverseas.add(overseasKey);
          try {
            const options = { signal, verifyProfile: verifyCurrent, deviceId: overseasDeviceId,
              allowManualCaptcha: input.source === "manual",
              captchaContext: { qq, profileId },
              notifyCaptcha: input.notify ? (event: import("@lotus-yunzai/hoyo-client").CaptchaEvent) => input.notify!(
                event.type === "manual" ? $t("lib.game-checkin-commands.text_6366fc626c", { "link": event.link }) :
                event.type === "automatic" ? $t("lib.game-checkin-commands.text_91ca20f28e") :
                event.type === "accepted" ? $t("lib.game-checkin-commands.text_1787d8c657") : $t("lib.game-checkin-commands.text_0e80a9f1c5")) : undefined,
            };
            const blocked = new Set(overseas.blacklist);
            const results: GameCheckinResult[] = [];
            const family = `${game}:os:`;
            const owned = family + digest([overseas.realm, overseas.accountId]) + ":";
            const sameBinding = !Object.keys(gameJournal?.previous ?? {}).some(key => key.startsWith(family) && !key.startsWith(owned));
            if (game === "genshin" || game === "honkai3rd") {
              const openCheckin = game === "genshin" ? client.openHoYoLabGenshinCheckin : client.openHoYoLabBh3Checkin;
              const remote = await openCheckin(overseas, options);
              if (remote.roles.length && !remote.roles.some(role => blocked.has(role.uid))) {
                results.push(await runGame(owned + digest(["account"]), {
                  signal, verifyCurrent, readInfo: remote.readInfo, submit: () => remote.submit({ blockedUids: overseas.blacklist }),
                }, { compatibleOwner: sameBinding }));
              }
            } else {
              const remote = await roleCheckins[game](overseas, options);
              for (const role of remote.roles) {
                if (blocked.has(role.uid)) continue;
                const result = await runGame(owned + digest([role.region, role.uid]),
                  { ...remote.forRole(role, overseas.blacklist), signal, verifyCurrent }, { compatibleOwner: sameBinding });
                results.push(result);
                if (result.status === "failed" && result.error instanceof GameRecordRequestError) break;
              }
            }
            await verifyCurrent();
            if (!results.length) {
              row.game += $t("lib.game-checkin-commands.text_ca993efa52");
              count("skipped");
              continue;
            }
            for (const result of results) count(result.status);
            const finished = gameCheckinOutcome(results, "HoYoLAB");
            row.game += $t("lib.game-checkin-commands.text_4ea06d53f2", { "label": finished.label });
            if (finished.reason) notes.push($t("lib.game-checkin-commands.text_18df483061", { "label": row.label, "reason": finished.reason }));
          } catch (error) {
            if (error instanceof CheckinScheduleWriteError) throw error;
            await verifyCurrent();
            row.game += $t("lib.game-checkin-commands.text_c13abbfa86");
            count("failed");
            const failed = gameCheckinOutcome([{ status: "failed", error }], "HoYoLAB");
            const reason = failed.reason;
            notes.push($t("lib.game-checkin-commands.text_f8fda39995", { "label": row.label, "value2": failed.genericFailure ? $t("lib.game-checkin-commands.text_f6423b8ee8") : reason }));
          } finally {
            activeOverseas.delete(overseasKey);
          }
        }
      }
      const points = await runCommunity();
      let cloud: string | undefined;
      let cloudHasZzz = false;
      if (includeAllServices) {
        const { wallets, revision: walletRevision } = await profiles.cloudCheckin(qq, profileId);
        await verifyCurrent();
        if (walletRevision !== revision) throw new ProfileError("changed", changed);
        const balances: string[] = [];
        const minutes = (value?: number) => value === undefined ? $t("lib.game-checkin-commands.text_4d8c1c5b42") : $t("lib.game-checkin-commands.text_e39df381b0", { "value": value });
        for (const wallet of wallets) {
          const { game, token } = wallet;
          const cloudRow = game === "genshin-os" ? undefined : rows.find(row => cloudForRow(row.key) === game);
          const name = game === "genshin-os" ? $t("lib.game-checkin-commands.text_801ae69555") : game === "starrail" ? $t("lib.cloud-profile-commands.starrail-label") : game === "genshin" ? $t("lib.game-checkin-commands.text_8d17468984") : $t("lib.game-checkin-commands.text_6e50693925");
          if (!token && (game === "genshin-os" || !(await profiles.cloudGameSession(qq, profileId, game)).autoAuth)) {
            if (cloudRow) cloudRow.cloud = $t("lib.game-checkin-commands.text_28384d7afd");
            count("failed");
            notes.push(game === "genshin-os" ? $t("lib.game-checkin-commands.text_6352502f5c") : $t("lib.game-checkin-commands.text_9a361d5730", { "name": name }));
            continue;
          }
          try {
            const options = { signal, verifyProfile: verifyCurrent };
            if (game === "genshin-os") {
              const { language, deviceId, deviceModel, androidVersion } = wallet;
              const state = await client.readInternationalCloudGenshinWallet(token, { ...options, language, deviceId, deviceModel, androidVersion });
              await verifyCurrent();
              balances.push($t("lib.game-checkin-commands.text_22ffd657be", { "name": name, "value2": minutes(state.freeTimeMinutes), "value3": minutes(state.grantedMinutes) }));
              confirmedCloud = true;
            } else {
              const result = await readAuthorizedCloudWallet(profiles, client, qq, profileId, game, {
                ...options, revision, browserDeviceId: cloudDeviceId,
              });
              revision = result.revision;
              const state = result.wallet;
              confirmedCloud = true;
              await verifyCurrent();
              if (game === "zzz" || game === "starrail") cloudHasZzz = true;
              if (cloudRow) cloudRow.cloud = $t("lib.game-checkin-commands.cloud-cell", {
                status: $t("lib.game-checkin-commands.cloud-success"), minutes: state.freeTimeMinutes,
              });
            }
          } catch (error) {
            await verifyCurrent();
            if (cloudRow) cloudRow.cloud = $t("lib.game-checkin-commands.text_28384d7afd");
            count("failed");
            if (error instanceof CloudAuthError) {
              notes.push($t("lib.cloud-profile-commands.auth-error", { stage: error.stage, reason: error.reason }));
            } else if ((error instanceof CloudGenshinWalletError || error instanceof CloudZzzWalletError) && error.reason === "expired") {
              notes.push(game === "genshin-os" ? $t("lib.game-checkin-commands.text_e340225c62") : error.message);
            } else if (error instanceof HoyoRequestError && error.code === "invalid-input") {
              notes.push(game === "genshin-os" ? error.message : $t("lib.game-checkin-commands.text_90247ab1b7", { "name": name }));
            } else {
              notes.push($t("lib.game-checkin-commands.text_32d6b652e0", { "name": name }));
            }
          }
        }
        cloud = balances.join("\n");
      }
      await verifyCurrent();
      if (gameJournal?.unknown || previousUnconfirmed.size) {
        notes.push($t("lib.game-checkin-commands.text_3078faa95c"));
        count("unconfirmed");
      }
      const otherFailure = Boolean(counts.failed || counts["first-bind"] || counts.unconfirmed);
      const confirmed = Boolean(confirmedEarlier || counts.signed || counts.already ||
        counts["community-accepted"] || counts["community-already"] || confirmedCloud);
      const retry: CheckinRetryRequest | undefined = retryForums.length || retryGames.length ? {
        forums: retryForums, ...(retryGames.length && { games: retryGames }),
        ...(emptyGames.length && { emptyGames }), confirmedRevision: confirmed ? revision : null,
        otherFailure, accountKey: communityAccountKey,
      } : undefined;
      const ok = !otherFailure && !retry && !missingTargets && (!counts.skipped || confirmed);
      await auditResult("checkin", ok);
      await verifyCurrent();
      const reply = await receipt(settings, profileId, rows, notes, { points, cloud, cloudHasZzz, textOnly: input.textOnly });
      await verifyCurrent();
      return { ...completedRun("checkin", ok, reply, revision, retry), confirmedToday: ok && confirmed };
    } catch (error) {
      if (signal.aborted) return { status: "busy" };
      if (error instanceof CheckinScheduleWriteError) throw error;
      if (error instanceof ProfileError && error.code === "changed") return { status: "busy", reply: changed };
      if (error instanceof HoyoRequestError && error.code === "profile-changed") return { status: "busy", reply: error.message };
      input.verifyDay?.();
      await auditResult("runner", false);
      return completedRun("runner", false, $t("lib.game-checkin-commands.text_ad027b8bc6"), revision);
    } finally {
      active.delete(key);
    }
  }

  async function runManual(qq: string, profileId: number, input: Pick<Parameters<typeof runProfile>[2],
    "signal" | "verifySession" | "announceStart" | "notify" | "textOnly" | "manualTarget">): Promise<CheckinRun> {
    await verifyOwner(qq);
    input = { ...input, signal: AbortSignal.any([lifecycleSignal, input.signal]) };
    if (!scheduleStore) return completedRun("precheck", false, $t("lib.game-checkin-commands.text_d3fff0e390"));
    try {
      const run = await withManualCheckinJournals(scheduleStore, qq, profileId, input.signal,
        async scope => {
          const result = await runProfile(qq, profileId, { ...input, ...scope, source: "manual" });
          if (!input.manualTarget && result.status === "complete") {
            await scope.recordCompletion(result.confirmedToday ? result.revision : undefined);
          }
          return result;
        });
      return run.acquired ? run.value : { status: "busy", reply: $t("lib.game-checkin-commands.text_3a56a978d2") };
    } catch (error) {
      if (input.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return { status: "busy" };
      return completedRun("precheck", false, error instanceof CheckinScheduleWriteError ? error.message : $t("lib.game-checkin-commands.text_4aacd0bf2d"));
    }
  }

  const commands: CommandModule = {
    name: "@lotus-yunzai/checkin", commands: {},
    async fallback(_message, context) {
      if (context.normalizedMessage !== "#全部签到" && !manual.test(context.normalizedMessage)) return;
      if (lifecycleSignal.aborted || context.isDelegated) return;
      const owner = context.profileOwner;
      if (profileScope ? !isScopedBusinessIdentity(owner) || owner.owner !== profileScope.owner || owner.realmKey !== profileScope.realmKey || !owner.current()
        : owner !== undefined || !context.user_id || !Number.isSafeInteger(context.user_id) || context.user_id < 1) return $t("lib.game-checkin-commands.text_299c3dbb1f");
      const actor = profileScope ? profileScope.owner : String(context.user_id);
      const connection = context.privateCredentialSignal;
      const signal = AbortSignal.any([lifecycleSignal, ...(connection ? [connection] : []), ...(owner ? [owner.signal] : [])]);
      if (signal.aborted) return;
      if (context.normalizedMessage === "#全部签到") {
        const qq = actor;
        if (batchUsers.has(qq)) return $t("lib.game-checkin-commands.text_3a56a978d2");
        batchUsers.add(qq);
        try {
          const ids = await profiles.listIds(qq);
          if (signal.aborted) return;
          let hasLoggedIn = false;
          let profileReadFailed = false;
          for (const profileId of ids) {
            if (signal.aborted) return;
            let transportFailed = false;
            const reply = async (message: MessageReply) => {
              try {
                return await context.reply(message);
              } catch (error) {
                transportFailed = true;
                throw error;
              }
            };
            let message: MessageReply | undefined;
            let summaryReadFailed = false;
            try {
              const summary = await profiles.summary(qq, profileId).catch(error => {
                profileReadFailed = true;
                summaryReadFailed = true;
                throw error;
              });
              if (signal.aborted) return;
              if (!summary.loggedIn) continue;
              hasLoggedIn = true;
              const result = await runManual(qq, profileId, {
                signal,
                announceStart: () => reply($t("lib.game-checkin-commands.text_df8610f26e", { "profileId": profileId })),
                notify: context.message_type === "private" ? reply : undefined,
              });
              message = result.reply;
            } catch (error) {
              if (transportFailed) throw error;
              if (signal.aborted) return;
              message = summaryReadFailed ? $t("lib.game-checkin-commands.batch_profile_read_failed", { profileId })
                : $t("lib.game-checkin-commands.text_009b08b3ab");
            }
            if (signal.aborted) return;
            if (message !== undefined) await context.reply(message);
          }
          if (signal.aborted) return;
          if (!hasLoggedIn && !profileReadFailed) return $t("lib.game-checkin-commands.batch_empty");
          return;
        } finally {
          batchUsers.delete(qq);
        }
      }
      const match = manual.exec(context.normalizedMessage);
      if (!match || lifecycleSignal.aborted) return;
      const profileId = Number(match[1] ?? 1);
      if (profileId > MAX_PROFILE_ID) return $t("lib.game-checkin-commands.text_3dd62228d2");
      const result = await runManual(actor, profileId, {
        signal,
        announceStart: () => context.reply($t("lib.game-checkin-commands.text_df8610f26e", { "profileId": profileId })),
        notify: context.message_type === "private" ? message => context.reply(message) : undefined,
      });
      return result.reply;
    },
  };

  return {
    ...commands,
    async completedToday(qq: string, profileId: number) {
      await verifyOwner(qq);
      if (!scheduleStore) return false;
      const date = checkinScheduleClock().date;
      const settings = await profiles.checkinSettings(qq, profileId);
      const plan = await scheduleStore.read(date);
      await verifyOwner(qq);
      if (checkinScheduleClock().date !== date) return false;
      const entry = plan?.entries.find(item => item.qq === qq && item.profileId === profileId);
      if (entry?.gameWritesUnknown || Object.values(entry?.gameWrites ?? {}).some(status => status === "pending" || status === "unconfirmed") ||
          Object.values(entry?.communityWrites ?? {}).some(status => status === "pending" || status === "unconfirmed")) return false;
      return entry?.completedRevision !== undefined ? entry.completedRevision === settings.revision
        : entry?.done === true && entry.ok === true;
    },
    async runNamed(qq: string, command: NonNullable<ReturnType<typeof namedCheckinCommand>>, { signal, verifySession, notify }: {
      readonly signal: AbortSignal; readonly verifySession: () => Promise<void>;
      readonly notify?: (message: string) => unknown;
    }) {
      if (command.profileId > MAX_PROFILE_ID) return $t("lib.game-checkin-commands.text_3dd62228d2");
      const result = await runManual(qq, command.profileId, {
        signal: AbortSignal.any([lifecycleSignal, signal]), verifySession, notify, manualTarget: command.target,
      });
      return result.reply;
    },
    async runWeb(qq: string, profileId: number, { signal, verifySession, notify }: {
      readonly signal: AbortSignal; readonly verifySession: () => Promise<void>;
      readonly notify?: (message: string) => unknown;
    }) {
      const result = await runManual(qq, profileId, {
        signal: AbortSignal.any([lifecycleSignal, signal]), verifySession, notify, textOnly: true,
      });
      return {
        status: result.status === "busy" ? "busy" as const : result.ok ? "completed" as const : "failed" as const,
        ...(typeof result.reply === "string" && { message: result.reply }),
        ...(result.status === "complete" && { revision: result.revision }),
      };
    },
    async runRegistered(qq: string, profileId: number, input: Parameters<typeof runManual>[2]) {
      return runManual(qq, profileId, input);
    },
    async runScheduled(qq: string, profileId: number, context: CheckinScheduledRunContext): Promise<CheckinRun> {
      const signal = AbortSignal.any([lifecycleSignal, context.signal]);
      return runProfile(qq, profileId, {
        signal, verifyDay: context.verifyDay,
        source: context.gameRetryKeys?.length ? "scheduled_retry" : context.communityRetryForums ? "scheduled_community_retry" : "scheduled",
        communityWrites: context.communityWrites, gameWrites: context.gameWrites,
        communityRetryForums: context.communityRetryForums, gameRetryKeys: context.gameRetryKeys,
        gameRetryEmptyKeys: context.gameRetryEmptyKeys, retryConfirmedRevision: context.retryConfirmedRevision,
        communityAccountKey: context.communityAccountKey,
      });
    },
  };
}
