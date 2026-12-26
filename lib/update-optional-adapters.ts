import { samePath } from "./private-path.ts";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { optionalAdapters, type OptionalAdapter } from "./optional-adapter-install.ts";

const selectionPath = "data/optional-adapters.json";
const failure = () => new Error("optional-adapter-update-dependencies");
const within = (root: string, path: string) => { const sub = relative(root, path); return sub !== ".." && !sub.startsWith(".." + sep) && !isAbsolute(sub); };
async function physicalFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024 || !samePath(await realpath(path), path)) throw failure();
  return readFile(path);
}
export async function recordOptionalAdapterSelection(root: string, selected: readonly OptionalAdapter[]) {
  if (!selected.length) return;
  const previous = await selectedOptionalAdapters(root);
  const directory = join(root, "data");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!samePath(await realpath(directory), directory)) throw failure();
  const file = join(root, selectionPath);
  const { open } = await import("node:fs/promises");
  let existing: unknown;
  try { existing = await physicalFile(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (existing ? constants.O_TRUNC : constants.O_EXCL), 0o600);
  try { await handle.chmod(0o600); await handle.writeFile(JSON.stringify({ version: 1, adapters: [...new Set([...previous, ...selected])].sort() }) + "\n"); } finally { await handle.close(); }
}
export async function selectedOptionalAdapters(root: string): Promise<OptionalAdapter[]> {
  const selected = new Set<OptionalAdapter>();
  try {
    const state = JSON.parse((await physicalFile(join(root, selectionPath))).toString());
    if (state.version !== 1 || !Array.isArray(state.adapters) || state.adapters.some((id: unknown) => !optionalAdapters.includes(id as OptionalAdapter))) throw failure();
    for (const id of state.adapters) selected.add(id);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw failure(); }
  for (const id of optionalAdapters) {
    try {
      const config = Bun.YAML.parse((await physicalFile(join(root, `config/optional-protocols/${id}.yaml`))).toString());
      if (config && typeof config === "object" && "enable" in config && config.enable === true) selected.add(id);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw failure(); }
  }
  return [...selected].sort();
}

/** Hash files and relative internal links; absolute/cache/workspace links are never carried into a candidate. */
async function inventory(root: string, signal?: AbortSignal) {
  if (!(await lstat(root)).isDirectory() || !samePath(await realpath(root), root)) throw failure();
  const hash = createHash("sha256");
  let count = 0, bytes = 0;
  async function walk(directory: string) {
    for (const name of (await readdir(directory)).sort()) {
      signal?.throwIfAborted();
      if (++count > 50_000) throw failure();
      const path = join(directory, name), info = await lstat(path), local = relative(root, path);
      if (info.mode & 0o6000) throw failure();
      hash.update(JSON.stringify([local, info.mode & 0o777]));
      if (info.isSymbolicLink()) {
        const link = await readlink(path);
        if (isAbsolute(link) || !within(root, await realpath(path))) throw failure();
        hash.update("link:" + link);
      } else if (info.isDirectory()) { hash.update("dir"); await walk(path); }
      else if (info.isFile()) {
        bytes += info.size;
        if (bytes > 512 * 1024 * 1024 || info.nlink < 1) throw failure();
        hash.update("file:"); hash.update(await readFile(path));
      } else throw failure();
    }
  }
  await walk(root);
  return hash.digest("hex");
}

const dependencyFields = ["name", "version", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
  "peerDependenciesMeta", "overrides", "resolutions", "packageManager", "workspaces", "trustedDependencies", "engines", "os", "cpu"] as const;
function resolutionManifest(bytes: Uint8Array): string {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw failure(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure();
  const manifest = value as Record<string, unknown>;
  const stable = (item: unknown): unknown => Array.isArray(item) ? item.map(stable)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => [key, stable(val)])) : item;
  return JSON.stringify(stable(Object.fromEntries(dependencyFields.filter(key => Object.hasOwn(manifest, key)).map(key => [key, manifest[key]]))));
}

/** Runs in the active trusted host; no registry credentials or installer scripts reach candidate code. */
export async function prepareUpdateOptionalAdapters(source: string, candidate: string, signal?: AbortSignal) {
  const selected = await selectedOptionalAdapters(source);
  for (const id of selected) {
    signal?.throwIfAborted();
    const from = join(source, "adapters", id), to = join(candidate, "adapters", id);
    if (resolutionManifest(await physicalFile(join(from, "package.json"))) !== resolutionManifest(await physicalFile(join(to, "package.json")))) throw failure();
    if (!(await physicalFile(join(from, "bun.lock"))).equals(await physicalFile(join(to, "bun.lock")))) throw failure();
    const modules = join(from, "node_modules"), target = join(to, "node_modules");
    const before = await inventory(modules, signal);
    try { await lstat(target); throw failure(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try {
      await cp(modules, target, { recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true });
      if (await inventory(modules, signal) !== before || await inventory(target, signal) !== before) throw failure();
    } catch (error) { await rm(target, { recursive: true, force: true }); throw error; }
  }
  return selected;
}
