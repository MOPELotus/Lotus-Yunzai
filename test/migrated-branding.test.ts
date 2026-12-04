import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { translateTemplate } from '../lib/i18n-templates.ts';
test('legacy display copy uses project scoring terminology while preserving compatibility commands and source files', async () => {
 const cases=['artis-mark.html','profile-detail.html','rank-profile-list.html'];
 for(const name of cases){
  const path='resources/builtin/games/miao/character/'+name;
  const raw=await readFile(new URL('../'+path,import.meta.url),'utf8');
  const rendered=translateTemplate(raw,path);
  expect(rendered).not.toMatch(/喵喵版|反馈给喵喵|喵喵权重/u);
  if(name==='rank-profile-list.html')expect(rendered).toContain('#喵喵设置');
 }
});
