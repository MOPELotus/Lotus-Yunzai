import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApprovedInstall } from "../lib/install-catalog.ts";
import { encodeManagedUpdateRequest, parseManagedUpdateRequest } from "../lib/managed-update-protocol.ts";

const gitBinary = Bun.which("git");
const unsupported = !gitBinary || process.platform === "win32";
const preflightModule = new URL("../lib/install-preflight.ts", import.meta.url).href;
const stagingModule = new URL("../lib/update-staging.ts", import.meta.url).href;
const escaped = JSON.stringify;

function git(directory: string, ...args: string[]): string {
  const result = Bun.spawnSync([gitBinary!, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", ...args], {
    cwd: directory, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trimEnd();
}

async function fixture(run: (created: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), "lotus-install-batch-"));
  try { await run(await createFixture(temporary)); }
  finally { await rm(temporary, { recursive: true, force: true }); }
}

async function createFixture(temporary: string) {
  const host = join(temporary, "host");
  const staging = join(temporary, "staging");
  const tools = join(temporary, "bin");
  const trace = join(temporary, "fetch.log");
  await Promise.all([host, staging, tools].map(path => mkdir(path)));
  await mkdir(join(host, "scripts"));
  await writeFile(join(host, ".gitignore"), "/config/\n/data/\n/logs/\n/plugins/\n/node_modules/\n/panel/dist/\n");
  await writeFile(join(host, "package.json"), JSON.stringify({ name: "lotus-yunzai", private: true,
    type: "module", scripts: { typecheck: "bun scripts/check.ts" } }));
  await writeFile(join(host, "scripts/bootstrap.ts"), `
    import { mkdir } from "node:fs/promises";
    if (await Bun.file("data/private.txt").exists()) throw new Error("active state copied into build");
    await mkdir("panel/dist", { recursive: true });
    await Bun.write("panel/dist/fixture.txt", "candidate build");
  `);
  await writeFile(join(host, "scripts/check.ts"), `
    import { strictEqual } from "node:assert";
    for (const name of ["first-plugin", "second-plugin"]) {
      strictEqual(await Bun.file("plugins/" + name + "/revision.txt").text(), name);
    }
  `);
  await writeFile(join(host, "app.ts"), `
    const task = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
    if (task.exitCode !== 0) throw new Error("fixture revision unavailable");
    const revision = task.stdout.toString().trim();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(request) {
        if (request.headers.get("Authorization") !== "Bearer " + Bun.env.LOTUS_HTTP_TOKEN) {
          return new Response(null, { status: 401 });
        }
        return Response.json({ status: "ok", revision });
      },
    });
    console.log("HTTP 正在监听 " + server.url.origin + "/status");
    process.once("SIGTERM", () => { void server.stop(true); });
  `);
  git(host, "init", "--quiet", "--initial-branch=main");
  git(host, "add", "--all");
  git(host, "commit", "--quiet", "-m", "Host fixture");
  await mkdir(join(host, "data"));
  await writeFile(join(host, "data/private.txt"), "live private state");

  const approved: ApprovedInstall[] = [];
  const remotes: string[] = [];
  const writers: string[] = [];
  for (const [index, name] of ["first-plugin", "second-plugin"].entries()) {
    const remote = join(temporary, `remote-${index}.git`);
    const writer = join(temporary, `writer-${index}`);
    await mkdir(writer);
    git(temporary, "init", "--bare", "--quiet", "--initial-branch=main", remote);
    git(writer, "init", "--quiet", "--initial-branch=main");
    await writeFile(join(writer, "package.json"), JSON.stringify({ name: `@fixture/${name}`,
      type: "module", lotusYunzai: { entry: "index.js" } }));
    await writeFile(join(writer, "index.js"), "export default {};\n");
    await writeFile(join(writer, "revision.txt"), name);
    git(writer, "add", "--all");
    git(writer, "commit", "--quiet", "-m", "Plugin fixture");
    git(writer, "push", "--quiet", remote, "main");
    approved.push({ name: name.replace(/-plugin$/u, ""), directory: name, url: `https://example.invalid/fixture/${name}.git`, branch: "main",
      revision: git(writer, "rev-parse", "HEAD") });
    remotes.push(remote); writers.push(writer);
  }

  await writeFile(join(tools, "git"), `#!${process.execPath}
    import { appendFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const env = { ...process.env };
    if (args.includes("fetch") && args.at(-2) === "origin") {
      const found = Bun.spawnSync([${escaped(gitBinary)}, "config", "--get", "remote.origin.url"], { env });
      const url = found.stdout.toString().trim();
      const approved = ${escaped(approved.map(item => item.url))};
      const index = approved.indexOf(url);
      if (index < 0 || env.GIT_ALLOW_PROTOCOL !== "https" || env.GIT_CONFIG_GLOBAL !== ${escaped(devNull)} ||
          env.GIT_CONFIG_NOSYSTEM !== "1" || env.GIT_TERMINAL_PROMPT !== "0" || env.HOME !== process.cwd() ||
          !args.includes("--no-recurse-submodules") || !args.includes("http.followRedirects=false")) process.exit(99);
      appendFileSync(${escaped(trace)}, index + "\\n");
      args[args.length - 2] = ${escaped(remotes.map(path => pathToFileURL(path).href))}[index];
      env.GIT_ALLOW_PROTOCOL = "file";
    }
    const task = Bun.spawnSync([${escaped(gitBinary)}, ...args], { env, stdout: "inherit", stderr: "inherit" });
    process.exit(task.exitCode);
  `, { mode: 0o700 });

  async function prepare(items: readonly ApprovedInstall[] = approved,
    mode: "prepare" | "stage" | "activate" | "approval-change" = "prepare") {
    await writeFile(trace, "");
    const catalog = { plugins: Object.fromEntries(items.map(({ name, ...item }) => [name, item])) };
    await mkdir(join(host, "config"), { recursive: true });
    await writeFile(join(host, "config/install.yaml"), JSON.stringify(catalog));
    const program = `
      import { preparePluginInstalls } from ${escaped(preflightModule)};
      import { stageUpdate } from ${escaped(stagingModule)};
      import { readdir, readFile, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { fileURLToPath } from "node:url";
      const input = JSON.parse(process.env.LOTUS_BATCH_INSTALL_TEST_INPUT);
      const result = await preparePluginInstalls(new URL(input.root), new Map(), input.approved, input.staging);
      let stage;
      try {
        if (result.status !== "ready") console.log(JSON.stringify(result));
        else {
          if (input.mode !== "prepare") stage = await stageUpdate(new URL(input.root), new Map(), result, input.staging);
          const installations = result.installations.map(item => ({ name: item.plugin.name,
            source: item.plugin.source, revision: item.plugin.revision, host: item.host }));
          const candidateFiles = stage ? await Promise.all(installations.map(async item => ({ name: item.name,
            revision: await readFile(join(stage.directory, "plugins", item.name, "revision.txt"), "utf8") }))) : [];
          const candidateBuilt = stage ? await readFile(join(stage.directory, "panel/dist/fixture.txt"), "utf8") : undefined;
          let activation;
          if (input.mode === "activate" || input.mode === "approval-change") {
            if (input.mode === "approval-change") {
              const changed = structuredClone(input.catalog);
              changed.plugins[input.approved[1].name].revision = "a".repeat(40);
              await writeFile(join(fileURLToPath(input.root), "config/install.yaml"), JSON.stringify(changed));
            }
            try {
              let verified = false;
              const switched = await stage.activate(async active => {
                for (const item of installations) {
                  if (await readFile(join(active, "plugins", item.name, "revision.txt"), "utf8") !== item.name) {
                    throw new Error("partial fixture activation");
                  }
                }
                if (await readFile(join(active, "data/private.txt"), "utf8") !== "live private state") {
                  throw new Error("fixture state missing after activation");
                }
                verified = true;
              });
              activation = { status: "activated", verified, previous: switched.previous };
            } catch (error) {
              if (input.mode !== "approval-change") throw error;
              activation = { status: "rejected", message: error.message };
            }
          }
          console.log(JSON.stringify({ status: result.status, scope: result.scope, host: result.host,
            installations, candidateFiles, candidateRoot: stage?.directory,
            candidateBuilt, activation }));
        }
      } finally {
        await stage?.release();
        if (result.status === "ready") { await result.release(); await result.release(); }
      }
    `;
    const child = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe", stderr: "pipe",
      env: { PATH: [tools, process.env.PATH].join(delimiter),
        LOTUS_BATCH_INSTALL_TEST_INPUT: JSON.stringify({ root: pathToFileURL(host + "/").href,
          approved: items, staging, mode, catalog }) } });
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(await readdir(staging)).toEqual([]);
    expect(await readFile(join(host, "data/private.txt"), "utf8")).toBe("live private state");
    expect(git(host, "status", "--porcelain")).toBe("");
    expect(await Bun.file(join(host, "plugins/first-plugin/index.js")).exists()).toBe(mode === "activate" && code === 0);
    expect(await Bun.file(join(host, "plugins/second-plugin/index.js")).exists()).toBe(mode === "activate" && code === 0);
    if (code !== 0) throw new Error(errors);
    return { result: JSON.parse(output), fetched: (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean) };
  }
  function change(index: number, metadata: unknown) {
    const writer = writers[index]!;
    return writeFile(join(writer, "package.json"), JSON.stringify(metadata)).then(() => {
      git(writer, "add", "--all"); git(writer, "commit", "--quiet", "-m", "Changed plugin fixture");
      git(writer, "push", "--quiet", remotes[index]!, "main");
      return { ...approved[index]!, revision: git(writer, "rev-parse", "HEAD") };
    });
  }
  return { host, approved, prepare, change };
}

test("batch installation protocol round-trips bounded distinct names and rejects mixed operations", () => {
  const request = { installs: ["first-plugin", "second-plugin"], quiet: false,
    target: { type: "terminal" as const }, directories: [] };
  expect(encodeManagedUpdateRequest(request).install).toBe("");
  expect(parseManagedUpdateRequest(encodeManagedUpdateRequest(request))).toEqual(request);
  const milky = { ...request, target: { type: "private" as const, botId: 1, id: 2, adapter: "milky" as const } };
  expect(encodeManagedUpdateRequest(milky)).toMatchObject({ install: "", target: { type: "milky-private", botId: 1, id: 2 } });
  expect(parseManagedUpdateRequest(encodeManagedUpdateRequest(milky))).toEqual(milky);
  expect(parseManagedUpdateRequest({ ...request, installs: undefined, install: "" })).toBeUndefined();
  for (const installs of [[], ["one", "ONE"], ["../outside"], ["插件"], Array.from({ length: 17 }, (_, i) => `plugin-${i}`)]) {
    expect(parseManagedUpdateRequest({ ...request, installs })).toBeUndefined();
  }
  for (const extra of [{ install: "single" }, { requested: "system" }, { all: true }, { all: false },
    { force: true }, { force: false }, { quiet: true },
    { target: { type: "scheduled", botIds: [], terminal: true } }]) {
    expect(parseManagedUpdateRequest({ ...request, ...extra })).toBeUndefined();
  }
  expect(parseManagedUpdateRequest({ ...request, installs: Array.from({ length: 16 }, (_, i) => `plugin-${i}`) })?.installs)
    .toHaveLength(16);
});

test("reviewed update protocol pins the preview and forces old supervisors to reject its wire request", () => {
  const expectedUpdate = { current: "a".repeat(40), candidate: "b".repeat(40), binding: "c".repeat(64) };
  const request = { requested: "first-plugin", expectedUpdate, quiet: false,
    target: { type: "terminal" as const }, directories: [] };
  const wire = encodeManagedUpdateRequest(request);
  expect(wire.install).toBe("");
  expect(parseManagedUpdateRequest(wire)).toEqual(request);
  const milky = { ...request, target: { type: "private" as const, botId: 1, id: 2, adapter: "milky" as const } };
  expect(encodeManagedUpdateRequest(milky)).toMatchObject({ install: "", target: { type: "milky-private", botId: 1, id: 2 } });
  expect(parseManagedUpdateRequest(encodeManagedUpdateRequest(milky))).toEqual(milky);
  expect(parseManagedUpdateRequest({ ...wire, expectedUpdate: undefined })).toBeUndefined();
  expect(parseManagedUpdateRequest({ ...request, expectedUpdate: {
    ...expectedUpdate, current: "a".repeat(64), candidate: "b".repeat(64), unknown: "discarded",
  } })?.expectedUpdate).toEqual({ ...expectedUpdate, current: "a".repeat(64), candidate: "b".repeat(64) });
  for (const invalid of [null, {}, { ...expectedUpdate, current: "x".repeat(40) },
    { ...expectedUpdate, candidate: "b".repeat(39) }, { ...expectedUpdate, current: "a".repeat(40) + "\n" },
    { ...expectedUpdate, binding: "c".repeat(63) }, { ...expectedUpdate, binding: "C".repeat(64) }]) {
    expect(parseManagedUpdateRequest({ ...request, expectedUpdate: invalid })).toBeUndefined();
  }
  for (const extra of [{ requested: undefined }, { install: "single" }, { installs: ["single"] },
    { all: true }, { all: false }, { force: true }, { force: false }]) {
    expect(parseManagedUpdateRequest({ ...request, ...extra })).toBeUndefined();
  }
});

test.skipIf(unsupported)("batch preflight stages two pinned plugins together without touching active state", () => fixture(async ({ host, approved, prepare }) => {
  const { result, fetched } = await prepare(approved, "stage");
  expect(fetched).toEqual(["0", "1"]);
  expect(result).toMatchObject({ status: "ready", scope: "installs", host: { directory: host,
    current: git(host, "rev-parse", "HEAD") }, candidateBuilt: "candidate build",
    candidateFiles: [{ name: "first-plugin", revision: "first-plugin" }, { name: "second-plugin", revision: "second-plugin" }] });
  expect(result.installations.map((entry: { revision: string }) => entry.revision)).toEqual(approved.map(item => item.revision));
  expect(new Set(result.installations.map((entry: { source: string }) => entry.source)).size).toBe(2);
}));

test.skipIf(unsupported)("batch preflight releases earlier candidates when the later pin is rejected", () => fixture(async ({ approved, prepare }) => {
  const { result, fetched } = await prepare([approved[0]!, { ...approved[1]!, revision: "a".repeat(40) }]);
  expect(result).toEqual({ status: "rejected" });
  expect(fetched).toEqual(["0", "1"]);
}));

test.skipIf(unsupported)("batch preflight rejects alias directories and duplicate package identity", () => fixture(async ({ approved, prepare, change }) => {
  const duplicateDirectory = { ...approved[1]!, directory: approved[0]!.directory };
  expect((await prepare([approved[0]!, duplicateDirectory])).result.status).toBe("rejected");
  const duplicateRepository = { ...approved[1]!, url: approved[0]!.url };
  expect((await prepare([approved[0]!, duplicateRepository])).result.status).toBe("rejected");
  const peer = await change(1, { name: "@fixture/first-plugin", type: "module", lotusYunzai: { entry: "index.js" } });
  const { result, fetched } = await prepare([approved[0]!, peer]);
  expect(result.status).toBe("rejected");
  expect(fetched).toEqual(["0", "1"]);
}));

test.skipIf(unsupported)("a later plugin build rejection releases the whole candidate without partial installation", () => fixture(async ({ approved, prepare, change }) => {
  const second = await change(1, { name: "@fixture/second-plugin", type: "module",
    lotusYunzai: { entry: "index.js" }, dependencies: { "never-requested-fixture": "1.0.0" } });
  await expect(prepare([approved[0]!, second], "stage")).rejects.toThrow();
}));

test.skipIf(unsupported)("batch activation publishes both plugins together and retains private state", () => fixture(async ({ host, approved, prepare }) => {
  const { result } = await prepare(approved, "activate");
  expect(result.activation).toMatchObject({ status: "activated", verified: true });
  expect(await readFile(join(host, "plugins/first-plugin/revision.txt"), "utf8")).toBe("first-plugin");
  expect(await readFile(join(host, "plugins/second-plugin/revision.txt"), "utf8")).toBe("second-plugin");
  expect(await readFile(join(host, "data/private.txt"), "utf8")).toBe("live private state");
}));

test.skipIf(unsupported)("a changed approval for the second plugin prevents the whole batch activation", () => fixture(async ({ host, approved, prepare }) => {
  const { result } = await prepare(approved, "approval-change");
  expect(result.activation.status).toBe("rejected");
  expect(result.activation.message).toContain("安装配置在检查期间已变更");
  expect(await Bun.file(join(host, "plugins/first-plugin/index.js")).exists()).toBe(false);
  expect(await Bun.file(join(host, "plugins/second-plugin/index.js")).exists()).toBe(false);
}));
