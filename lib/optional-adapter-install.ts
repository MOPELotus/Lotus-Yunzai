import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

export const optionalAdapters = ["qqbot", "icqq"] as const;
export type OptionalAdapter = typeof optionalAdapters[number];

/** Selection is opt-in; parsing alone never installs dependencies or opens a connection. */
export function optionalAdapterArguments(args: readonly string[]) {
  const selected: OptionalAdapter[] = [];
  const remaining: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith("--adapter=")) { remaining.push(arg); continue; }
    const id = arg.slice("--adapter=".length);
    if (id !== "qqbot" && id !== "icqq") throw new Error("optional-adapter-selection");
    if (!selected.includes(id)) selected.push(id);
  }
  return { selected, remaining };
}

/** Refuse redirected checkouts before running a selected adapter's package manager. */
export async function optionalAdapterInstallPlan(root: string, selected: readonly OptionalAdapter[]) {
  const canonical = await realpath(root);
  const plans: { adapter: OptionalAdapter; cwd: string; argv: string[] }[] = [];
  for (const adapter of selected) {
    if (!optionalAdapters.includes(adapter)) throw new Error("optional-adapter-selection");
    const directory = join(canonical, "adapters", adapter);
    for (const path of [join(canonical, "adapters"), directory]) {
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error("optional-adapter-path");
    }
    const file = join(directory, "package.json");
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error("optional-adapter-manifest");
    const manifest: unknown = await Bun.file(file).json();
    if (!manifest || typeof manifest !== "object" || !("name" in manifest) || manifest.name !== `@lotus-yunzai/adapter-${adapter}`) {
      throw new Error("optional-adapter-manifest");
    }
    plans.push({ adapter, cwd: directory, argv: [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"] });
  }
  return plans;
}

/** Installation output is private: registry tools can include credentials in error URLs. */
export async function installOptionalAdapterDependencies(root: string, selected: readonly OptionalAdapter[], signal?: AbortSignal,
  execute: (plan: { cwd: string; argv: string[] }, signal?: AbortSignal) => Promise<number> = async (plan, active) => {
    const process = Bun.spawn(plan.argv, { cwd: plan.cwd, stdout: "ignore", stderr: "ignore", signal: active });
    return process.exited;
  }) {
  for (const plan of await optionalAdapterInstallPlan(root, selected)) {
    signal?.throwIfAborted();
    if (await execute(plan, signal) !== 0) throw new Error(`optional-adapter-install-failed:${plan.adapter}`);
  }
}
