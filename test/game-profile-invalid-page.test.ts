import { expect, test } from "bun:test";
import { createGameProfileCommands, matchGameProfileCommand } from "../lib/game-profile-commands.ts";

test("invalid list page syntax retains its command and game without reading or changing profiles", async () => {
  let reads = 0, writes = 0;
  const command = createGameProfileCommands({
    async listIds() { reads++; return []; },
    async describe() { reads++; throw Error("unexpected profile read"); },
    async requestSelectedContext() { reads++; throw Error("unexpected role read"); },
  }, {
    async read() { reads++; return {}; },
    async select() { writes++; return false; },
  });
  for (const [input, prefix] of [
    ["#档案列表 第0页", "#"], ["*档案列表 2", "*"], ["%档案列表 第01页", "%"],
    ["＊档案列表 abc", "*"], ["％档案列表 第2页 extra", "%"],
    ["#星铁档案列表 第-1页", "*"], ["#绝区零档案列表 2", "%"], ["#原神档案列表 第100000页", "#"],
  ]) {
    const parsed = matchGameProfileCommand(input!)!;
    expect(parsed).toMatchObject({ kind: "invalid", action: "list" });
    const reply = await command(parsed, { user: 42, signal: new AbortController().signal, isCurrent: () => true });
    expect(reply).toContain("页");
    expect(reply).toContain(`${prefix}档案列表 第2页`);
    expect(reply).not.toContain("切换档案");
  }
  expect(reads).toBe(0); expect(writes).toBe(0);
});
