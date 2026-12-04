import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { builtinResourceDirectory } from '../builtin-resources.ts';
import { brandFooterText, type BrandGame } from '../../packages/skia/brand-format.ts';

export function legacyBrandGame(data: Record<string, unknown>, file: string): BrandGame | undefined {
  const names: Record<string, BrandGame> = { gs: '原神', gi: '原神', genshin: '原神', sr: '崩坏：星穹铁道', hsr: '崩坏：星穹铁道', starrail: '崩坏：星穹铁道', zzz: '绝区零', planet: '星布谷地' };
  if (typeof data.game === 'string') return names[data.game] ?? Object.values(names).find(value => value === data.game);
  const module = /(?:^|\/)plugins\/(genshin|starrail|zzz|planet)\//u.exec(file.replaceAll('\\', '/'))?.[1];
  return module ? names[module] : undefined;
}

function footerColor(html: string): '#000' | '#fff' {
  let background: string | undefined;
  for (const match of html.matchAll(/(?:^|[}\s])(?:body|#container|\.container)\s*\{([^}]+)\}/giu)) {
    if (/background(?:-image)?\s*:[^;]*url\(/iu.test(match[1]!)) return '#fff';
    for (const declaration of match[1]!.matchAll(/background(?:-color)?\s*:\s*(#[a-f0-9]{3,6})\s*(?:;|$)/giu)) background = declaration[1];
  }
  if (!background) return '#fff';
  let hex = background.slice(1);
  if(hex.length === 3) hex = [...hex].map(c => c + c).join('');
  if(hex.length !== 6) return '#fff';
  const channels = [0,2,4].map(i => parseInt(hex.slice(i,i+2),16));
  return channels[0]! * .2126 + channels[1]! * .7152 + channels[2]! * .0722 > 155 ? '#000' : '#fff';
}

/** Applied after localization and compilation; source template bytes and translation keys remain intact. */
export function normalizeLegacyBrandFooter(html: string, data: Record<string, unknown>, file: string): string {
  const game = legacyBrandGame(data, file);
  let changed = false;
  const result = html.replace(/(<([a-z][\w-]*)\b[^>]*\bclass\s*=\s*(["'])[^"']*\bcopyright\b[^"']*\3[^>]*>)([^<]*)(<\/\2\s*>)/giu,
    (match, opening: string, _tag: string, _quote: string, value: string, closing: string) => {
      if (!/^(?:Created\s+By\s+)?Lotus[- ]Yunzai(?:\s*[·|•—-][^<>]*)?\s*$/iu.test(value.trim())) return match;
      changed = true;
      return opening.replace(/>$/u, ' data-lotus-brand-footer>') + brandFooterText(value.trim(), game) + closing;
    });
  if (!changed) return html;
  const color = footerColor(result);
  const shadow = color === '#000' ? '#fff' : '#000';
  const font = pathToFileURL(join(builtinResourceDirectory('games/miao'), 'common/font/HYWH-65W.ttf')).href;
  const style = `<style>@font-face{font-family:LotusLegacyFooter;src:url("${font}")} [data-lotus-brand-footer]{font-family:LotusLegacyFooter,sans-serif!important;font-size:14px!important;font-weight:normal!important;text-align:center!important;padding-left:0!important;color:${color};text-shadow:1px 1px 1px ${shadow}}</style>`;
  return /<\/head\s*>/iu.test(result) ? result.replace(/<\/head\s*>/iu, style + '</head>') : style + result;
}
