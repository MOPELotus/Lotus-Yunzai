import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { constants, closeSync, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MAX_PROFILE_ID } from "@lotus-yunzai/account";
import type { CaptchaEvent } from "@lotus-yunzai/hoyo-client";

export type CaptchaStatisticsGame = "gs" | "sr" | "zzz" | "planet" | "bbs" | "unknown";
export type CaptchaStatisticsPeriod = "today" | "month";
export interface CaptchaStatisticsContext { readonly qq: string; readonly profileId: number; readonly game?: string }
export interface CaptchaStatisticsRow { readonly game: CaptchaStatisticsGame; readonly accepted: number; readonly failed: number }
const gameAliases: Readonly<Record<string, CaptchaStatisticsGame>> = {
  gs: "gs", genshin: "gs", hk4e_cn: "gs", hk4e_global: "gs", sr: "sr", honkai_sr: "sr", hkrpg_cn: "sr", hkrpg_global: "sr",
  zzz: "zzz", nap_cn: "zzz", nap_global: "zzz", planet: "planet", hyg: "planet", bbs: "bbs", unknown: "unknown",
};
export function captchaStatisticsGame(game: string | undefined): CaptchaStatisticsGame { return game && Object.hasOwn(gameAliases, game) ? gameAliases[game]! : "unknown"; }
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const validOwner = (owner: string) => /^[1-9]\d{0,19}$/u.test(owner) || /^qqbot_[a-f0-9]{64}$/u.test(owner);
const validProfile = (id: number) => Number.isSafeInteger(id) && id >= 1 && id <= MAX_PROFILE_ID;

/** Aggregates existing terminal events only. Challenge, proof and credentials never enter this store. */
export function createCaptchaStatistics(file: string, options: { readonly now?: () => number } = {}) {
  const path = resolve(file), now = options.now ?? Date.now;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const descriptor = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error("captcha-statistics-not-regular-file");
    fchmodSync(descriptor, 0o600);
  } finally { closeSync(descriptor); }
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout=1000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS captcha_results (event_id TEXT PRIMARY KEY, owner_key TEXT NOT NULL, profile_id INTEGER NOT NULL, game TEXT NOT NULL, day TEXT NOT NULL, accepted INTEGER NOT NULL CHECK (accepted IN (0, 1))); CREATE INDEX IF NOT EXISTS captcha_results_query ON captcha_results(owner_key, profile_id, day, game)");
  const dayFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
  const insert = db.query("INSERT OR IGNORE INTO captcha_results(event_id,owner_key,profile_id,game,day,accepted) VALUES (?,?,?,?,?,?)");
  return {
    close() { db.close(); },
    record(context: CaptchaStatisticsContext, event: CaptchaEvent, runId: string) {
      if (!["accepted", "failed"].includes(event.type) || !validOwner(context.qq) || !validProfile(context.profileId) ||
        typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(runId)) return false;
      const result = insert.run(digest(runId), digest(context.qq), context.profileId,
        captchaStatisticsGame(context.game), dayFormatter.format(now()), event.type === "accepted" ? 1 : 0);
      return result.changes === 1;
    },
    query(input: { readonly owner: string; readonly profileId: number; readonly period: CaptchaStatisticsPeriod; readonly game?: CaptchaStatisticsGame }): readonly CaptchaStatisticsRow[] {
      if (!validOwner(input.owner) || !validProfile(input.profileId) || !["today", "month"].includes(input.period)) throw new Error("captcha-statistics-invalid-query");
      const today = dayFormatter.format(now()), start = input.period === "today" ? today : `${today.slice(0, 7)}-01`;
      const rows = db.query("SELECT game, SUM(accepted) AS accepted, COUNT(*) - SUM(accepted) AS failed FROM captcha_results WHERE owner_key=? AND profile_id=? AND day>=? AND day<=?" +
        (input.game ? " AND game=?" : "") + " GROUP BY game ORDER BY game").all(digest(input.owner), input.profileId, start, today,
        ...(input.game ? [input.game] : [])) as CaptchaStatisticsRow[];
      return rows;
    },
  };
}
