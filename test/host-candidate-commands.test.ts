import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCaptchaStatistics } from "../lib/captcha-stats.ts";
import { withDualGatewayFixture } from "./host-dual-gateway-fixture.ts";

test("host registers private statistics and dynamically authorized audience commands without default roster requests", async () => {
  await withDualGatewayFixture("host-candidate-statistics", 'master: ["99:42", "100:91"]\ndisablePrivate: false\n',
    async ({ root, onebot, milky, sendOneBot, sendMilky }) => {
      async function reply(command: string, fields: object = {}) {
        sendOneBot(command, fields);
        const result = await onebot.next("send_msg"); result.respond({ message_id: 310 }); return String(result.params.message);
      }
      const stats = await reply("#过码统计 今日 原神 档案2");
      expect(stats).toContain("档案：2"); expect(stats).toContain("已通过：1"); expect(stats).toContain("未完成：1");
      expect(await reply("#过码统计 今日 原神 档案2", { message_type: "group", sub_type: "normal", group_id: 701 }))
        .toContain("本人私聊");
      await sendMilky("#过码统计 今日 原神 档案2");
      const other = await milky.next("send_private_message");
      expect(JSON.stringify(other.params.message)).toContain("已通过：0"); other.respond({ message_seq: 311 });
      expect(await reply("#签到范围")).toContain("档案");
      expect(await reply("#设置签到范围 档案")).toContain("档案");
      const scope = () => readFile(join(root, "data/checkin-audience/scope.json"), "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      expect(await scope()).toBeUndefined();
      await sendMilky("#设置签到范围 好友");
      const denied = await milky.next("send_private_message");
      expect(JSON.stringify(denied.params.message)).toContain("仅主人"); denied.respond({ message_seq: 312 });
      expect(await scope()).toBeUndefined();
      expect(onebot.calls).toEqual([]); expect(milky.calls).toEqual([]);
    }, 4_000, undefined, async root => {
      const stats = createCaptchaStatistics(join(root, "data/captcha/statistics.sqlite"));
      stats.record({ qq: "42", profileId: 2, game: "gs" }, { type: "accepted" }, "fixture-host-first");
      stats.record({ qq: "42", profileId: 2, game: "gs" }, { type: "failed" }, "fixture-host-second");
      stats.close();
    });
}, 15_000);

test("host resumes an ambiguous nickname query through normal dispatch with its original sender and connection", async () => {
  await withDualGatewayFixture("host-candidate-nickname", "disablePrivate: false\n", async ({ onebot, sendOneBot }) => {
    const group = { message_type: "group", sub_type: "normal", group_id: 701, sender: { user_id: 42, nickname: "actor", role: "member" } };
    const members = [
      { group_id: 701, user_id: 99, nickname: "bot" },
      { group_id: 701, user_id: 43, nickname: "小荷" },
      { group_id: 701, user_id: 44, nickname: "小荷" },
    ];
    sendOneBot("#面板&小荷", group);
    const roster = await onebot.next("get_group_member_list");
    expect(roster.params).toMatchObject({ group_id: 701, no_cache: true }); roster.respond(members);
    const choices = await onebot.next("send_msg");
    expect(choices.params.group_id).toBe(701); expect(String(choices.params.message)).toContain("#选择查询成员"); choices.respond({ message_id: 320 });
    sendOneBot("#选择查询成员 2", group);
    (await onebot.next("get_group_member_list")).respond(members);
    const result = await onebot.next("send_msg");
    expect(result.params).toMatchObject({ group_id: 701, message: "fixture-query:42:44:#面板" }); result.respond({ message_id: 321 });
    sendOneBot("#面板", group);
    const self = await onebot.next("send_msg");
    expect(self.params.message).toBe("fixture-query:42:self:#面板"); self.respond({ message_id: 322 });
    expect(onebot.calls).toEqual([]);
  }, 4_000, undefined, async root => {
    const plugin = join(root, "plugins/genshin"); await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "package.json"), JSON.stringify({ name: "@lotus-yunzai/genshin", lotusYunzai: { entry: "./index.ts", games: ["genshin"] } }));
    await writeFile(join(plugin, "index.ts"), `export default { commands: {}, fallback(_message, context) {
      if (context.normalizedMessage !== "#面板") return;
      const target = typeof context.message === "string" ? undefined : context.message?.find(part => part.type === "at");
      return "fixture-query:" + context.user_id + ":" + (target?.qq ?? "self") + ":" + context.normalizedMessage;
    } };`);
  });
}, 15_000);
