import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalGit, isGitCheckout, type LocalGit } from "./local-git.ts";
import { loadedPluginPath, type PluginDirectories } from "./plugins/loaded-directories.ts";
import { readPanelJson } from "./panel.ts";
import { readInstallCatalog } from "./install-catalog.ts";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const maxConfig = 512 * 1024;
const hash = (input: Uint8Array) => createHash("sha256").update(input).digest("hex");
const record = (input: unknown): input is Record<string, unknown> => typeof input === "object" && input !== null && !Array.isArray(input);

/** Remote addresses are configuration, never shell fragments or authentication material. */
export function normalizePanelGitUrl(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 2048 || input.trim() !== input || /[\\\s\u0000-\u001f\u007f%?#]/u.test(input) || /\/\.{1,2}(?:\/|$)/u.test(input)) return;
  const scp = /^git@([A-Za-z0-9][A-Za-z0-9.-]*):([A-Za-z0-9][A-Za-z0-9._/-]*)$/u.exec(input);
  if (scp && !scp[2]!.split("/").some(part => part === "." || part === ".." || !part)) return input;
  try {
    const url = new URL(input);
    if (!["https:", "ssh:"].includes(url.protocol) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/u.test(url.hostname) ||
        url.password || (url.username && (url.protocol !== "ssh:" || url.username !== "git")) || url.search || url.hash ||
        !/^\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\/?$/u.test(url.pathname) ||
        url.pathname.split("/").some(part => part === "." || part === "..")) return;
    return url.href.replace(/\/$/u, "");
  } catch { return; }
}

function visibleUrl(url: string | undefined) {
  if (!url) return { value: "", hidden: false };
  const safe = normalizePanelGitUrl(url);
  return { value: safe ?? "", hidden: safe === undefined };
}

function repositoryPath(input: string): string | undefined {
  const scp = /^(?:[^/@:]+@)?[A-Za-z0-9.-]+:([^:]+)$/u.exec(input);
  let path: string;
  try { path = input.includes("://") ? new URL(input).pathname : scp?.[1] ?? ""; } catch { return; }
  if (!/^\/?[A-Za-z0-9][A-Za-z0-9._/-]*\/?$/u.test(path) || path.split("/").some(part => part === "." || part === "..")) return;
  return path.replace(/^\//u, "").replace(/\/$/u, "").replace(/\.git$/iu, "").toLowerCase();
}

function values(output: string | undefined): string[] {
  return output === undefined || output === "" ? [] : output.split("\0").slice(0, -1);
}

async function localValues(git: LocalGit, directory: string, key: string) {
  const output = await git(directory, ["config", "--local", "--no-includes", "--null", "--get-all", key], true);
  if (output === undefined) throw new Error();
  return values(output);
}

async function snapshot(git: LocalGit, directory: string) {
  const common = (await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))?.trimEnd();
  if (!common || await realpath(common) !== common) throw new Error();
  const config = join(common, "config");
  const info = await lstat(config);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxConfig) throw new Error();
  const bytes = await readFile(config);
  if (bytes.length > maxConfig) throw new Error();
  const remoteNames = (await git(directory, ["remote"]))?.trimEnd().split("\n").filter(Boolean);
  if (!remoteNames || remoteNames.length > 128 || remoteNames.some(name => !namePattern.test(name))) throw new Error();
  const branchValues = await git(directory, ["config", "--local", "--no-includes", "--null", "--get-regexp", "^branch\\..*\\.remote$"], true);
  if (branchValues === undefined) throw new Error();
  const tracked = values(branchValues).map(value => value.slice(value.indexOf("\n") + 1));
  const repositories = new Set<string>();
  const remotes = await Promise.all(remoteNames.map(async name => {
    const [fetches, pushes] = await Promise.all([localValues(git, directory, `remote.${name}.url`), localValues(git, directory, `remote.${name}.pushurl`)]);
    for (const url of [...fetches, ...pushes]) { const path = repositoryPath(url); if (path) repositories.add(path); }
    const fetch = visibleUrl(fetches.length === 1 ? fetches[0] : undefined);
    const push = visibleUrl(pushes.length === 1 ? pushes[0] : undefined);
    return { name, fetchUrl: fetch.value, pushUrl: push.value, fetchHidden: fetch.hidden || fetches.length !== 1,
      pushHidden: push.hidden || pushes.length > 1, tracking: tracked.includes(name), editable: fetches.length === 1 && pushes.length <= 1 };
  }));
  // The revision covers the whole private config; no private config is returned to the client.
  return { config, bytes, mode: info.mode & 0o777, revision: hash(bytes), remotes, repositories, branchValues: values(branchValues) };
}

export function panelGitRoutes(root: URL, directories: PluginDirectories) {
  const host = resolve(fileURLToPath(root));
  async function registered(name: string) {
    const plugin = directories.get(name);
    if (!plugin) return;
    const directory = await loadedPluginPath(host, { name, ...plugin });
    const git = createLocalGit();
    if (!directory || !git || !await isGitCheckout(git, directory)) return;
    return { directory, git, current: () => directories.get(name) === plugin };
  }
  async function handle(request: Request, verify: () => boolean, name?: string): Promise<Response> {
    if (!verify()) return new Response(null, { status: 401 });
    if (!name) {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
      const plugins = (await Promise.all([...directories.keys()].map(async name => await registered(name) ? { name } : undefined))).filter(value => value !== undefined);
      return verify() ? Response.json({ plugins }) : new Response(null, { status: 401 });
    }
    if (!["GET", "PUT", "DELETE"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, PUT, DELETE" } });
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    let temporary: string | undefined;
    let lockPath: string | undefined;
    try {
      const target = await registered(name);
      if (!target) return new Response(null, { status: 404 });
      const { directory, git } = target;
      const current = () => verify() && target.current() && !request.signal.aborted;
      const before = await snapshot(git, directory);
      if (!current()) return new Response(null, { status: 401 });
      if (request.method === "GET") return Response.json({ revision: before.revision, remotes: before.remotes });
      let input: unknown;
      try { input = await readPanelJson(request, 8192); } catch { return new Response(null, { status: 400 }); }
      if (!record(input) || typeof input.revision !== "string" || !/^[a-f0-9]{64}$/u.test(input.revision) ||
          typeof input.name !== "string" || !namePattern.test(input.name) ||
          Object.keys(input).some(key => !["revision", "name", "originalName", "fetchUrl", "pushUrl"].includes(key))) return new Response(null, { status: 400 });
      if (input.revision !== before.revision) return new Response(null, { status: 409 });
      const original = input.originalName;
      if (original !== undefined && (typeof original !== "string" || !namePattern.test(original))) return new Response(null, { status: 400 });
      const existing = before.remotes.find(remote => remote.name === (request.method === "DELETE" ? input.name : original));
      if (request.method === "DELETE" && (!existing || existing.tracking)) return new Response(null, { status: 409 });
      if (request.method === "PUT" && ((original !== undefined && (!existing || !existing.editable)) ||
          (before.remotes.some(remote => remote.name === input.name) && input.name !== original))) return new Response(null, { status: 409 });
      const fetch = input.fetchUrl === undefined ? undefined : normalizePanelGitUrl(input.fetchUrl);
      const push = input.pushUrl === "" ? "" : input.pushUrl === undefined ? undefined : normalizePanelGitUrl(input.pushUrl);
      if (request.method === "PUT" && ((input.fetchUrl !== undefined && !fetch) || (input.pushUrl !== undefined && push === undefined) || (!existing && !fetch))) return new Response(null, { status: 400 });
      if (request.method === "PUT") {
        const catalog = await readInstallCatalog(root);
        for (const item of catalog.list) {
          const approved = item.approved ? catalog.resolve(item.name) : undefined;
          if (approved?.directory === name) { const path = repositoryPath(approved.url); if (path) before.repositories.add(path); }
        }
        if ([fetch, push].some(url => url && !before.repositories.has(repositoryPath(url) ?? ""))) return new Response(null, { status: 400 });
      }
      const requestedLock = `${before.config}.lock`;
      lock = await open(requestedLock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, before.mode);
      lockPath = requestedLock;
      temporary = join(dirname(before.config), `lotus-panel-${crypto.randomUUID()}.config`);
      await Bun.write(temporary, before.bytes, { mode: 0o600 });
      const edit = async (args: string[], allowEmpty = false) => {
        if (await git(directory, ["config", "--file", temporary!, "--no-includes", ...args], allowEmpty) === undefined) throw new Error();
      };
      if (request.method === "DELETE") await edit(["--remove-section", `remote.${input.name}`]);
      else {
        if (original !== undefined && original !== input.name) {
          await edit(["--rename-section", `remote.${original}`, `remote.${input.name}`]);
          const specs = await localValues(git, directory, `remote.${original}.fetch`);
          if (specs.length) {
            await edit(["--unset-all", `remote.${input.name}.fetch`]);
            for (const spec of specs) await edit(["--add", `remote.${input.name}.fetch`, spec.replace(`:refs/remotes/${original}/`, `:refs/remotes/${input.name}/`)]);
          }
          for (const entry of before.branchValues) {
            const newline = entry.indexOf("\n");
            if (entry.slice(newline + 1) === original) await edit(["--replace-all", entry.slice(0, newline), input.name]);
          }
        }
        if (fetch) await edit(["--replace-all", `remote.${input.name}.url`, fetch]);
        if (!existing) await edit(["--replace-all", `remote.${input.name}.fetch`, `+refs/heads/*:refs/remotes/${input.name}/*`]);
        if (push === "" && existing && (existing.pushUrl || existing.pushHidden)) await edit(["--unset-all", `remote.${input.name}.pushurl`]);
        else if (push) await edit(["--replace-all", `remote.${input.name}.pushurl`, push]);
      }
      request.signal.throwIfAborted();
      if (!current()) return new Response(null, { status: 401 });
      if (hash(await readFile(before.config)) !== before.revision || !await registered(name)) return new Response(null, { status: 409 });
      const after = await readFile(temporary);
      if (after.length > maxConfig) throw new Error();
      await lock.writeFile(after);
      await lock.sync();
      await lock.close(); lock = undefined;
      if (!current()) return new Response(null, { status: 401 });
      await rename(lockPath, before.config); lockPath = undefined;
      const saved = await snapshot(git, directory);
      return Response.json({ ok: true, revision: saved.revision, remotes: saved.remotes });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return new Response(null, { status: code === "EEXIST" ? 409 : 503 });
    } finally {
      await lock?.close().catch(() => undefined);
      if (lockPath) await rm(lockPath, { force: true }).catch(() => undefined);
      if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
  return (path: string) => {
    if (path === "/panel/api/plugin-git") return (request: Request, verify: () => boolean) => handle(request, verify);
    const match = /^\/panel\/api\/plugin-git\/([^/]+)$/u.exec(path);
    if (!match) return;
    let name: string;
    try { name = decodeURIComponent(match[1]!); } catch { return; }
    if (name.includes("/") || name.includes("\\") || /[\u0000-\u001f]/u.test(name)) return;
    return (request: Request, verify: () => boolean) => handle(request, verify, name);
  };
}
