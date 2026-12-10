import type { createProfileStore, Game } from '@lotus-yunzai/account';
import { createProfileHoyoClient, type HoyoTransport } from '@lotus-yunzai/hoyo-client';
import { previewRedeemIdentity } from '@lotus-yunzai/hoyo-client/redeem-submit';
import { createCnRedeemSession } from '../packages/hoyo-client/redeem-renew.ts';
import { createRedeemAccountPacing } from './redeem-account-pacing.ts';
import type { PreviewProfile, PreviewRoleAccess } from './redeem-code-runner.ts';

/** Shared scoped account/role verification for automatic domestic redemption. */
export function createRedeemProfileAccess(profiles: ReturnType<typeof createProfileStore>, transport: HoyoTransport, options: {
  readonly verify?: () => Promise<void>;
  readonly notify?: (profile: PreviewProfile, reply: string, signal: AbortSignal | undefined, verify: () => Promise<void>) => Promise<unknown>;
} = {}) {
  const client = createProfileHoyoClient(profiles, transport), pacing = createRedeemAccountPacing();
  return async (profile: PreviewProfile, game: Game, signal?: AbortSignal): Promise<PreviewRoleAccess | undefined> => {
    await options.verify?.(); signal?.throwIfAborted();
    const { qq, profileId } = profile;
    const initial = await profiles.previewRedeemAccount(qq, profileId, game);
    if (!initial || !previewRedeemIdentity(initial)) return;
    const result = await client.fetchBoundRoles(initial, game, signal);
    const account = await profiles.previewRedeemAccount(qq, profileId, game);
    if (!account || account.revision !== result.context.revision || (account.selectedUid !== initial.selectedUid &&
      (initial.selectedUid || result.roles.filter(role => role.uid === account.selectedUid).length !== 1))) return;
    const accountId = previewRedeemIdentity(account); if (!accountId) return;
    let selectedUid = account.selectedUid;
    const session: ReturnType<typeof createCnRedeemSession> = createCnRedeemSession(account, game, (url, init) =>
      pacing.run(accountId, init.signal, async () => { await session.verify(); init.signal?.throwIfAborted(); return transport(url, init); }), {
      async verify(candidate) {
        await options.verify?.(); signal?.throwIfAborted();
        const current = await profiles.previewRedeemAccount(qq, profileId, game);
        if (!current || current.revision !== candidate.revision || current.selectedUid !== selectedUid ||
          previewRedeemIdentity(current) !== accountId) throw new Error('redeem-profile-changed');
      },
      async renew(candidate, role, active) {
        await options.verify?.(); active?.throwIfAborted();
        await client.refreshCredentials(candidate); active?.throwIfAborted();
        const current = await profiles.previewRedeemAccount(qq, profileId, game);
        if (!current || (current.selectedUid !== selectedUid && (selectedUid || current.selectedUid !== role.uid)) ||
          previewRedeemIdentity(current) !== accountId) throw new Error('redeem-profile-changed');
        const roles = await client.fetchCheckinRoles(current, game, active);
        if (!roles.some(item => item.uid === role.uid && item.region === role.region)) throw new Error('redeem-role-changed');
        selectedUid = current.selectedUid; return current;
      },
      onDiagnostic: diagnostic => console.warn({ event: 'preview-redeem-diagnostic', game, diagnostic }),
    });
    return { accountId, roles: result.roles, selectedUid: account.selectedUid, submit: session.submit,
      async notify(reply, active) {
        await session.verify();
        const settings = await profiles.previewRedeemSettings(qq, profileId);
        if (!settings.enabled || !settings.games.includes(game) || settings.revision !== session.current.revision) return;
        await options.notify?.(profile, reply, active ?? signal, session.verify);
      },
    };
  };
}
