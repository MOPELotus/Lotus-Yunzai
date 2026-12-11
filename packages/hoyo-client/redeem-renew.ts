import type { ProfileAccountContext } from '@lotus-yunzai/account';
import type { HoyoTransport } from './credentials.ts';
import { HoyoRequestError } from './errors.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { previewRedeemIdentity, submitPreviewCode, type CnRedeemGame, type RedeemDiagnostic, type RedeemDiagnosticHandler, type PreviewRedeemStatus } from './redeem-submit.ts';

const unauthenticated = new Set([-100, -1071, 10001, 10101, 10102, 10103]);
export function isRedeemLoginRefusal(diagnostic: RedeemDiagnostic) {
  return diagnostic.httpStatus === 401 || unauthenticated.has(diagnostic.retcode ?? 0);
}

type Role = { readonly uid: string; readonly region: string };
export function createCnRedeemSession(initial: ProfileAccountContext, game: CnRedeemGame, transport: HoyoTransport, options: {
  readonly verify: (profile: ProfileAccountContext) => Promise<void>;
  readonly renew: (profile: ProfileAccountContext, role: Role, signal?: AbortSignal) => Promise<ProfileAccountContext>;
  readonly onDiagnostic?: RedeemDiagnosticHandler;
  readonly pacing?: boolean;
  readonly now?: () => number;
  readonly wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}) {
  let current = initial, renewed = false;
  let lastSubmission: number | undefined;
  const identity = previewRedeemIdentity(initial);
  const now = options.now ?? Date.now, wait = options.wait ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  const pacedTransport: HoyoTransport = async (url, init) => {
    if (options.pacing !== false && lastSubmission !== undefined) {
      const remaining = Math.max(0, 6_000 - (now() - lastSubmission));
      if (remaining) await wait(remaining, init.signal ?? undefined);
    }
    init.signal?.throwIfAborted();
    await options.verify(current);
    lastSubmission = now();
    return transport(url, init);
  };
  return {
    get current() { return current; },
    verify: () => options.verify(current),
    async submit(code: string, role: Role, signal?: AbortSignal): Promise<{ status: PreviewRedeemStatus; retryAfterLogin?: boolean; serviceRateLimited?: boolean }> {
      signal?.throwIfAborted();
      let refused = false;
      const diagnostic: RedeemDiagnosticHandler = entry => {
        refused ||= isRedeemLoginRefusal(entry);
        return options.onDiagnostic?.(entry);
      };
      const result = await submitPreviewCode(current, game, role, code, pacedTransport, signal, () => options.verify(current), diagnostic);
      if (!refused || result.status === 'succeeded' || result.status === 'already-used') return result;
      if (renewed) return { status: 'blocked', retryAfterLogin: true };
      renewed = true;
      signal?.throwIfAborted();
      await options.verify(current);
      let refreshed: ProfileAccountContext;
      try { refreshed = await options.renew(current, role, signal); } catch {
        signal?.throwIfAborted();
        return { status: 'blocked', retryAfterLogin: true };
      }
      signal?.throwIfAborted();
      if (!identity || previewRedeemIdentity(refreshed) !== identity || refreshed.qq !== initial.qq || refreshed.profileId !== initial.profileId) {
        throw new HoyoRequestError('profile-changed', 'redeem-renew-identity-changed');
      }
      await options.verify(refreshed);
      current = refreshed;
      refused = false;
      const retried = await submitPreviewCode(current, game, role, code, pacedTransport, signal, () => options.verify(current), diagnostic);
      return refused ? { status: 'blocked', retryAfterLogin: true } : retried;
    },
  };
}
