import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizePanelGitUrl, panelGitRoutes } from "../lib/panel-git.ts";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lotus-panel-git-")); roots.push(root);
  const directory = join(root, "plugins", "fixture"); await mkdir(directory, { recursive: true });
  async function git(...args: string[]) {
    const task = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    const output = await new Response(task.stdout).text();
    if (await task.exited !== 0) throw new Error(await new Response(task.stderr).text());
    return output.trimEnd();
  }
  // Configuration edits never contact this fixture address; all state is inside the temporary checkout.
  await git("init", "--quiet", "--template="); await git("remote", "add", "origin", "https://fixture.invalid/approved/plugin.git");
  await git("config", "branch.main.remote", "origin"); await git("config", "branch.main.merge", "refs/heads/main");
  const directories = new Map([["fixture", { path: directory, packageName: "fixture" }]]);
  const routes = panelGitRoutes(pathToFileURL(root + sep), directories);
  async function request(method = "GET", body?: unknown, authorized = () => true, name = "fixture") {
    const handler = routes(`/panel/api/plugin-git/${name}`)!;
    return handler(new Request(`http://localhost/panel/api/plugin-git/${name}`, { method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), authorized);
  }
  return { root, directory, git, request, routes, directories };
}
describe("panel plugin Git private configuration", () => {
  test("accepts conventional credential-free transports and rejects helpers, credentials and traversal", () => {
    for (const url of ["https://github.com/owner/repo.git", "ssh://git@example.invalid:2222/owner/repo.git", "git@example.invalid:owner/repo.git"]) expect(normalizePanelGitUrl(url)).toBe(url);
    for (const url of ["file:///tmp/repo", "ext::sh -c command", "https://name:password@example.invalid/repo", "https://token@example.invalid/repo", "https://example.invalid/repo?token=secret", "ssh://user@example.invalid/repo", "https://example.invalid/a/../repo", "https://example.invalid/%2e%2e/repo", "--upload-pack=bad", "https://example.invalid/repo\n"]) expect(normalizePanelGitUrl(url)).toBeUndefined();
  });
  test("updates a mirror fetch and separate push address with revision concurrency checks", async () => {
    const f = await fixture(); const before = await (await f.request()).json();
    const response = await f.request("PUT", { revision: before.revision, originalName: "origin", name: "origin", fetchUrl: "https://mirror.invalid/approved/plugin.git", pushUrl: "ssh://git@push.invalid/approved/plugin.git" });
    expect(response.status).toBe(200); const saved = await response.json(); expect(saved.revision).not.toBe(before.revision);
    expect(await f.git("remote", "get-url", "origin")).toBe("https://mirror.invalid/approved/plugin.git");
    expect(await f.git("remote", "get-url", "--push", "origin")).toBe("ssh://git@push.invalid/approved/plugin.git");
    expect((await f.request("PUT", { revision: before.revision, originalName: "origin", name: "origin", fetchUrl: "https://mirror.invalid/approved/plugin.git" })).status).toBe(409);
    expect((await f.request("PUT", { revision: saved.revision, originalName: "origin", name: "origin", fetchUrl: "https://mirror.invalid/unapproved/other.git" })).status).toBe(400);
    expect((await f.request("PUT", { revision: saved.revision, originalName: "origin", name: "origin", pushUrl: "" })).status).toBe(200);
    expect(await f.git("remote", "get-url", "--push", "origin")).toBe("https://mirror.invalid/approved/plugin.git");
    expect(await f.git("status", "--porcelain")).toBe("");
  });
  test("never returns credentials and preserves hidden addresses unless replaced", async () => {
    const f = await fixture(); await f.git("config", "remote.origin.url", "https://private-user:private-password@fixture.invalid/approved/plugin.git");
    const response = await f.request(); const serialized = await response.text(); expect(serialized).not.toContain("private-user"); expect(serialized).not.toContain("private-password");
    const before = JSON.parse(serialized); expect(before.remotes[0].fetchHidden).toBe(true);
    expect((await f.request("PUT", { revision: before.revision, originalName: "origin", name: "origin", pushUrl: "https://mirror.invalid/approved/plugin.git" })).status).toBe(200);
    expect(await f.git("config", "remote.origin.url")).toContain("private-password");
  });
  test("creates, renames with tracking/refspec and removes only untracked remotes", async () => {
    const f = await fixture(); let before = await (await f.request()).json();
    expect((await f.request("DELETE", { revision: before.revision, name: "origin" })).status).toBe(409);
    let result = await f.request("PUT", { revision: before.revision, originalName: "origin", name: "mirror" });
    expect(result.status).toBe(200); before = await result.json(); expect(await f.git("config", "branch.main.remote")).toBe("mirror");
    expect(await f.git("config", "remote.mirror.fetch")).toBe("+refs/heads/*:refs/remotes/mirror/*");
    result = await f.request("PUT", { revision: before.revision, name: "backup", fetchUrl: "https://backup.invalid/approved/plugin.git", pushUrl: "" });
    expect(result.status).toBe(200); before = await result.json();
    expect((await f.request("DELETE", { revision: before.revision, name: "backup" })).status).toBe(200);
    expect(await f.git("remote")).toBe("mirror");
  });
  test("honors another Git process lock and rechecks authorization before writing", async () => {
    const f = await fixture(); const before = await (await f.request()).json();
    const lock = join(f.directory, ".git", "config.lock"); await writeFile(lock, "other-process");
    expect((await f.request("PUT", { revision: before.revision, originalName: "origin", name: "origin", fetchUrl: "https://mirror.invalid/approved/plugin.git" })).status).toBe(409);
    expect(await readFile(lock, "utf8")).toBe("other-process"); await rm(lock);
    let calls = 0;
    expect((await f.request("PUT", { revision: before.revision, originalName: "origin", name: "origin", fetchUrl: "https://mirror.invalid/approved/plugin.git" }, () => ++calls < 4)).status).toBe(401);
    expect(await f.git("remote", "get-url", "origin")).toBe("https://fixture.invalid/approved/plugin.git");
  });
  test("rejects unregistered/symlinked paths and malformed input", async () => {
    const f = await fixture(); expect((await f.request("GET", undefined, () => false)).status).toBe(401);
    expect((await f.request("GET", undefined, () => true, "unknown")).status).toBe(404);
    expect(f.routes("/panel/api/plugin-git/%2e%2e%2foutside")).toBeUndefined();
    const before = await (await f.request()).json();
    expect((await f.request("PUT", { revision: before.revision, name: "-bad", fetchUrl: "https://mirror.invalid/approved/plugin.git" })).status).toBe(400);
    expect((await f.request("PUT", { revision: before.revision, name: "backup", fetchUrl: "https://mirror.invalid/approved/plugin.git", token: "secret" })).status).toBe(400);
    expect((await f.request("POST")).status).toBe(405);
    f.directories.set("fixture", { path: f.root, packageName: "fixture" }); expect((await f.request()).status).toBe(404);
  });
});
