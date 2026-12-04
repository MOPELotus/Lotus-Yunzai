export type BrandGame = '原神' | '崩坏：星穹铁道' | '绝区零' | '星布谷地';
const games: readonly [RegExp, BrandGame][] = [
  [/原神|Genshin/iu, '原神'],
  [/星铁|星穹铁道|StarRail|Honkai/iu, '崩坏：星穹铁道'],
  [/绝区零|ZZZ|Zenless/iu, '绝区零'],
  [/星布谷地|Petit.?Planet/iu, '星布谷地'],
];
export function brandFooterText(value: string, game?: BrandGame): string {
  const selected = game ?? games.find(([pattern]) => pattern.test(value))?.[1];
  return 'Lotus-Yunzai' + (selected ? ' · ' + selected : '');
}
