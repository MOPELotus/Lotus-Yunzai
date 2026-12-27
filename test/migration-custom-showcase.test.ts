import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectShowcaseSettings } from "../lib/migration-showcase.ts";
import { rejectionReason } from "../lib/plugins/policy.ts";
import { genshinShowcaseTarget } from "../plugins/genshin/panel/showcase-client.ts";
import { showcaseTarget } from "../plugins/starrail/panel-showcase.ts";

test("modern custom showcase migration preserves validated endpoints and display names for the actual consumers", async () => {
  const result = await projectShowcaseSettings({ genshin: { showcase_server: "552", showcase_url: "https://gs.example/{uid}", showcase_name: "GS 'display'" },
    starrail: { showcase_server: "5", showcase_url: "https://sr.example/?uid=", showcase_name: "SR display" } });
  expect(result.deferred).toEqual([]);
  expect(result.config).toEqual({ genshin: { showcase_server: "552", showcase_url: "https://gs.example/{uid}", showcase_name: "GS 'display'" },
    starrail: { showcase_server: "5", showcase_url: "https://sr.example/?uid=", showcase_name: "SR display" } });
  const gs = result.config.genshin!, sr = result.config.starrail!;
  expect(genshinShowcaseTarget({ uid: "100123456", region: "cn_gf01", gameBiz: "hk4e_cn" }, {
    selector: gs.showcase_server, url: gs.showcase_url!, name: gs.showcase_name! }).provider).toBe("custom");
  expect(showcaseTarget({ uid: "100123456", region: "prod_gf_cn", gameBiz: "hkrpg_cn" }, {
    selector: sr.showcase_server, url: sr.showcase_url!, name: sr.showcase_name! }).provider).toBe("custom");
  const unsafe = await projectShowcaseSettings({ genshin: { showcase_server: "552", showcase_url: "https://user:password@gs.example/", showcase_name: "Unsafe" } });
  expect(unsafe.config).toEqual({ genshin: { showcase_server: "002" } });
  expect(unsafe.deferred).toHaveLength(2);
  expect(JSON.stringify(unsafe)).not.toContain("password");
  expect(await projectShowcaseSettings({ genshin: { showcase_url: "https://prepared.example/{uid}", showcase_name: "Prepared" } })).toEqual({
    config: { genshin: { showcase_server: "0", showcase_url: "https://prepared.example/{uid}", showcase_name: "Prepared" } }, deferred: [],
  });
});

test("legacy JSON string exports are read as data and dynamic custom endpoints remain deferred", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lotus-migrate-custom-showcase-"));
  try {
    const root = join(directory, "miao-plugin/config"); await mkdir(root, { recursive: true });
    const source = ["export const profileServer = '5';", "export const srProfileServer = \"5\";",
      `export const profileServerUrl = ${JSON.stringify("https://gs.example/{uid}?label='x'")};`,
      `export const profileServerName = ${JSON.stringify('Quoted "display"')};`,
      "export const srProfileServerUrl = getEndpoint();", "throw new Error('must not execute');"].join("\n");
    await writeFile(join(root, "cfg.js"), source);
    const archive = { directory, plugins: [{ path: "plugins/miao-plugin", status: "archive", kind: "directory",
      reason: rejectionReason(["miao-plugin"], [])!, identity: "fixture" }] } as const;
    const result = await projectShowcaseSettings({}, archive);
    expect(result.config.genshin).toEqual({ showcase_server: "5", showcase_url: "https://gs.example/{uid}?label='x'", showcase_name: 'Quoted "display"' });
    expect(result.config.starrail).toBeUndefined();
    expect(result.deferred).toHaveLength(3);
    expect(result.deferred.every(row => row.game === "starrail" && row.reason === "invalid-setting")).toBe(true);
    expect(await readFile(join(root, "cfg.js"), "utf8")).toBe(source);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
