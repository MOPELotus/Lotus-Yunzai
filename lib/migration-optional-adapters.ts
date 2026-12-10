import { recordOptionalAdapterSelection } from "./update-optional-adapters.ts";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { parseLegacyAccount } from "../adapters/icqq/src/config.ts";
import { decodeQqBotLegacyConfig } from "../adapters/qqbot/protocol.ts";
import { readMigrationSourceFile } from "./migration-files.ts";
import type { OptionalAdapter } from "./optional-adapter-install.ts";

/** Credentials stay inside the private overlay already published by the migration transaction. */
export async function stageLegacyOptionalAdapters(source: string, stage: string, selected: readonly OptionalAdapter[], signal?: AbortSignal) {
  const reports: { adapter: OptionalAdapter; accounts: number }[] = [];
  for (const adapter of selected) {
    signal?.throwIfAborted();
    const oldName = adapter === "icqq" ? "ICQQ" : "QQBot";
    let raw: Awaited<ReturnType<typeof readMigrationSourceFile>>;
    for (const name of [`config/${oldName}.yaml`, `config/config/${oldName}.yaml`]) {
      raw = await readMigrationSourceFile(source, join(source, name), 256 * 1024, signal);
      if (raw) break;
    }
    if (!raw) throw new Error("optional-adapter-migration-config-missing");
    let config: unknown;
    try { config = Bun.YAML.parse(raw.bytes.toString("utf8")); } catch { throw new Error("optional-adapter-migration-config-invalid"); }
    if (!config || typeof config !== "object" || !("token" in config) || !Array.isArray(config.token)) throw new Error("optional-adapter-migration-config-invalid");
    const instances: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const value of config.token) {
      const parsed = adapter === "icqq" ? parseLegacyAccount(value) : decodeQqBotLegacyConfig(value);
      if (!parsed || typeof parsed === "string") throw new Error("optional-adapter-migration-account-invalid");
      if ("account" in parsed) {
        const account = String(parsed.account);
        if (seen.has(account)) throw new Error("optional-adapter-migration-duplicate");
        seen.add(account);
        // TRSS token field four is the QQ APK version (opts.ver), independent of SDK package version.
        instances[`legacy-${seen.size}`] = { ...parsed, account };
      } else {
        if (seen.has(parsed.appId)) throw new Error("optional-adapter-migration-duplicate");
        seen.add(parsed.appId);
        const { botId: _botId, ...rest } = parsed;
        instances[`legacy-${seen.size}`] = rest;
      }
    }
    if (!seen.size) throw new Error("optional-adapter-migration-empty");
    const directory = join(stage, "config", "optional-protocols");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = await open(join(directory, `${adapter}.yaml`), "wx", 0o600);
    try { await file.writeFile(JSON.stringify({ enable: true, instances }, null, 2) + "\n"); } finally { await file.close(); }
    reports.push({ adapter, accounts: seen.size });
  }
  await recordOptionalAdapterSelection(stage, selected);
  return reports;
}
