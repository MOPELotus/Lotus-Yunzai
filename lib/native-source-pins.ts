import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nativeHostFingerprint, type NativeCpu } from "./native-cpu.ts";
import { nativeSourceSupported } from "./native-policy.ts";

export interface NativeSourcePin {
  readonly repository: string;
  readonly revision: string;
  readonly sourceSha256: string;
  readonly paths: readonly string[];
}

const tuneweave = Object.freeze({
  repository: "https://github.com/MOPELotus/TuneWeave.git",
  revision: "6d7df9da27fff91de9cff4d7b460237afe5db07f",
  sourceSha256: "db26a4c9b72bc5aedfb48f4a0bfed3c4695b0e9456e03c722f718bd0502b2e16",
  paths: Object.freeze(["/Cargo.toml", "/Cargo.lock", "/rust-toolchain.toml", "/README.md", "/LICENSE*",
    "/THIRD_PARTY_NOTICES.md", "/licenses/*.txt", "/docs/recent-history.md",
    ...["rs", "toml", "lock", "json", "proto", "md", "txt", "cjs"].map(extension => `/crates/**/*.${extension}`)]),
});
const tuneweave120 = Object.freeze({
  ...tuneweave,
  revision: "7468942bd394638382e6f551be5b0b495dbe4e70",
  sourceSha256: "20e6122fbe364d56c613c35e1a5cc6f9410a550989c513ae454cff04b89cac95",
});

export function nativeSourcePin(component: string, version: string, cpu: NativeCpu): NativeSourcePin | undefined {
  if (component !== "tuneweave" || !nativeSourceSupported(cpu)) return;
  const release = version.replace(/^v/u, "");
  if (release === "1.1.0") return tuneweave;
  if (release === "1.2.0") return tuneweave120;
}

export function validNativeSourcePin(pin: NativeSourcePin): boolean {
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/u.test(pin.repository) &&
    /^[a-f0-9]{40}$/u.test(pin.revision) && /^[a-f0-9]{64}$/u.test(pin.sourceSha256) &&
    Array.isArray(pin.paths) && pin.paths.length > 0 && pin.paths.length <= 128 &&
    pin.paths.every(path => typeof path === "string" && path.startsWith("/") && !/[\r\n\0]/u.test(path) && !path.split("/").includes(".."));
}

export async function nativePinnedSourceDigest(source: string): Promise<string> {
  const files: [string, string][] = [];
  const visit = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!prefix && [".git", ".lotus-source.json"].includes(entry.name)) continue;
      const file = join(directory, entry.name), path = prefix + entry.name;
      if (entry.isDirectory()) await visit(file, path + "/");
      else if (entry.isFile()) files.push([path, createHash("sha256").update(await readFile(file)).digest("hex")]);
      else throw new TypeError("native source file");
    }
  };
  await visit(source, "");
  files.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

export interface NativeSourceReceipt {
  readonly format: 2;
  readonly component: string;
  readonly version: string;
  readonly repository: string;
  readonly revision: string;
  readonly sourceSha256: string;
  readonly host: string;
  readonly sha256: string;
}

export interface NativeSourceReceiptOptions {
  readonly component: string;
  readonly version: string;
  readonly cpu: NativeCpu;
  readonly sourcePin: NativeSourcePin;
}

export function nativeSourceReceiptMatches(value: unknown, options: NativeSourceReceiptOptions): value is NativeSourceReceipt {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<NativeSourceReceipt>, pin = options.sourcePin;
  return state.format === 2 && state.component === options.component && state.version === options.version.replace(/^v/u, "") &&
    state.repository === pin.repository && state.revision === pin.revision && state.sourceSha256 === pin.sourceSha256 &&
    state.host === nativeHostFingerprint(options.cpu) && typeof state.sha256 === "string" && /^[a-f0-9]{64}$/u.test(state.sha256);
}

export async function readNativeBuildReceipt(file: string, options: NativeSourceReceiptOptions): Promise<NativeSourceReceipt | undefined> {
  try {
    const state: unknown = JSON.parse(await readFile(join(dirname(file), "build.json"), "utf8"));
    if (!nativeSourceReceiptMatches(state, options) || state.sha256 !== createHash("sha256").update(await readFile(file)).digest("hex")) return;
    return state;
  } catch { return; }
}
