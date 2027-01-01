import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNativeArtifact } from "../lib/native-build.ts";
import { nativeHostFingerprint, type NativeCpu } from "../lib/native-cpu.ts";
import { nativePinnedSourceDigest, nativeSourcePin, nativeSourceReceiptMatches, readNativeBuildReceipt, type NativeSourcePin } from "../lib/native-source-pins.ts";
import type { NativeTools } from "../lib/native-toolchain.ts";

const cpu: NativeCpu = { platform: "linux", arch: "x64", known: true, system: "glibc:2.39", features: ["sse2", "avx2"] };
const repository = "https://github.com/MOPELotus/TuneWeave.git";

test("reviewed source pins apply only to the selected component, release and supported hosts", () => {
  const pin = nativeSourcePin("tuneweave", "v1.1.0", cpu)!;
  expect(pin.revision).toBe("6d7df9da27fff91de9cff4d7b460237afe5db07f");
  expect(pin.sourceSha256).toBe("db26a4c9b72bc5aedfb48f4a0bfed3c4695b0e9456e03c722f718bd0502b2e16");
  const next = nativeSourcePin("tuneweave", "v1.2.0", cpu)!;
  expect(next.revision).not.toBe(pin.revision);
  expect(next.sourceSha256).not.toBe(pin.sourceSha256);
  expect(next.paths).toEqual(pin.paths);
  expect(nativeSourcePin("tuneweave", "1.1.1", cpu)).toBeUndefined();
  expect(nativeSourcePin("valkey", "1.1.0", cpu)).toBeUndefined();
  const unsupportedHosts: NativeCpu[] = [{ ...cpu, platform: "win32" }, { ...cpu, arch: "arm64" }, { ...cpu, system: "non-glibc" }];
  for (const host of unsupportedHosts) {
    expect(nativeSourcePin("tuneweave", "1.1.0", host)).toBeUndefined();
    expect(nativeSourcePin("tuneweave", "1.2.0", host)).toBeUndefined();
  }
});

test("source receipt binds exact revision, source checksum, release, host and binary checksum", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-pin-receipt-"));
  try {
    const file = join(root, "binary"), sourcePin = nativeSourcePin("tuneweave", "1.1.0", cpu)!;
    const options = { component: "tuneweave", version: "1.1.0", cpu, sourcePin };
    const receipt = { format: 2 as const, component: "tuneweave", version: "1.1.0", repository, revision: sourcePin.revision,
      sourceSha256: sourcePin.sourceSha256, host: nativeHostFingerprint(cpu), sha256: createHash("sha256").update("fixture").digest("hex") };
    await writeFile(file, "fixture");
    await writeFile(join(root, "build.json"), JSON.stringify(receipt));
    expect(await readNativeBuildReceipt(file, options)).toEqual(receipt);
    for (const altered of [{ format: 1 }, { revision: "a".repeat(40) }, { sourceSha256: "b".repeat(64) },
      { repository: "https://github.com/other/TuneWeave.git" }, { version: "1.1.1" }, { host: "other" }, { sha256: "invalid" }]) {
      expect(nativeSourceReceiptMatches({ ...receipt, ...altered }, options)).toBe(false);
    }
    expect(nativeSourceReceiptMatches(receipt, { ...options, cpu: { ...cpu, runtime: "updated" } })).toBe(true);
    await writeFile(file, "tampered");
    expect(await readNativeBuildReceipt(file, options)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("pinned build caches remain reusable offline and reject stale or damaged receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-pin-cache-"));
  const revision = "c".repeat(40), version = "9.9.9";
  const source = join(root, "sources/tuneweave", `${version}-${revision}`);
  await mkdir(join(source, "crates/tuneweave-provider-bilibili/tests"), { recursive: true });
  await writeFile(join(source, "Cargo.toml"), '[workspace]\nrust-version = "1.95"\n');
  await writeFile(join(source, "Cargo.lock"), "fixture lock");
  const sourcePin: NativeSourcePin = { repository, revision, paths: ["/Cargo.*", "/crates/**/*.rs"], sourceSha256: await nativePinnedSourceDigest(source) };
  await writeFile(join(source, ".lotus-source.json"), JSON.stringify({ repo: repository, version, revision, sourceSha256: sourcePin.sourceSha256 }));
  let builds = 0, probes = 0, failProbe = false;
  const tools: NativeTools = { prefix: join(root, "fixture-tools"), manager: "fixture", run: async (argv, options) => {
    if (argv[1] === "build") {
      builds++;
      const output = join(options.env!.CARGO_TARGET_DIR!, "release/tuneweave");
      await mkdir(dirname(output), { recursive: true }); await writeFile(output, "synthetic-built-binary-" + builds);
    } else if (argv[1] === "test") probes++;
    return { code: failProbe && argv[1] === "test" ? 1 : 0, timedOut: false, stdout: "", diagnostic: "fixture probe", failure: undefined };
  } };
  const options = { component: "tuneweave" as const, version, cpu, cacheRoot: root, tools, sourcePin };
  try {
    const built = await buildNativeArtifact(options);
    expect((await readNativeBuildReceipt(built, { component: "tuneweave", version, cpu, sourcePin }))?.revision).toBe(revision);
    expect(await nativePinnedSourceDigest(source)).toBe(sourcePin.sourceSha256);
    expect(await buildNativeArtifact(options)).toBe(built);
    expect(builds).toBe(1); expect(probes).toBe(1);
    const receipt = JSON.parse(await readFile(join(dirname(built), "build.json"), "utf8"));
    await writeFile(join(dirname(built), "build.json"), JSON.stringify({ ...receipt, revision: "d".repeat(40) }));
    await buildNativeArtifact(options);
    expect(builds).toBe(2);
    await writeFile(built, "corrupted");
    failProbe = true;
    await expect(buildNativeArtifact(options)).rejects.toThrow("fixture probe");
    expect(await readNativeBuildReceipt(built, { component: "tuneweave", version, cpu, sourcePin })).toBeUndefined();
    expect(await nativePinnedSourceDigest(source)).toBe(sourcePin.sourceSha256);
    expect(await readdir(join(source, "crates/tuneweave-provider-bilibili/tests"))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("invalid source pins fail before creating source directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-pin-invalid-"));
  try {
    const pin = nativeSourcePin("tuneweave", "1.1.0", cpu)!;
    await expect(buildNativeArtifact({ component: "tuneweave", version: "1.1.0", cpu, cacheRoot: root,
      sourcePin: { ...pin, revision: "main" } })).rejects.toThrow("sourcePin");
    await expect(buildNativeArtifact({ component: "tuneweave", version: "1.1.0", cpu, cacheRoot: root,
      sourcePin: { ...pin, repository: "https://github.com/other/TuneWeave.git" } })).rejects.toThrow("sourcePin");
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
