import { setTimeout as delay } from "node:timers/promises";
import { MAX_PROFILE_ID } from "@lotus-yunzai/account";
import { isRedeemCode } from "@lotus-yunzai/hoyo-client/redeem-submit";
import type { PreviewSubmissionStatus } from "./redeem-code-runner.ts";

export const manualRedeemBatchLimit = 20;
const batchCommand = /^([#*%％])(?:(原神|星铁|绝区零))?批量(?:兑换码(?:使用)?|兑换)([\s\S]*)$/u;
export type ManualRedeemBatchOutcome = PreviewSubmissionStatus | "duplicate" | "not-submitted";
export interface ManualRedeemBatchRequest {
  readonly game: "gs" | "sr" | "zzz";
  readonly profileId: number;
  readonly codes: readonly string[];
  readonly duplicates: number;
}
export type ManualRedeemBatchParse = { readonly request: ManualRedeemBatchRequest } |
  { readonly error: "usage" | "limit" | "profile" };

export function isManualRedeemBatchCommand(message: string) { return batchCommand.test(message.trim()); }

/** A batch always names its own profile; no owner/QQ selector is accepted. */
export function parseManualRedeemBatch(message: string): ManualRedeemBatchParse | undefined {
  const match = batchCommand.exec(message.trim());
  if (!match) return;
  if (match[3]!.length > 4_096) return { error: "limit" };
  const input = /^\s*档案\s*([1-9]\d{0,2})\s+([\s\S]+)$/u.exec(match[3]!);
  if (!input) return { error: "usage" };
  const profileId = Number(input[1]);
  if (profileId > MAX_PROFILE_ID) return { error: "profile" };
  const entries = input[2]!.split(/[\s,，;；]+/u).filter(Boolean);
  if (entries.length > manualRedeemBatchLimit) return { error: "limit" };
  if (!entries.length || entries.some(code => !isRedeemCode(code))) return { error: "usage" };
  const seen = new Set<string>(), codes: string[] = [];
  for (const code of entries) {
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); codes.push(code);
  }
  const game = match[2] === "绝区零" || !match[2] && ["%", "％"].includes(match[1]!) ? "zzz"
    : match[2] === "星铁" || !match[2] && match[1] === "*" ? "sr" : "gs";
  return { request: { game, profileId, codes, duplicates: entries.length - codes.length } };
}

export interface ManualRedeemBatchRow {
  readonly index: number;
  readonly reply?: string;
  readonly outcome: ManualRedeemBatchOutcome;
}
/** Stops on uncertain writes, login changes and service limits. It never retries a code. */
export async function runManualRedeemBatch(request: ManualRedeemBatchRequest, options: {
  readonly signal: AbortSignal;
  readonly execute: (code: string) => Promise<{ readonly reply?: string; readonly outcome: ManualRedeemBatchOutcome }>;
  readonly progress?: (completed: number, total: number) => unknown;
  readonly wait?: (milliseconds: number, signal: AbortSignal) => Promise<unknown>;
}): Promise<{ readonly rows: readonly ManualRedeemBatchRow[]; readonly remaining: number }> {
  const rows: ManualRedeemBatchRow[] = [];
  const wait = options.wait ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  const safeToContinue = new Set<ManualRedeemBatchOutcome>(["succeeded", "already-used", "expired", "invalid", "duplicate"]);
  for (let index = 0; index < request.codes.length; index++) {
    options.signal.throwIfAborted();
    if (index) { await wait(1_000, options.signal); options.signal.throwIfAborted(); }
    const result = await options.execute(request.codes[index]!);
    rows.push({ index: index + 1, ...result });
    if (!safeToContinue.has(result.outcome)) break;
    if ((index + 1) % 5 === 0 && index + 1 < request.codes.length) {
      try { await options.progress?.(index + 1, request.codes.length); } catch { /* Reporting does not alter redemption. */ }
    }
  }
  return { rows, remaining: request.codes.length - rows.length };
}
