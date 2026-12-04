import { expect, test } from 'bun:test';
import { legacyBrandGame, normalizeLegacyBrandFooter } from '../lib/renderer/brand-footer.ts';
test('legacy game data overrides reused source template', () => {
 expect(legacyBrandGame({game:'sr'}, '/plugins/genshin/profile.html')).toBe('崩坏：星穹铁道');
 expect(legacyBrandGame({game:'unknown'}, '/plugins/genshin/profile.html')).toBeUndefined();
 expect(legacyBrandGame({}, '/plugins/planet/card.html')).toBe('星布谷地');
});
test('only pure copyright brand is normalized after template translation', () => {
 const input = '<html><head></head><body><p>Created By Lotus-Yunzai</p><div class="copyright">Created By Lotus-Yunzai · StarRail</div></body></html>';
 const output = normalizeLegacyBrandFooter(input,{game:'sr'}, '/tmp/reused.html');
 expect(output).toContain('>Lotus-Yunzai · 崩坏：星穹铁道</div>');
 expect(output).toContain('<p>Created By Lotus-Yunzai</p>');
 expect(output).toContain('LotusLegacyFooter');
 const mixed = '<div class="copyright">已归档 12 个月 · Lotus-Yunzai</div>';
 expect(normalizeLegacyBrandFooter(mixed, {}, '/tmp/a.html')).toBe(mixed);
 const custom = '<div class="copyright"><a href="/">私人追加文字</a></div>';
 expect(normalizeLegacyBrandFooter(custom, {}, '/tmp/a.html')).toBe(custom);
});
