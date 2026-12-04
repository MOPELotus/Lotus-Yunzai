import { createTranslator } from '../packages/i18n/index.ts';
import catalog from '../i18n/zh-CN.json';
import type { PlanetRecord } from '../packages/hoyo-client/planet-record.ts';
import { loadOfficialArtwork } from '../packages/account/official-artwork.ts';
import { renderPersonalOverview, nativeGenshinResourcesDirectory, type PersonalOverviewModel } from '../plugins/genshin/panel/personal-record-card.ts';
import { readPanelTheme } from '../plugins/genshin/panel/theme.ts';
import type { PngRender } from '@lotus-yunzai/skia';
const $t = createTranslator('core', catalog.messages);
type Mode = Parameters<typeof renderPersonalOverview>[2];

export function planetOverviewModel(record: PlanetRecord, profileId: number, kind?: string): PersonalOverviewModel {
  const collection = record.codex.items.map(item => [item.name, `${item.current}/${item.total}`] as const);
  const metrics: (readonly [string, number | string])[] = kind === '居民' ? record.residents.slice(0, 8).map(row => [row.name, row.level] as const) : kind === '图鉴' ? [
    [$t('lib.planet.scoreLabel'), record.codex.score], [$t('lib.planet.collectionLabel'), `${record.codex.current}/${record.codex.total} (${record.codex.percent}%)`], ...collection,
  ] : [
    [$t('lib.planet.daysLabel'), record.loginDays], [$t('lib.planet.treeLabel'), record.treeLevel], [$t('lib.planet.scoreLabel'), record.codex.score],
    ...collection,
    [$t('lib.planet.statusLabel'), $t(record.online ? 'lib.planet.online' : 'lib.planet.offline')],
    [$t('lib.planet.recentAchievementLabel'), record.recentAchievement],
  ];
  const rows = [];
  for (let i = 0; i < metrics.length; i += 3) rows.push(metrics.slice(i, i + 3));
  return { name: `${record.nickname} · ${$t('lib.planet.profile', { id: profileId })}`, uid: record.uid,
    rows, avatars: record.residents.slice(0, 8).map(row => ({ name: row.name, level: row.level, element: '' })) };
}

export async function renderPlanetCard(record: PlanetRecord, kind: string | undefined, profileId: number, mode: Mode = 'auto'): Promise<PngRender> {
  const model = planetOverviewModel(record, profileId, kind);
  const signal = AbortSignal.timeout(12_000);
  const artwork = await loadOfficialArtwork([record.avatar, ...record.residents.slice(0, 8).map(row => row.icon)], { signal });
  const badge = record.avatar ? artwork.get(record.avatar) : undefined;
  const portraits = record.residents.slice(0, 8).map(row => row.icon ? artwork.get(row.icon) : undefined);
  const theme = await readPanelTheme(nativeGenshinResourcesDirectory(), '');
  return renderPersonalOverview(model, theme, mode, {
    logoText: $t('lib.planet.game'), sectionTitle: $t(kind === '居民' ? 'lib.planet.residentLabel' : 'lib.planet.collectionLabel'),
    footerBrand: `Lotus-Yunzai · ${$t('lib.planet.game')}`, badge, portraits, portraitFit: 'contain', nameLabels: true,
    meta: [$t('lib.planet.planet', { name: record.planet }),
      [$t('lib.planet.galaxy', { name: record.galaxy }), $t('lib.planet.collection', record.codex)].join(' · ')],
  });
}
