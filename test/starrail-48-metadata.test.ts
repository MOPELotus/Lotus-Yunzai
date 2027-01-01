import { expect, test } from "bun:test";
import { builtinResourceDirectory } from "../lib/builtin-resources.ts";
import { readPanelDamageMetadata, readTheme, makePanelDetailCard } from "../plugins/starrail/panel-card.ts";
import { normalizePanel } from "../plugins/starrail/panel-model.ts";

for (const [id, name, atk, element, path] of [[1514, "艾莲", 756.756, "冰", "毁灭"], [1515, "耀嘉音", 659.736, "量子", "同谐"]] as const) {
  test(`native Star Rail 4.8 catalog resolves ${id} through panel metadata`, async () => {
    const theme = await readTheme(builtinResourceDirectory("games/miao"));
    const snapshot = normalizePanel("100000001", [{ id, level: 80, rank: 0 }]);
    const avatar = snapshot.avatars[0]!;
    expect(avatar.name).toBe(name);
    const metadata = await readPanelDamageMetadata(avatar, theme);
    expect(metadata?.character).toMatchObject({ id, name, elem: element, weapon: path, sp: 240,
      baseAttr: { atk }, talentCons: { e: 3, t: 3, a: 5, q: 5 } });
    const character = metadata!.character as any;
    expect(Object.keys(character.attr)).toHaveLength(7);
    expect(Object.keys(character.tree)).toHaveLength(10);
    expect(Object.keys(character.treeData)).toHaveLength(13);
    for (const key of ["atk", "hp", "def"]) expect(character.attr[6].attrs[key] + 79 * character.attr[6].grow[key]).toBeCloseTo(character.baseAttr[key], 7);
    for (const skill of Object.values(character.talent) as any[]) {
      expect(character.talentId[skill.id]).toBeDefined();
      const longId = String(skill.id).slice(0, 4) + "0" + String(skill.id).slice(4);
      expect(character.talentId[longId]).toBe(character.talentId[skill.id]);
      expect((theme.characters[String(id)] as any).talentId[longId]).toBe(character.talentId[skill.id]);
      expect(skill.desc).not.toMatch(/#\d+\[/);
    }
    for (const node of Object.values(character.treeData) as any[]) {
      expect(node.desc ?? "").not.toMatch(/#\d+\[/);
      for (const child of node.children ?? []) expect(character.treeData[child]).toBeDefined();
    }
    const model = await makePanelDetailCard(snapshot, avatar, theme, new AbortController().signal, { localOnly: true, builtInPortraitOnly: true });
    expect(model.data.name).toBe(name);
    expect(model.damageRows).toHaveLength(0);
  });
}
