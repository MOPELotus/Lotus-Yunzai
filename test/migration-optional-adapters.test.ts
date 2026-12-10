import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stageLegacyOptionalAdapters } from "../lib/migration-optional-adapters.ts";
import { migrationArguments } from "../lib/migration-trss-wish.ts";

test("migration selection preserves explicit adapters and authorization options", () => {
  expect(migrationArguments(["/source", "--adapter=icqq"])).toEqual({ source: "/source", inputs: { adapters: ["icqq"] } });
});
test("legacy ICQQ credentials stage privately with native account identity and no public report secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lotus-protocol-stage-"));
  try {
    const source = join(dir, "source"), stage = join(dir, "stage");
    await mkdir(join(source, "config"), { recursive: true });
    await mkdir(stage);
    await Bun.write(join(source, "config", "ICQQ.yaml"), 'token:\n - "123456:private-test-password:1:9.1.75:https://sign.example.test"\n');
    await Bun.write(join(source, "config", "QQBot.yaml"), 'token:\n - "123456:654321:old-token:test-secret:2"\n');
    const report = await stageLegacyOptionalAdapters(source, stage, ["icqq", "qqbot"]);
    expect(report).toEqual([{ adapter: "icqq", accounts: 1 }, { adapter: "qqbot", accounts: 1 }]);
    const qqbot = JSON.parse(await readFile(join(stage, "config/optional-protocols/qqbot.yaml"), "utf8"));
    expect(qqbot.instances["legacy-1"].transport).toBe("webhook");
    expect(qqbot.instances["legacy-1"].appSecret).toBe("test-secret");
    expect(JSON.stringify(qqbot)).not.toContain("old-token");
    const path = join(stage, "config/optional-protocols/icqq.yaml");
    const parsed = JSON.parse(await readFile(path, "utf8"));
    expect(parsed.instances["legacy-1"].account).toBe("123456");
    expect(parsed.instances["legacy-1"].version).toBe("9.1.75");
    expect(parsed.instances["legacy-1"].password).toBe("private-test-password");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("explicit legacy protocol selection archives old plugin without activating it or modifying source", async () => {
  const { planMigration } = await import("../lib/plugins/migration-plan.ts");
  const { stageLegacyPluginBackup } = await import("../lib/plugins/legacy-backup-stage.ts");
  const dir = await mkdtemp(join(tmpdir(), "lotus-protocol-backup-"));
  try {
    const source = join(dir, "source"), target = join(dir, "target"), stage = join(dir, "stage");
    await mkdir(join(source, "plugins", "ICQQ-Plugin"), { recursive: true });
    await mkdir(join(target, "plugins"), { recursive: true }); await mkdir(stage, { mode: 0o700 });
    await Bun.write(join(target, "plugins/.keep"), "");
    for (const args of [["init", "-q"], ["add", "plugins/.keep"], ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "fixture"]]) {
      expect(await Bun.spawn(["git", ...args], { cwd: target, stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
    }
    const original = join(source, "plugins/ICQQ-Plugin/index.js");
    await Bun.write(original, 'export const legacy = true;\n');
    const plan = await planMigration(source, target);
    expect(plan.plugins.some(p => p.status === "protocol-candidate" && p.protocol === "icqq")).toBe(true);
    const backup = await stageLegacyPluginBackup(plan, stage, undefined, ["icqq"]);
    expect(backup.archived).toBe(1);
    expect(await readFile(join(stage, "backup/plugins/ICQQ-Plugin/index.js"), "utf8")).toBe(await readFile(original, "utf8"));
    expect(await Bun.file(join(target, "plugins/ICQQ-Plugin/index.js")).exists()).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
