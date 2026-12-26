import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtInDirectories } from "./builtin-modules.ts";
import { installRejection, readInstallCatalog, type InstallCatalog } from "./install-catalog.ts";
import { createLocalGit, gitHead, type LocalGit } from "./local-git.ts";
import { sanitizeNativeDiagnostic } from "./native-process.ts";
import { readPanelJson } from "./panel.ts";
import { loadedPluginPath, type PluginDirectories } from "./plugins/loaded-directories.ts";
import { sanitizeRuntimeLog } from "./runtime-logs.ts";
import { fetchUpdateCandidate, isUpdateWorktreeDirty, updateBindingFingerprint, type UpdateCandidateResult } from "./update-candidate-git.ts";

export interface PanelPluginUpdateExpectation {
  readonly current: string;
  readonly candidate: string;
  readonly binding: string;
}

export interface PanelPluginInstallOptions {
  readonly install?: (names: readonly string[], verify: () => boolean, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly update?: (name: string, expected: PanelPluginUpdateExpectation, verify: () => boolean, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly catalog?: () => Promise<InstallCatalog>;
  readonly candidate?: (directory: string, signal: AbortSignal) => Promise<UpdateCandidateResult>;
}

interface ChangedFile { readonly path: string; readonly status: string }
interface Snapshot extends PanelPluginUpdateExpectation {
  readonly id: string;
  readonly name: string;
  readonly directory: string;
  readonly registration: PluginDirectories extends ReadonlyMap<string, infer T> ? T : never;
  readonly status: "ready" | "current" | "ahead" | "diverged";
  readonly files: readonly ChangedFile[];
  readonly hidden: number;
  readonly expiresAt: number;
  readonly release: () => Promise<void>;
  readonly timer: ReturnType<typeof setTimeout>;
}

const builtin = new Set(builtInDirectories.values());
const snapshotLifetime = 5 * 60_000;
const maxFiles = 2_000;
const maxPatchBytes = 256 * 1024;
const maxBlobBytes = 512 * 1024;
const pageSize = 100;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sourceExtension = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|sass|less|html?|md|txt|json|ya?ml|toml|xml|csv|svg|gitignore)$/iu;
const binaryExtension = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|tiff?|jxl|heic|apng|woff2?|ttf|otf|eot|wasm|pdf|zip|gz|bz2|xz|zst|7z|rar|tar|tgz|tbz2|mp3|flac|ogg|opus|wav|aac|m4a|amr|silk|mp4|webm|mkv|mov|avi|mpe?g|jar|apk)$/iu;
const sensitivePart = /(?:^|[._-])(?:secrets?|credentials?|passwords?|passwd|tokens?|cookies?|sessions?|private|backups?|database|sqlite|pem|keys?|cert)(?:$|[._-])/iu;
const hiddenRoots = new Set([".git", "node_modules", "config", "data", "logs", "cache", "internal", "backups"]);

function textDiffPath(value: string) {
  return sourceExtension.test(value) || value.split("/").at(-1) === ".gitignore" || /(?:^|\/)(?:LICENSE|NOTICE)$/u.test(value);
}

export function panelPluginDiffPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 512 || value.startsWith("-") || /[\\\u0000-\u001f\u007f-\u009f]/u.test(value)) return false;
  const parts = value.split("/");
  return parts.every(part => part && part !== "." && part !== ".." && !part.toLowerCase().startsWith(".env") &&
    !hiddenRoots.has(part.toLowerCase()) && !sensitivePart.test(part)) &&
    (textDiffPath(value) || binaryExtension.test(value));
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function response(status: number, code: string) { return Response.json({ ok: false, status: code }, { status }); }
function method(request: Request, allowed: string) {
  return request.method === allowed ? undefined : new Response(null, { status: 405, headers: { Allow: allowed } });
}
function page(url: URL): number | undefined {
  const value = url.searchParams.get("offset") ?? "0";
  return /^(?:0|[1-9]\d{0,5})$/u.test(value) && Number(value) <= maxFiles ? Number(value) : undefined;
}

function publicSnapshot(snapshot: Snapshot, offset = 0) {
  return { id: snapshot.id, name: snapshot.name, status: snapshot.status, current: snapshot.current,
    candidate: snapshot.candidate, files: snapshot.files.slice(offset, offset + pageSize), total: snapshot.files.length,
    hidden: snapshot.hidden, offset, limit: pageSize, expiresAt: snapshot.expiresAt };
}

async function changedFiles(git: LocalGit, directory: string, current: string, candidate: string) {
  const output = await git(directory, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", current, candidate, "--"]);
  if (output === undefined) return;
  const pieces = output.split("\0");
  const files: ChangedFile[] = [];
  let hidden = 0;
  for (let index = 0; index + 1 < pieces.length; index += 2) {
    const status = pieces[index], path = pieces[index + 1];
    if (!status || !/^[AMDTUXB]$/u.test(status) || !path) return;
    if (!panelPluginDiffPath(path)) { hidden++; continue; }
    if (files.length >= maxFiles) return;
    files.push({ path, status });
  }
  return { files, hidden };
}

async function patch(git: LocalGit, snapshot: Snapshot, path: string) {
  if (!textDiffPath(path)) return { path, patch: "", binary: true, truncated: false };
  // Check blob sizes before invoking diff; neither attributes nor textconv are run.
  for (const revision of [snapshot.current, snapshot.candidate]) {
    const entry = await git(snapshot.directory, ["ls-tree", "-z", revision, "--", `:(literal)${path}`]);
    if (entry === undefined) return;
    if (!entry) continue;
    const match = /^(\d+) (blob|commit) ([a-f0-9]+)\t([^\0]+)\0$/u.exec(entry);
    if (!match || match[2] !== "blob" || match[4] !== path || !["100644", "100755"].includes(match[1]!)) return { path, patch: "", binary: true, truncated: false };
    const size = await git(snapshot.directory, ["cat-file", "-s", match[3]!]);
    if (!size || !/^\d+\s*$/u.test(size) || Number(size) > maxBlobBytes) return { path, patch: "", binary: false, truncated: true };
  }
  const output = await git(snapshot.directory, ["-c", "diff.external=", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--no-prefix",
    "--unified=3", snapshot.current, snapshot.candidate, "--", `:(literal)${path}`]);
  if (output === undefined) return;
  if (/^Binary files .* differ$/mu.test(output) || output.includes("\0")) return { path, patch: "", binary: true, truncated: false };
  // Key material has no safe partial representation in a browser diff.
  if (/-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/u.test(output)) return { path, patch: "", binary: false, truncated: false, hidden: true };
  const bytes = Buffer.byteLength(output);
  const limited = Buffer.from(output).subarray(0, maxPatchBytes).toString("utf8");
  const safe = limited.split("\n").map(line => {
    const clean = sanitizeNativeDiagnostic(sanitizeRuntimeLog(line, 4_000));
    // Cover application-specific secret names beyond the shared log sanitizer.
    return clean.replace(/(["']?[A-Za-z0-9_-]*(?:secret|credential|password|passwd|token|cookie|api[_-]?key|authorization)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^,;&}]+(?:$|(?=[,;&}])))/giu, "$1[redacted]");
  }).join("\n");
  return { path, patch: safe, binary: false, truncated: bytes > maxPatchBytes };
}

export function panelPluginInstallRoutes(root: URL, directories: PluginDirectories, options: PanelPluginInstallOptions = {}) {
  const snapshots = new Map<string, Snapshot>();
  const fetching = new Set<string>();
  const now = options.now ?? Date.now;
  const readCatalog = options.catalog ?? (() => readInstallCatalog(root));
  const candidate = options.candidate ?? fetchUpdateCandidate;
  const host = realpath(fileURLToPath(root));
  const lifecycle = new AbortController();
  let stopped = options.signal?.aborted === true;
  if (stopped) lifecycle.abort();
  const accepting = (request: Request, verify: () => boolean) => !stopped && !request.signal.aborted && verify();
  const signal = (request: Request) => options.signal
    ? AbortSignal.any([request.signal, lifecycle.signal, options.signal]) : AbortSignal.any([request.signal, lifecycle.signal]);

  async function release(name: string) {
    const previous = snapshots.get(name);
    if (!previous) return;
    clearTimeout(previous.timer);
    await previous.release();
    if (snapshots.get(name) === previous) snapshots.delete(name);
  }
  async function stop() {
    stopped = true;
    lifecycle.abort();
    await Promise.allSettled([...snapshots.keys()].map(release));
  }
  options.signal?.addEventListener("abort", () => { void stop(); }, { once: true });

  async function plugin(name: string) {
    if (builtin.has(name)) return;
    const registration = directories.get(name);
    if (!registration) return;
    const directory = await loadedPluginPath(await host, { name, ...registration });
    return directory && directories.get(name) === registration ? { registration, directory } : undefined;
  }

  async function catalog(request: Request, verify: () => boolean) {
    const invalidMethod = method(request, "GET"); if (invalidMethod) return invalidMethod;
    const [approved, parent] = await Promise.all([readCatalog(), host]);
    if (!accepting(request, verify)) return response(401, "unauthorized");
    const seen = new Set<string>();
    const catalog = await Promise.all(approved.list.flatMap(item => {
      const entry = item.approved ? approved.resolve(item.name) : undefined;
      if (!entry || seen.has(entry.directory) || installRejection(entry.url, entry.name, entry.directory)) return [];
      seen.add(entry.directory);
      return [(async () => ({ name: entry.name, directory: entry.directory, revision: entry.revision,
        installed: !!await lstat(join(parent, "plugins", entry.directory)).catch(() => undefined) }))()];
    }));
    const plugins = (await Promise.all([...directories.keys()].map(async name => await plugin(name) ? { name } : undefined))).filter(item => item !== undefined);
    if (!accepting(request, verify)) return response(401, "unauthorized");
    return Response.json({ catalog, plugins, installAvailable: options.install !== undefined, updateAvailable: options.update !== undefined });
  }

  async function install(request: Request, verify: () => boolean) {
    const invalidMethod = method(request, "POST"); if (invalidMethod) return invalidMethod;
    let body: unknown; try { body = await readPanelJson(request, 8_192); } catch { return response(400, "invalid"); }
    if (!object(body) || Object.keys(body).some(key => key !== "names") || !Array.isArray(body.names) || body.names.length < 1 || body.names.length > 16 ||
      !body.names.every(name => typeof name === "string") || new Set(body.names).size !== body.names.length) return response(400, "invalid");
    if (!accepting(request, verify)) return response(401, "unauthorized");
    const [approved, parent] = await Promise.all([readCatalog(), host]);
    const names: string[] = [], destinations = new Set<string>();
    for (const name of body.names) {
      const entry = approved.resolve(name);
      if (!entry || installRejection(entry.url, entry.name, entry.directory) || destinations.has(entry.directory)) return response(400, "unapproved");
      if (directories.has(entry.directory) || await lstat(join(parent, "plugins", entry.directory)).catch(() => undefined)) return response(409, "exists");
      names.push(entry.name); destinations.add(entry.directory);
    }
    if (!accepting(request, verify)) return response(401, "unauthorized");
    if (!options.install) return response(503, "unavailable");
    const accepted = await options.install(names, () => accepting(request, verify), signal(request));
    return accepted ? Response.json({ ok: true, status: "queued" }, { status: 202 }) : response(409, "busy");
  }

  async function check(request: Request, name: string, verify: () => boolean) {
    const invalidMethod = method(request, "POST"); if (invalidMethod) return invalidMethod;
    if (!accepting(request, verify)) return response(401, "unauthorized");
    const selected = await plugin(name);
    if (!selected) return response(404, "unavailable");
    if (fetching.has(name)) return response(409, "busy");
    fetching.add(name);
    let result: UpdateCandidateResult | undefined;
    let retained = false;
    try {
      await release(name);
      result = await candidate(selected.directory, signal(request));
      if (!accepting(request, verify)) return response(401, "unauthorized");
      if (directories.get(name) !== selected.registration || !await plugin(name)) return response(409, "changed");
      if (!("release" in result)) return Response.json({ status: result.status, files: [], total: 0, hidden: 0 });
      const git = createLocalGit();
      if (!git) return response(503, "unavailable");
      const changes = await changedFiles(git, selected.directory, result.current, result.candidate);
      if (!changes) return response(413, "too-large");
      if (!accepting(request, verify)) return response(401, "unauthorized");
      if (directories.get(name) !== selected.registration) return response(409, "changed");
      const id = crypto.randomUUID();
      const expiresAt = now() + snapshotLifetime;
      const timer = setTimeout(() => { void release(name).catch(() => undefined); }, snapshotLifetime);
      timer.unref?.();
      const snapshot: Snapshot = { ...result, binding: result.binding ?? "", ...selected, ...changes, id, name, expiresAt, timer };
      snapshots.set(name, snapshot);
      retained = true;
      return Response.json(publicSnapshot(snapshot));
    } finally {
      fetching.delete(name);
      if (!retained && result && "release" in result) await result.release();
    }
  }

  async function snapshot(name: string, id: string | null) {
    const found = snapshots.get(name);
    if (!id || !uuid.test(id) || !found || found.id !== id) return;
    if (found.expiresAt <= now()) { await release(name); return; }
    const selected = await plugin(name);
    if (!selected || selected.registration !== found.registration || selected.directory !== found.directory) { await release(name); return; }
    return found;
  }

  async function files(request: Request, name: string, verify: () => boolean) {
    const invalidMethod = method(request, "GET"); if (invalidMethod) return invalidMethod;
    const url = new URL(request.url), offset = page(url);
    if (offset === undefined) return response(400, "invalid");
    const found = await snapshot(name, url.searchParams.get("id"));
    if (!accepting(request, verify)) return response(401, "unauthorized");
    return found ? Response.json(publicSnapshot(found, offset)) : response(409, "expired");
  }

  async function file(request: Request, name: string, verify: () => boolean) {
    const invalidMethod = method(request, "GET"); if (invalidMethod) return invalidMethod;
    const url = new URL(request.url), path = url.searchParams.get("path");
    if (!panelPluginDiffPath(path)) return response(400, "invalid");
    const found = await snapshot(name, url.searchParams.get("id"));
    if (!accepting(request, verify)) return response(401, "unauthorized");
    if (!found) return response(409, "expired");
    if (!found.files.some(file => file.path === path)) return response(404, "unavailable");
    const git = createLocalGit(), output = git && await patch(git, found, path);
    if (!accepting(request, verify)) return response(401, "unauthorized");
    return output ? Response.json(output) : response(503, "unavailable");
  }

  async function apply(request: Request, name: string, verify: () => boolean) {
    const invalidMethod = method(request, "POST"); if (invalidMethod) return invalidMethod;
    let body: unknown; try { body = await readPanelJson(request, 1_024); } catch { return response(400, "invalid"); }
    if (!object(body) || Object.keys(body).some(key => key !== "id") || typeof body.id !== "string") return response(400, "invalid");
    if (!accepting(request, verify)) return response(401, "unauthorized");
    const found = await snapshot(name, body.id);
    if (!found) return response(409, "expired");
    if (found.status !== "ready" || !found.binding) return response(409, found.status);
    const git = createLocalGit();
    if (!git) return response(503, "unavailable");
    const [current, binding, dirty] = await Promise.all([gitHead(git, found.directory), updateBindingFingerprint(git, found.directory), isUpdateWorktreeDirty(git, found.directory)]);
    if (current !== found.current || binding !== found.binding || dirty !== false || directories.get(name) !== found.registration) return response(409, "changed");
    if (!accepting(request, verify)) return response(401, "unauthorized");
    if (!options.update) return response(503, "unavailable");
    const expected = { current: found.current, candidate: found.candidate, binding: found.binding };
    const accepted = await options.update(name, expected, () => accepting(request, verify) && directories.get(name) === found.registration, signal(request));
    return accepted ? Response.json({ ok: true, status: "queued" }, { status: 202 }) : response(409, "busy");
  }

  const route = (path: string) => {
    if (path === "/panel/api/plugin-install") return (request: Request, verify: () => boolean) => (request.method === "GET" ? catalog(request, verify) : install(request, verify)).catch(() => response(503, "unavailable"));
    const match = /^\/panel\/api\/plugin-update\/([^/]+)\/(check|files|file|apply)$/u.exec(path);
    if (!match) return;
    let name: string; try { name = decodeURIComponent(match[1]!); } catch { return; }
    if (!name || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f]/u.test(name) || !directories.has(name) || builtin.has(name)) return;
    const action = match[2] === "check" ? check : match[2] === "files" ? files : match[2] === "file" ? file : apply;
    return (request: Request, verify: () => boolean) => action(request, name, verify).catch(() => response(503, "unavailable"));
  };
  return Object.assign(route, { stop });
}
