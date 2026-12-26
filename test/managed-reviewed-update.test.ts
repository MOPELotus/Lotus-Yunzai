import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalGit } from "../lib/local-git.ts";
import { bindManagedReviewedUpdate } from "../lib/managed-reviewed-update.ts";
import { updateBindingFingerprint } from "../lib/update-candidate-git.ts";
import { prepareUpdate, type ReadyUpdate } from "../lib/update-preflight.ts";
import { stageUpdate } from "../lib/update-staging.ts";

const binary = Bun.which("git");
function git(directory: string, ...args: string[]): string {
  const task = Bun.spawnSync([binary!, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { cwd: directory,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" } });
  if (task.exitCode !== 0) throw new Error(task.stderr.toString());
  return task.stdout.toString().trimEnd();
}

test.skipIf(!binary)("reviewed plugin updates bind candidate, checkout and upstream through staging", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-reviewed-update-"));
  const releases: (() => Promise<void>)[] = [];
  try {
    const host = join(root, "host");
    const writer = join(root, "writer");
    const staging = join(root, "staging");
    await Promise.all([host, writer, staging].map(path => mkdir(path)));
    git(host, "init", "--quiet", "--initial-branch=main");
    await writeFile(join(host, ".gitignore"), "/plugins/\n");
    git(host, "add", "--all"); git(host, "commit", "--quiet", "-m", "Host fixture");
    git(writer, "init", "--quiet", "--initial-branch=main");
    await writeFile(join(writer, "package.json"), JSON.stringify({ name: "@fixture/reviewed", type: "module",
      lotusYunzai: { entry: "index.js" } }));
    await writeFile(join(writer, "index.js"), "export default {};\n");
    git(writer, "add", "--all"); git(writer, "commit", "--quiet", "-m", "Baseline fixture");
    await mkdir(join(host, "plugins"));
    const plugin = join(host, "plugins/reviewed");
    git(host, "clone", "--quiet", writer, plugin);
    const current = git(plugin, "rev-parse", "HEAD");
    await writeFile(join(writer, "feature.js"), "export const fixture = 1;\n");
    git(writer, "add", "--all"); git(writer, "commit", "--quiet", "-m", "Reviewed fixture");
    const directories = new Map([["reviewed", { path: plugin, packageName: "@fixture/reviewed" }]]);
    const rootUrl = pathToFileURL(host + "/");
    async function prepare(): Promise<ReadyUpdate> {
      const result = await prepareUpdate(rootUrl, directories, "reviewed");
      expect(result.status).toBe("ready");
      if (result.status !== "ready") throw new Error("Fixture candidate unavailable");
      releases.push(result.release);
      return result;
    }
    const prepared = await prepare();
    const binding = await updateBindingFingerprint(createLocalGit()!, plugin);
    expect(binding).toMatch(/^[a-f0-9]{64}$/u);
    const expected = { current, candidate: prepared.candidate, binding: binding! };
    const reviewed = await bindManagedReviewedUpdate(prepared, expected);
    expect(reviewed?.binding).toBe(binding);
    expect(await bindManagedReviewedUpdate(prepared, { ...expected, candidate: "a".repeat(40) })).toBeUndefined();
    expect(await bindManagedReviewedUpdate(prepared, { ...expected, current: "b".repeat(40) })).toBeUndefined();
    await writeFile(join(plugin, "index.js"), "export default { changed: true };\n");
    expect(await bindManagedReviewedUpdate(prepared, expected)).toBeUndefined();
    git(plugin, "checkout", "--", "index.js");
    await writeFile(join(writer, "feature.js"), "export const fixture = 2;\n");
    git(writer, "add", "--all"); git(writer, "commit", "--quiet", "-m", "Later fixture");
    const later = await prepare();
    expect(later.candidate).not.toBe(expected.candidate);
    expect(await bindManagedReviewedUpdate(later, expected)).toBeUndefined();
    git(plugin, "config", "--local", "remote.origin.url", pathToFileURL(writer).href);
    expect(await bindManagedReviewedUpdate(prepared, expected)).toBeUndefined();
    await expect(stageUpdate(rootUrl, directories, reviewed!, staging)).rejects.toThrow();
    expect(await readdir(staging)).toEqual([]);
    expect(git(plugin, "rev-parse", "HEAD")).toBe(current);
    expect(git(plugin, "status", "--porcelain")).toBe("");
  } finally {
    await Promise.allSettled(releases.map(release => release()));
    await rm(root, { recursive: true, force: true });
  }
});
