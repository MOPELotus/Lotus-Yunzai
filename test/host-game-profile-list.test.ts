import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withDualGatewayFixture } from "./host-dual-gateway-fixture.ts";

test("OneBot and Milky host list routing preserves friend privacy, group masking, continuation, filters and recall on renderer failure", async () => {
  const preload = `
import {appendFileSync} from 'node:fs';
const timer=globalThis.setTimeout;
globalThis.setTimeout=(fn,delay,...args)=>{
 if(delay===120000&&new Error().stack?.includes('onebot-calls.ts'))appendFileSync('./list-recall.txt',String(delay)+'\\n');
 return timer(fn,delay,...args);
};
Bun.env.LOTUS_PROFILE_DIR='./profiles';
const fetchLocal=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
 const url=new URL(input instanceof Request?input.url:input);
 if(url.hostname==='127.0.0.1')return fetchLocal(input,options);
 appendFileSync('./unexpected-network.txt',url.origin+url.pathname+'\\n');throw Error('fixture blocks external HTTP');
};`;
  await withDualGatewayFixture("profile-list-contract", "disablePrivate: false\n", async ({ root, sendOneBot, sendMilky, onebot, milky }) => {
    let sequence = 500;
    const one = async (text: string, fields?: object) => {
      sendOneBot(text, fields); const reply = await onebot.next("send_msg");
      const body = JSON.stringify(reply.params); reply.respond({ message_id: sequence++ });
      expect(body).not.toContain("fixture-private"); expect(body).not.toContain("999999999"); return body;
    };
    const privateList = await one("#档案列表");
    expect(privateList).toContain("100000001"); expect(privateList).toContain("第 1 / 2 页");
    const group = await one("#档案列表", { message_type: "group", sub_type: "normal", group_id: 701 });
    expect(group).toContain("10*****01"); expect(group).not.toContain("100000001");
    const continued = await one("#原神档案列表 第2页", { message_type: "group", sub_type: "normal", group_id: 701 });
    expect(continued).toContain("第 2 / 2 页"); expect(continued).not.toContain("100000009");
    const filtered = await one("*档案列表");
    expect(filtered).toContain("星铁"); expect(filtered).not.toContain("100000001"); expect(filtered).not.toContain("原神");
    expect(await one("#当前档案")).toContain("原神：档案 1");
    expect((await sendMilky("#原神档案列表 第2页", { sender_id: 42, peer_id: 42 })).status).toBe(200);
    const last = await milky.next("send_private_message"), body = JSON.stringify(last.params);
    expect(last.params).toMatchObject({ user_id: 42 }); expect(body).toContain("100000009"); expect(body).toContain("100000010");
    expect(body).not.toContain("fixture-private"); last.respond({ message_seq: sequence++ });
    expect(await Bun.file(join(root, "unexpected-network.txt")).exists() ? await Bun.file(join(root, "unexpected-network.txt")).text() : "").toBe("");
    expect(await Bun.file(join(root, "data/account/game-defaults/42/1.json")).exists()).toBe(false);
    const until = performance.now() + 1_000;
    while (!await Bun.file(join(root, "list-recall.txt")).exists() && performance.now() < until) await Bun.sleep(10);
    expect(await readFile(join(root, "list-recall.txt"), "utf8")).toContain("120000\n");
  }, 3000, preload, async root => {
    // The isolated host tests the presentation-failure contract; physical card output has separate GPU evidence.
    await writeFile(join(root, "lib/game-profile-list-card.ts"), "export async function renderGameProfileListCard(){throw Error('fixture-private-render-error')}\n");
    await mkdir(join(root, "profiles"));
    const archive = (owner: string, uids: string[]) => Bun.YAML.stringify({ user: { qq: owner }, profile: { id: 1 },
      device: { id: `fixture-${owner}`, fp: "0123456789abc", bound: true }, account: {
      stuid: owner + "01", cookie: `account_id=${owner}01;ltoken=fixture-private-cookie`, stoken: "fixture-private-stoken",
      current_uid: { gs: uids[0] }, game_roles: { gs: uids.map(uid => ({ uid, region: "cn_gf01", game_biz: "hk4e_cn" })), sr: [], zzz: [] },
    } });
    await writeFile(join(root, "profiles/42.yaml"), archive("42", Array.from({ length: 10 }, (_, index) => String(100000001 + index))));
    await writeFile(join(root, "profiles/43.yaml"), archive("43", ["999999999"]));
  });
}, 12_000);
