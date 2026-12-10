import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installOptionalAdapterDependencies, optionalAdapterArguments, optionalAdapterInstallPlan } from "../lib/optional-adapter-install.ts";

test("dependency install selection is explicit and does not consume unrelated initialization options", () => {
  expect(optionalAdapterArguments(["live"])).toEqual({ selected: [], remaining: ["live"] });
  expect(optionalAdapterArguments(["--adapter=icqq", "--adapter=qqbot", "--adapter=icqq", "--build-only"]))
    .toEqual({ selected: ["icqq", "qqbot"], remaining: ["--build-only"] });
  expect(() => optionalAdapterArguments(["--adapter=other"])).toThrow();
});

test("only selected adapter manifests produce script-free install commands; redirected paths rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-adapter-install-"));
  try {
    const dir = join(root, "adapters", "qqbot");
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "package.json"), JSON.stringify({ name: "@lotus-yunzai/adapter-qqbot" }));
    expect(await optionalAdapterInstallPlan(root, [])).toEqual([]);
    const plan = await optionalAdapterInstallPlan(root, ["qqbot"]);
    expect(plan[0]?.cwd).toBe(dir);
    expect(plan[0]?.argv).toContain("--ignore-scripts");
    let calls = 0;
    await installOptionalAdapterDependencies(root, [], undefined, async () => { calls++; return 0; });
    expect(calls).toBe(0);
    await expect(installOptionalAdapterDependencies(root, ["qqbot"], undefined, async () => 1))
      .rejects.toThrow("optional-adapter-install-failed:qqbot");
    const cancelled = AbortSignal.abort();
    await expect(installOptionalAdapterDependencies(root, ["qqbot"], cancelled, async () => { calls++; return 0; }))
      .rejects.toThrow();
    expect(calls).toBe(0);
    await symlink(dir, join(root, "adapters", "icqq"));
    await expect(optionalAdapterInstallPlan(root, ["icqq"])).rejects.toThrow("optional-adapter-path");
  } finally { await rm(root, { recursive: true, force: true }); }
});
