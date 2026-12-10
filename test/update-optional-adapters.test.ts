import { test, expect } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareUpdateOptionalAdapters, recordOptionalAdapterSelection, selectedOptionalAdapters } from "../lib/update-optional-adapters.ts";

test("selected adapter dependencies survive staging without auth; changed lock fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-update-adapter-"));
  try {
    const source = join(root, "active"), candidate = join(root, "candidate");
    for (const r of [source, candidate]) {
      await mkdir(join(r, "adapters/icqq"), { recursive: true });
      await Bun.write(join(r, "adapters/icqq/package.json"), '{"name":"test"}');
      await Bun.write(join(r, "adapters/icqq/bun.lock"), "locked");
    }
    await mkdir(join(source, "adapters/icqq/node_modules/sdk"), { recursive: true });
    await Bun.write(join(source, "adapters/icqq/node_modules/sdk/index.js"), "module.exports={}");
    await symlink("sdk", join(source, "adapters/icqq/node_modules/alias"));
    expect(await prepareUpdateOptionalAdapters(source, candidate)).toEqual([]);
    await recordOptionalAdapterSelection(source, ["icqq"]);
    expect(await selectedOptionalAdapters(source)).toEqual(["icqq"]);
    await Bun.write(join(candidate, "adapters/icqq/package.json"), '{"name":"test","description":"New documentation","homepage":"https://example.test/"}');
    expect(await prepareUpdateOptionalAdapters(source, candidate)).toEqual(["icqq"]);
    expect(await readFile(join(candidate, "adapters/icqq/node_modules/alias/index.js"), "utf8")).toBe("module.exports={}");
    await rm(join(candidate, "adapters/icqq/node_modules"), { recursive: true });
    await Bun.write(join(candidate, "adapters/icqq/package.json"), '{"name":"test","dependencies":{"some-sdk":"2.0.0"}}');
    await expect(prepareUpdateOptionalAdapters(source, candidate)).rejects.toThrow("optional-adapter-update-dependencies");
    await Bun.write(join(candidate, "adapters/icqq/package.json"), '{"name":"test"}');
    await Bun.write(join(candidate, "adapters/icqq/bun.lock"), "changed");
    await expect(prepareUpdateOptionalAdapters(source, candidate)).rejects.toThrow("optional-adapter-update-dependencies");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("enabled legacy config derives selection; outside symlink dependency is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-update-adapter-"));
  try {
    const source = join(root, "active"), candidate = join(root, "candidate");
    for (const r of [source, candidate]) {
      await mkdir(join(r, "adapters/qqbot/node_modules"), { recursive: true });
      await Bun.write(join(r, "adapters/qqbot/package.json"), "{}");
      await Bun.write(join(r, "adapters/qqbot/bun.lock"), "lock");
    }
    await mkdir(join(source, "config/optional-protocols"), { recursive: true });
    await Bun.write(join(source, "config/optional-protocols/qqbot.yaml"), "enable: true\n");
    await symlink("../../../config", join(source, "adapters/qqbot/node_modules/outside"));
    expect(await selectedOptionalAdapters(source)).toEqual(["qqbot"]);
    await expect(prepareUpdateOptionalAdapters(source, candidate)).rejects.toThrow("optional-adapter-update-dependencies");
  } finally { await rm(root, { recursive: true, force: true }); }
});
