import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeInstallCatalog } from "../lib/install-catalog.ts";
import { panelPluginDiffPath, panelPluginInstallRoutes, type PanelPluginUpdateExpectation } from "../lib/panel-plugin-install.ts";

const executable = Bun.which("git");
function git(directory: string, ...args: string[]) {
  const task = Bun.spawnSync([executable!, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=" + devNull, "-c", "core.fsmonitor=false", "-c", "protocol.file.allow=always", ...args], {
    cwd: directory, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (task.exitCode !== 0) throw new Error(task.stderr.toString());
  return task.stdout.toString().trimEnd();
}
const approved = () => Promise.resolve(normalizeInstallCatalog({ plugins: {
  ExtraA: { directory: "extra-a", url: "https://github.com/fixture/extra-a", branch: "main", revision: "a".repeat(40), aliases: ["A"] },
  ExtraB: { directory: "extra-b", url: "https://github.com/fixture/extra-b", branch: "main", revision: "b".repeat(40) },
} }));

async function fixture(run: (value: { parent: string; root: URL; bare: string; source: string; checkout: string; directories: Map<string, { path: string; packageName: string }>; first: string }) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), "lotus-panel-plugin-install-"));
  try {
    const host = join(parent, "host"), bare = join(parent, "origin.git"), source = join(parent, "source"), checkout = join(host, "plugins", "external");
    await mkdir(join(host, "plugins"), { recursive: true }); await mkdir(source);
    git(parent, "init", "--bare", "--initial-branch=main", "-q", bare);
    git(source, "init", "--initial-branch=main", "-q");
    await writeFile(join(source, "app.ts"), "export const count = 1;\n");
    git(source, "add", "."); git(source, "commit", "-qm", "Fixture initial");
    const first = git(source, "rev-parse", "HEAD");
    git(source, "remote", "add", "origin", bare); git(source, "push", "--quiet", "--set-upstream", "origin", "main");
    git(parent, "clone", "--quiet", bare, checkout);
    const directories = new Map([["external", { path: checkout, packageName: "@fixture/external" }]]);
    await run({ parent, root: pathToFileURL(host + "/"), bare, source, checkout, directories, first });
  } finally { await rm(parent, { recursive: true, force: true }); }
}

async function invoke(routes: ReturnType<typeof panelPluginInstallRoutes>, path: string, method = "GET", body?: unknown, verify = () => true) {
  const endpoint = routes(path.split("?", 1)[0]!);
  if (!endpoint) throw new Error("Missing fixture route " + path);
  return endpoint(new Request("http://127.0.0.1" + path, { method, headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), verify);
}
const checkPath = "/panel/api/plugin-update/external/check";

async function upstream(source: string, files: Record<string, string | Uint8Array>) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(source, path, ".."), { recursive: true });
    await writeFile(join(source, path), contents);
  }
  git(source, "add", "."); git(source, "commit", "-qm", "Fixture upstream"); git(source, "push", "--quiet", "origin", "main");
  return git(source, "rev-parse", "HEAD");
}

test("plugin diff accepts source files and rejects private paths and traversal", () => {
  for (const path of ["app.ts", "src/component.vue", "docs/readme.md", ".gitignore", "LICENSE", "assets/logo.png", "fonts/text.WOFF2",
    "runtime.wasm", "docs/manual.pdf", "media/song.flac", "media/movie.mp4", "archives/resources.tar.gz"]) expect(panelPluginDiffPath(path)).toBe(true);
  for (const path of ["../app.ts", "/app.ts", "a//app.ts", "a/../app.ts", "a\\app.ts", "--output=app.ts", "app.ts\n",
    ".git/config", "config/bot.yaml", "data/users.json", "src/.env.local", "src/.ENV.local.json", "src/credentials.json", "src/api-key.json", "private.pem",
    "assets/private.png", "config/logo.png", "assets/image.unsupported"]) expect(panelPluginDiffPath(path)).toBe(false);
});

test.skipIf(!executable)("catalog exposes only approved install entries and real directory occupancy", () => fixture(async ({ root, directories, parent }) => {
  await mkdir(join(parent, "host/plugins/extra-a"));
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved });
  try {
    const result = await (await invoke(routes, "/panel/api/plugin-install")).json();
    expect(result.catalog).toEqual([
      { name: "ExtraA", directory: "extra-a", revision: "a".repeat(40), installed: true },
      { name: "ExtraB", directory: "extra-b", revision: "b".repeat(40), installed: false },
    ]);
    expect(result.plugins).toEqual([{ name: "external" }]);
    expect(JSON.stringify(result)).not.toContain(parent);
    expect(result.installAvailable).toBe(false);
    expect((await invoke(routes, "/panel/api/plugin-install", "GET", undefined, () => false)).status).toBe(401);
  } finally { await routes.stop(); }
}));

test.skipIf(!executable)("batch install validates the complete approved selection before one callback", () => fixture(async ({ root, directories, parent }) => {
  const accepted: string[][] = [];
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved, install(names, verify) {
    expect(verify()).toBe(true); accepted.push([...names]); return true;
  } });
  try {
    expect((await invoke(routes, "/panel/api/plugin-install", "POST", { names: ["ExtraA", "ExtraB"] })).status).toBe(202);
    expect(accepted).toEqual([["ExtraA", "ExtraB"]]);
    for (const names of [[], ["ExtraA", "missing"], ["ExtraA", "A"], ["ExtraA", "ExtraA"], ["../ExtraA"]]) {
      expect((await invoke(routes, "/panel/api/plugin-install", "POST", { names })).status).toBe(400);
    }
    expect(accepted).toHaveLength(1);
    await mkdir(join(parent, "host/plugins/extra-a"));
    expect((await invoke(routes, "/panel/api/plugin-install", "POST", { names: ["ExtraA", "ExtraB"] })).status).toBe(409);
    expect(accepted).toHaveLength(1);
    expect((await invoke(routes, "/panel/api/plugin-install", "PUT", { names: ["ExtraB"] })).status).toBe(405);
    let attempts = 0;
    expect((await invoke(routes, "/panel/api/plugin-install", "POST", { names: ["ExtraB"] }, () => ++attempts < 2)).status).toBe(401);
    expect(accepted).toHaveLength(1);
  } finally { await routes.stop(); }
}));

test.skipIf(!executable)("update snapshots provide safe file diffs without changing checkout state", () => fixture(async ({ root, source, checkout, directories, first }) => {
  const candidate = await upstream(source, { "app.ts": 'export const count = 2;\nconst client_secret = "fixture-secret";\nconst url = "https://user:pass@example.invalid/path?token=abc";\n',
    "config/private.yaml": "password: fixture-private\n", ".env": "TOKEN=fixture-env\n", "blob.txt": new Uint8Array([0, 1, 2]),
    "security.ts": 'const pem = "-----BEGIN PRIVATE KEY-----";\n', "large.txt": "x".repeat(600_000) });
  const beforeIndex = await readFile(join(checkout, ".git/index"));
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved });
  try {
    const result = await (await invoke(routes, checkPath, "POST")).json();
    expect(result).toMatchObject({ name: "external", status: "ready", current: first, candidate, total: 4, hidden: 2 });
    expect(result.files.map((file: { path: string }) => file.path)).toEqual(["app.ts", "blob.txt", "large.txt", "security.ts"]);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(first);
    expect(await readFile(join(checkout, "app.ts"), "utf8")).toBe("export const count = 1;\n");
    expect(await readFile(join(checkout, ".git/index"))).toEqual(beforeIndex);
    const path = "/panel/api/plugin-update/external/file?id=" + result.id + "&path=";
    const diff = await (await invoke(routes, path + "app.ts")).json();
    expect(diff.patch).toContain("+export const count = 2;");
    for (const privateValue of ["fixture-secret", "user:pass", "token=abc"]) expect(diff.patch).not.toContain(privateValue);
    expect(diff.patch).toContain("[redacted]");
    expect(await (await invoke(routes, path + "blob.txt")).json()).toMatchObject({ binary: true, patch: "" });
    expect(await (await invoke(routes, path + "large.txt")).json()).toMatchObject({ truncated: true, patch: "" });
    expect(await (await invoke(routes, path + "security.ts")).json()).toMatchObject({ hidden: true, patch: "" });
    expect((await invoke(routes, path + "config%2Fprivate.yaml")).status).toBe(400);
    expect((await invoke(routes, path + "missing.ts")).status).toBe(404);
    expect((await invoke(routes, "/panel/api/plugin-update/external/files?id=" + result.id + "&offset=0")).status).toBe(200);
    expect((await invoke(routes, "/panel/api/plugin-update/external/files?id=" + result.id + "&offset=-1")).status).toBe(400);
    const renewed = await (await invoke(routes, checkPath, "POST")).json();
    expect(renewed.id).not.toBe(result.id);
    expect((await invoke(routes, path + "app.ts")).status).toBe(409);
    expect(git(checkout, "for-each-ref", "--format=%(objectname)", "refs/lotus-yunzai/update")).toBe(candidate);
  } finally { await routes.stop(); }
  expect(git(checkout, "for-each-ref", "--format=%(objectname)", "refs/lotus-yunzai/update")).toBe("");
}));

test.skipIf(!executable)("safe binary assets remain listed without reading or returning their contents", () => fixture(async ({ root, source, directories }) => {
  await upstream(source, { "assets/logo.png": "fixture-binary-content".repeat(40_000), "fonts/text.woff2": "fixture-font",
    "runtime.wasm": "fixture-runtime", "docs/manual.pdf": "fixture-document", "archives/resources.zip": "fixture-archive",
    "assets/private.png": "fixture-private-image", "assets/image.unsupported": "fixture-unsupported" });
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved });
  try {
    const result = await (await invoke(routes, checkPath, "POST")).json();
    expect(result).toMatchObject({ status: "ready", total: 5, hidden: 2 });
    expect(result.files.map((file: { path: string }) => file.path)).toEqual(["archives/resources.zip", "assets/logo.png", "docs/manual.pdf", "fonts/text.woff2", "runtime.wasm"]);
    for (const { path } of result.files) {
      const value = await (await invoke(routes, "/panel/api/plugin-update/external/file?id=" + result.id + "&path=" + encodeURIComponent(path))).json();
      expect(value).toEqual({ path, patch: "", binary: true, truncated: false });
      expect(JSON.stringify(value)).not.toContain("fixture-");
    }
    expect((await invoke(routes, "/panel/api/plugin-update/external/file?id=" + result.id + "&path=assets%2Fprivate.png")).status).toBe(400);
  } finally { await routes.stop(); }
}));

test.skipIf(!executable)("apply binds reviewed candidate and rejects dirty, moved or replaced registrations", () => fixture(async ({ root, source, checkout, directories, first }) => {
  const revision = await upstream(source, { "app.ts": "export const count = 2;\n" });
  const applied: { name: string; expected: PanelPluginUpdateExpectation }[] = [];
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved, update(name, expected, verify) {
    expect(verify()).toBe(true); applied.push({ name, expected }); return true;
  } });
  try {
    const result = await (await invoke(routes, checkPath, "POST")).json();
    const path = "/panel/api/plugin-update/external/apply";
    expect((await invoke(routes, path, "POST", { id: result.id })).status).toBe(202);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ name: "external", expected: { current: first, candidate: revision } });
    expect(applied[0]!.expected.binding).toMatch(/^[a-f0-9]{64}$/u);
    await writeFile(join(checkout, "app.ts"), "export const privateLocal = true;\n");
    expect((await invoke(routes, path, "POST", { id: result.id })).status).toBe(409);
    git(checkout, "restore", "app.ts");
    git(checkout, "config", "remote.origin.url", "https://example.invalid/new-location");
    expect((await invoke(routes, path, "POST", { id: result.id })).status).toBe(409);
    expect(applied).toHaveLength(1);
    directories.set("external", { ...directories.get("external")! });
    expect((await invoke(routes, path, "POST", { id: result.id })).status).toBe(409);
    expect(git(checkout, "for-each-ref", "--format=%(refname)", "refs/lotus-yunzai/update")).toBe("");
  } finally { await routes.stop(); }
}));

test.skipIf(!executable)("snapshot expiry and revoked authorization release temporary refs", () => fixture(async ({ root, source, checkout, directories }) => {
  await upstream(source, { "app.ts": "export const count = 2;\n" });
  let clock = 1_000;
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved, now: () => clock });
  try {
    const result = await (await invoke(routes, checkPath, "POST")).json();
    clock += 5 * 60_000;
    expect((await invoke(routes, "/panel/api/plugin-update/external/files?id=" + result.id)).status).toBe(409);
    expect(git(checkout, "for-each-ref", "--format=%(refname)", "refs/lotus-yunzai/update")).toBe("");
    let attempts = 0;
    expect((await invoke(routes, checkPath, "POST", undefined, () => ++attempts < 2)).status).toBe(401);
    expect(git(checkout, "for-each-ref", "--format=%(refname)", "refs/lotus-yunzai/update")).toBe("");
  } finally { await routes.stop(); }
}));

test.skipIf(!executable)("only registered external plugin checkouts can be inspected", () => fixture(async ({ root, source, parent, directories }) => {
  const alias = join(parent, "host/plugins/alias");
  await symlink(source, alias);
  directories.set("alias", { path: alias, packageName: "@fixture/alias" });
  directories.set("genshin", { path: source, packageName: "@lotus-yunzai/genshin" });
  const routes = panelPluginInstallRoutes(root, directories, { catalog: approved });
  try {
    expect(routes("/panel/api/plugin-update/genshin/check")).toBeUndefined();
    expect(routes("/panel/api/plugin-update/%2e%2e/check")).toBeUndefined();
    expect(routes("/panel/api/plugin-update/external%2f..%2falias/check")).toBeUndefined();
    expect((await invoke(routes, "/panel/api/plugin-update/alias/check", "POST")).status).toBe(404);
    expect((await invoke(routes, checkPath, "GET")).status).toBe(405);
  } finally { await routes.stop(); }
}));
