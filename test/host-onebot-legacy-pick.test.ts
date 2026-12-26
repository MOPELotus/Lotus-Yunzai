import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDualGatewayFixture } from "./host-dual-gateway-fixture.ts";

test("trusted host plugin reaches OneBot reaction parity through Bot[id] without adding a user command to shipped modules", async () => {
  await withDualGatewayFixture("host-onebot-pick-parity", "disablePrivate: false\n", async ({ onebot, sendOneBot }) => {
    sendOneBot("#fixture-legacy-pick");
    const reaction = await onebot.next("set_msg_emoji_like");
    expect(reaction.params).toEqual({ message_id: 777, emoji_id: "76", set: true });
    reaction.respond({ marker: "fixture-receipt" });
    const result = await onebot.next("send_msg");
    expect(result.params).toMatchObject({ user_id: 42, message: "fixture-pick:99:ok:fixture-receipt" });
    result.respond({ message_id: 778 });
    expect(onebot.calls).toEqual([]);
  }, 4_000, undefined, async root => {
    const plugin = join(root, "plugins/trss-pick-fixture"); await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "package.json"), JSON.stringify({ name: "@fixture/trss-pick", lotusYunzai: { entry: "./index.ts" } }));
    await writeFile(join(plugin, "index.ts"), `export default { commands: { async "#fixture-legacy-pick"() {
      const bot = globalThis.Bot[99]; const receipt = await bot.pickGroup(701).setReaction(777, "76");
      return "fixture-pick:" + bot.uin + ":" + receipt.status + ":" + receipt.data.marker;
    } } };`);
  });
}, 15_000);
