import { createTranslator } from '../packages/i18n/index.ts';
import catalog from '../i18n/zh-CN.json';
import { createProfileStore, MAX_PROFILE_ID, ProfileError } from '@lotus-yunzai/account';
import { createProfileHoyoClient, HoyoRequestError } from '@lotus-yunzai/hoyo-client';
import { readPlanetRecord, type PlanetRecord } from '../packages/hoyo-client/planet-record.ts';
import type { HoyoTransport } from '../packages/hoyo-client/credentials.ts';
type PlanetRenderer = typeof import('./planet-card.ts').renderPlanetCard;
import type { CommandModule } from './commands.ts';
import { segment } from './messages.ts';
const $t = createTranslator('core', catalog.messages);
const pattern = /^#(?:星布谷地(战绩|资料|图鉴|居民)|星球名片)(?:\s*档案\s*([1-9]\d{0,2}))?$/u;

export function planetCommands(directory: string | undefined, lifecycle: AbortSignal, transport: HoyoTransport,
  { render = async (...args) => (await import('./planet-card.ts')).renderPlanetCard(...args) }: { readonly render?: PlanetRenderer } = {}): CommandModule {
  const profiles = createProfileStore(directory), client = createProfileHoyoClient(profiles, transport);
  return { name: '@lotus-yunzai/planet', commands: {}, async fallback(message, context) {
    const match = pattern.exec(message); if (!match) return;
    const id = Number(match[2] ?? 1), qq = String(context.user_id);
    if (!context.user_id || id > MAX_PROFILE_ID) return $t('lib.planet.missing', { id });
    const signal = AbortSignal.any([lifecycle, context.privateCredentialSignal ?? lifecycle, AbortSignal.timeout(180_000)]);
    try {
      let account = await profiles.accountContext(qq, id);
      let roles;
      try { roles = await client.fetchCheckinRoles(account, 'hyg', signal); }
      catch (error) {
        if (!(error instanceof HoyoRequestError) || ![-100,10001,10101,10102,10103].includes(error.retcode ?? 0)) throw error;
        account = await client.refreshCredentials(account);
        roles = await client.fetchCheckinRoles(account, 'hyg', signal);
      }
      let role = roles.find(role => role.chosen) ?? roles[0];
      if (!role) return $t('lib.planet.missing', { id });
      const synced = await profiles.syncPlanetCheckinDefaults(qq, id, account.revision, roles, signal);
      account = { ...account, revision: synced.revision };
      const verify = async () => {
        signal.throwIfAborted();
        if ((await profiles.accountContext(qq, id)).revision !== account.revision) throw new ProfileError('changed', $t('lib.planet.changed'));
      };
      await verify();
      let record: PlanetRecord;
      try { record = await readPlanetRecord({ ...account, role }, transport, { signal, verify }); }
      catch (error) {
        if (!(error instanceof HoyoRequestError) || ![-100,10001,10101,10102,10103].includes(error.retcode ?? 0)) throw error;
        await verify();
        account = await client.refreshCredentials(account);
        const refreshedRoles = await client.fetchCheckinRoles(account, 'hyg', signal);
        role = refreshedRoles.find(candidate => candidate.uid === role!.uid && candidate.region === role!.region);
        if (!role) return $t('lib.planet.missing', { id });
        record = await readPlanetRecord({ ...account, role }, transport, { signal, verify });
      }
      const replies = [];
      const pages = match[1] === '居民' ? Math.max(1, Math.ceil(record.residents.length / 8)) : 1;
      for (let page = 0; page < pages; page++) {
        const view = pages > 1 ? { ...record, residents: record.residents.slice(page * 8, page * 8 + 8) } : record;
        const { png } = await render(view, match[1], id);
        await verify(); replies.push(segment.image(png));
      }
      return replies.length === 1 ? replies[0] : { type: 'forward', nodes: replies };
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ProfileError) return $t(error.code === 'changed' ? 'lib.planet.changed' : 'lib.planet.missing', { id });
      if (error instanceof HoyoRequestError) return error.message;
      return $t('lib.planet.failed');
    }
  } };
}
