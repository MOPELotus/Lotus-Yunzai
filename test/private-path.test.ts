import { expect, test } from "bun:test";
import { hasPublicMode, samePath } from "../lib/private-path.ts";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("private mode checks follow native permission semantics", () => {
  for (const platform of ["linux", "darwin"] as const) {
    expect(hasPublicMode({ mode: 0o100600 }, platform)).toBe(false);
    expect(hasPublicMode({ mode: 0o40700 }, platform)).toBe(false);
    expect(hasPublicMode({ mode: 0o100644 }, platform)).toBe(true);
    expect(hasPublicMode({ mode: 0o40755 }, platform)).toBe(true);
  }
  expect(hasPublicMode({ mode: 0o100666 }, "win32")).toBe(false);
  expect(hasPublicMode({ mode: 0o40777 }, "win32")).toBe(false);
});

test("Windows path identity tolerates native casing and separators without accepting a different target", () => {
  expect(samePath("D:\\Lotus-Yunzai-Test\\data\\icqq", "d:/lotus-yunzai-test/data/icqq", "win32")).toBe(true);
  expect(samePath("\\\\Server\\Share\\Data", "\\\\server\\share\\data", "win32")).toBe(true);
  expect(samePath("D:\\app\\target", "D:\\app\\link", "win32")).toBe(false);
  expect(samePath("D:\\app\\data-extra", "D:\\app\\data", "win32")).toBe(false);
  expect(samePath("E:\\app\\data", "D:\\app\\data", "win32")).toBe(false);
  expect(samePath(undefined, "D:\\app\\data", "win32")).toBe(false);
  expect(samePath("/app/Data", "/app/data", "linux")).toBe(false);
  expect(samePath("/app/data/../target", "/app/target", "linux")).toBe(false);
  expect(samePath("/app/data", "/app/data", "linux")).toBe(true);
});

test.skipIf(process.platform === "win32")("private mode checks still reject real POSIX group or other access", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-private-mode-"));
  const path = join(root, "fixture");
  try {
    await writeFile(path, "fixture", { mode: 0o600 });
    expect(hasPublicMode(await stat(path))).toBe(false);
    await chmod(path, 0o644);
    expect(hasPublicMode(await stat(path))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
