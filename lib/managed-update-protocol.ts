import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { isInstallName } from "./install-command.ts";
import { isGitRevision } from "./local-git.ts";

export interface ManagedUpdateRequest {
  readonly requested?: string;
  readonly install?: string;
  readonly installs?: readonly string[];
  readonly expectedUpdate?: { readonly current: string; readonly candidate: string; readonly binding: string };
  readonly all?: boolean;
  readonly force?: boolean;
  readonly quiet: boolean;
  readonly target: { readonly type: "terminal" } |
    { readonly type: "group" | "private"; readonly botId: number; readonly id: number; readonly adapter?: "milky" } |
    { readonly type: "scheduled"; readonly botIds: readonly number[]; readonly terminal: boolean; readonly milkyBotIds?: readonly number[] };
  readonly directories: readonly { readonly name: string; readonly path: string; readonly packageName: string }[];
  readonly scripts?: readonly string[];
  readonly watchedScriptHashes?: readonly (readonly [script: string, hash: string])[];
}

export type ManagedUpdateWireRequest = Omit<ManagedUpdateRequest, "target"> & {
  readonly target: { readonly type: "terminal" } |
    { readonly type: "group" | "private" | "milky-group" | "milky-private"; readonly botId: number; readonly id: number } |
    { readonly type: "scheduled"; readonly botIds: readonly number[]; readonly terminal: boolean } |
    { readonly type: "scheduled-adapters"; readonly botIds: readonly number[]; readonly terminal: boolean; readonly milkyBotIds: readonly number[] };
};

export function encodeManagedUpdateRequest(request: ManagedUpdateRequest, scheduledAdapterReceipts = true): ManagedUpdateWireRequest {
  // Older supervisors reject the empty install name instead of ignoring the new policy fields.
  if (request.installs !== undefined || request.expectedUpdate !== undefined) {
    request = { ...request, install: "" };
  }
  const { target } = request;
  if ((target.type === "group" || target.type === "private") && target.adapter === "milky") {
    // Older supervisors must reject an adapter-qualified target rather than treat it as OneBot.
    const { botId, id } = target;
    return { ...request, target: { type: target.type === "group" ? "milky-group" : "milky-private", botId, id } };
  }
  if (target.type === "scheduled") {
    const { botIds, terminal, milkyBotIds } = target;
    if (scheduledAdapterReceipts && milkyBotIds?.length) {
      return { ...request, target: { type: "scheduled-adapters", botIds, terminal, milkyBotIds } };
    }
    // Older supervisors can still run the update and acknowledge it through existing OneBot/terminal targets.
    return { ...request, target: { type: "scheduled", botIds, terminal } };
  }
  return request;
}

const progress = ["checking", "building", "switching", "busy", "current", "dirty", "ahead", "diverged",
  "rejected", "unavailable", "storage-changed", "failed"] as const;
export type ManagedUpdateStatus = typeof progress[number];
export type ManagedUpdateProgress = ManagedUpdateStatus | `detail:${string}:${ManagedUpdateStatus | "updating"}` | `waiting:${number}` | `dated:${string}:${string}` | `phase:${"checkout" | "submodules" | "build" | "verify"}`;

const knownProgress: ReadonlySet<string> = new Set(progress);
const directoryName = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;
const scopedName = /^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
export const managedUpdateDirectoryLimit = 128;
export const managedUpdateScheduledBotLimit = 128;
export const managedInstallBatchLimit = 16;
const managedLegacyScriptLimit = 512;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isManagedUpdateName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 214 && value.trim() === value &&
    (directoryName.test(value) || scopedName.test(value));
}

export function isManagedPluginDirectory(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && value !== "." && value !== ".." &&
    !/[/\\]/u.test(value) && !controls.test(value);
}

export function isManagedLegacyScript(value: unknown): value is string {
  if (typeof value !== "string" || !value.endsWith(".js")) return false;
  const parts = value.split("/");
  return parts.length <= 3 && (parts.length !== 3 || parts[1] === "apps") &&
    parts.every(part => isManagedPluginDirectory(part) && !part.startsWith(".") && part !== "node_modules");
}

export function parseManagedLegacyScripts(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > managedLegacyScriptLimit) return;
  const scripts = new Set<string>();
  for (const script of value) {
    if (!isManagedLegacyScript(script) || scripts.has(script)) return;
    scripts.add(script);
  }
  return [...scripts];
}

function parseWatchedScriptHashes(value: unknown, scripts: readonly string[] = []) {
  if (!Array.isArray(value) || value.length > scripts.length) return;
  const loaded = new Set(scripts);
  const hashes = new Map<string, string>();
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 2) return;
    const [script, hash] = item;
    if (typeof script !== "string" || !loaded.has(script) || script.split("/").length !== 2 ||
        typeof hash !== "string" || hash.length !== 64 || !/^[a-f0-9]+$/u.test(hash) || hashes.has(script)) return;
    hashes.set(script, hash);
  }
  return [...hashes];
}

function parseTarget(value: unknown): ManagedUpdateRequest["target"] | undefined {
  if (!record(value)) return;
  const { type, botId, id, adapter } = value;
  if (type === "group" || type === "private") {
    if (!positiveId(botId) || !positiveId(id) || (adapter !== undefined && adapter !== "milky")) return;
    return adapter === "milky" ? { type, botId, id, adapter } : { type, botId, id };
  }
  if ("adapter" in value) return;
  if (type === "milky-group" || type === "milky-private") {
    if (!positiveId(botId) || !positiveId(id)) return;
    return { type: type === "milky-group" ? "group" : "private", botId, id, adapter: "milky" };
  }
  if (type === "terminal") return { type };
  if (type === "scheduled" || type === "scheduled-adapters") {
    const { botIds, terminal, milkyBotIds } = value;
    if (!Array.isArray(botIds) || typeof terminal !== "boolean" ||
        (milkyBotIds !== undefined && !Array.isArray(milkyBotIds))) return;
    const milkyIds = milkyBotIds ?? [];
    if ((type === "scheduled-adapters" && !milkyIds.length) || botIds.length + milkyIds.length > managedUpdateScheduledBotLimit) return;
    const unique = new Set<number>();
    for (const id of [...botIds, ...milkyIds]) {
      if (!positiveId(id) || unique.has(id)) return;
      unique.add(id);
    }
    return { type: "scheduled", botIds: [...botIds], terminal, ...(milkyIds.length ? { milkyBotIds: [...milkyIds] } : {}) };
  }
}

export function parseManagedUpdateRequest(value: unknown): ManagedUpdateRequest | undefined {
  if (!record(value)) return;
  const { requested, all, force, quiet, target, directories } = value;
  const install = value.install === "" && (value.installs !== undefined || value.expectedUpdate !== undefined)
    ? undefined : value.install;
  let installs: string[] | undefined;
  if (value.installs !== undefined) {
    if (!Array.isArray(value.installs) || value.installs.length < 1 || value.installs.length > managedInstallBatchLimit) return;
    installs = [];
    const names = new Set<string>();
    for (const name of value.installs) {
      if (!isInstallName(name) || name === "插件" || names.has(name.toLowerCase())) return;
      names.add(name.toLowerCase());
      installs.push(name);
    }
  }
  let expectedUpdate: ManagedUpdateRequest["expectedUpdate"];
  if (value.expectedUpdate !== undefined) {
    const expected = value.expectedUpdate;
    if (!record(expected) || typeof expected.current !== "string" || !isGitRevision(expected.current) ||
        typeof expected.candidate !== "string" || !isGitRevision(expected.candidate) ||
        typeof expected.binding !== "string" || !/^[a-f0-9]{64}$/u.test(expected.binding) ||
        requested === undefined || install !== undefined || installs !== undefined || all !== undefined || force !== undefined) return;
    expectedUpdate = { current: expected.current, candidate: expected.candidate, binding: expected.binding };
  }
  const scripts = value.scripts === undefined ? undefined : parseManagedLegacyScripts(value.scripts);
  const watchedScriptHashes = value.watchedScriptHashes === undefined
    ? undefined : parseWatchedScriptHashes(value.watchedScriptHashes, scripts);
  if ((all !== undefined && typeof all !== "boolean") || (force !== undefined && typeof force !== "boolean") ||
      (requested !== undefined && (all === true || !isManagedUpdateName(requested))) || typeof quiet !== "boolean" ||
      !Array.isArray(directories) || directories.length > managedUpdateDirectoryLimit ||
      (value.scripts !== undefined && scripts === undefined) ||
      (value.watchedScriptHashes !== undefined && watchedScriptHashes === undefined)) return;
  const recipient = parseTarget(target);
  if (!recipient) return;
  if (recipient.type === "scheduled" && (all !== true || quiet !== true || force === true)) return;
  if (install !== undefined && (!isInstallName(install) || install === "插件" || requested !== undefined ||
      installs !== undefined || all !== undefined || force !== undefined || quiet || recipient.type === "scheduled")) return;
  if (installs !== undefined && (requested !== undefined || all !== undefined || force !== undefined || quiet ||
      recipient.type === "scheduled")) return;

  const plugins: ManagedUpdateRequest["directories"][number][] = [];
  const names = new Set<string>();
  for (const plugin of directories) {
    if (!record(plugin)) return;
    const { name, path, packageName } = plugin;
    if (!isManagedPluginDirectory(name) || names.has(name) ||
        typeof packageName !== "string" || packageName.length === 0 || packageName.length > 512 || controls.test(packageName) ||
        typeof path !== "string" || path.length > 4_096 || controls.test(path) || !isAbsolute(path) ||
        normalize(path) !== path || basename(dirname(path)) !== "plugins" || join(dirname(path), name) !== path) return;
    names.add(name);
    plugins.push({ name, path, packageName });
  }

  return {
    ...(requested === undefined ? {} : { requested }), ...(install === undefined ? {} : { install }),
    ...(installs === undefined ? {} : { installs }), ...(expectedUpdate === undefined ? {} : { expectedUpdate }),
    ...(all === undefined ? {} : { all }),
    ...(force === undefined ? {} : { force }),
    quiet, target: recipient, directories: plugins, ...(scripts === undefined ? {} : { scripts }),
    ...(watchedScriptHashes === undefined ? {} : { watchedScriptHashes }),
  };
}

export function isManagedUpdateRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && requestId.test(value);
}

export function isManagedUpdateProgress(value: unknown): value is ManagedUpdateProgress {
  if (typeof value !== "string") return false;
  if (knownProgress.has(value)) return true;
  if (/^phase:(?:checkout|submodules|build|verify)$/u.test(value)) return true;
  if (/^dated:[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(value)) return true;
  if (/^waiting:[1-9]\d{0,4}$/u.test(value)) return true;
  const match = /^detail:([\p{L}\p{N}][\p{L}\p{N}._-]{0,127}):([a-z-]+)$/u.exec(value);
  return !!match && (match[2] === "updating" || knownProgress.has(match[2]!));
}

export function isTerminalManagedUpdateProgress(value: ManagedUpdateProgress): boolean {
  return knownProgress.has(value) && value !== "checking" && value !== "building";
}
