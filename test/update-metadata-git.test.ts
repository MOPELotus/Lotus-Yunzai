import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeLocalGit, type LocalGitExecution } from "../lib/local-git.ts";
import { createUpdateMetadataGit, type UpdateMetadataDiagnostic } from "../lib/update-metadata-git.ts";
import { isUpdateWorktreeDirty } from "../lib/update-candidate-git.ts";

const timeout: LocalGitExecution = { exitCode: 137, timedOut: true, failureKind: "timeout" };
const success = (output = ""): LocalGitExecution => ({ output, exitCode: 0, timedOut: false, failureKind: "none" });

function fixture(results: LocalGitExecution[]) {
  let now = 0;
  const calls: { args: string[]; timeoutMs: number }[] = [];
  const diagnostics: UpdateMetadataDiagnostic[] = [];
  const git = createUpdateMetadataGit({
    checkId: "fixture-check", phase: "initial", now: () => now,
    async run(_binary, _directory, args, timeoutMs) {
      calls.push({ args, timeoutMs });
      const result = results.shift();
      if (!result) throw new Error("unexpected Git command");
      now += result.timedOut ? timeoutMs : 1;
      return result;
    },
    async pause(milliseconds) { now += milliseconds; },
    diagnostic(entry) { diagnostics.push(entry); },
  })!;
  return { git, calls, diagnostics };
}

test("candidate metadata retries one timeout and records the recovered read without sensitive values", async () => {
  const f = fixture([timeout, success("refs/heads/main\n")]);
  expect(await f.git("private-directory", ["symbolic-ref", "--quiet", "HEAD"])).toBe("refs/heads/main\n");
  expect(f.calls).toHaveLength(2);
  expect(f.diagnostics).toMatchObject([
    { checkId: "fixture-check", phase: "initial", operation: "branch", attempt: 1, elapsedMs: 10_000, exitCode: 137,
      timedOut: true, failureKind: "timeout", retryable: true },
    { operation: "branch", attempt: 2, elapsedMs: 1, exitCode: 0, timedOut: false, failureKind: "none", retryable: false },
  ]);
  expect(f.diagnostics[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T.+Z$/u);
  expect(JSON.stringify(f.diagnostics)).not.toContain("private-directory");
  expect(JSON.stringify(f.diagnostics)).not.toContain("refs/heads/main");
});

test("persistent metadata timeouts stop after two attempts and share a phase deadline", async () => {
  const f = fixture([timeout, timeout, timeout]);
  expect(await f.git("fixture", ["symbolic-ref", "--quiet", "HEAD"])).toBeUndefined();
  expect(f.calls).toHaveLength(2);
  expect(f.diagnostics.at(-1)).toMatchObject({ attempt: 2, retryable: false, failureKind: "timeout" });
  expect(await f.git("fixture", ["rev-parse", "--verify", "HEAD^{commit}"])).toBeUndefined();
  expect(f.calls[2]!.timeoutMs).toBe(4_800);
  expect(f.calls).toHaveLength(3);
  expect(await f.git("fixture", ["symbolic-ref", "--quiet", "HEAD"])).toBeUndefined();
  expect(f.calls).toHaveLength(3);
  expect(f.diagnostics.at(-1)).toMatchObject({ failureKind: "deadline", retryable: false });
});

test("missing configuration and bad repositories do not retry; empty filter config remains valid", async () => {
  const f = fixture([
    { output: "", exitCode: 1, timedOut: false, failureKind: "git" },
    { output: "", exitCode: 128, timedOut: false, failureKind: "git" },
    { output: "", exitCode: 1, timedOut: false, failureKind: "git" },
  ]);
  expect(await f.git("fixture", ["config", "--local", "--no-includes", "--null", "--get-all", "branch.main.remote"])).toBeUndefined();
  expect(await f.git("fixture", ["rev-parse", "--show-toplevel", "--absolute-git-dir"])).toBeUndefined();
  expect(await f.git("fixture", ["config", "--name-only", "--null", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], true)).toBe("");
  expect(f.calls).toHaveLength(3);
  expect(f.diagnostics.every(entry => !entry.retryable)).toBe(true);
});

test("explicit transient I/O retries once, but a dirty status is preserved without retry", async () => {
  const f = fixture([
    { output: "", exitCode: 1, timedOut: false, failureKind: "transient-io" },
    { output: "", exitCode: 1, timedOut: false, failureKind: "git" },
    success(" M tracked.txt\0"),
  ]);
  expect(await isUpdateWorktreeDirty(f.git, "fixture")).toBe(true);
  expect(f.calls).toHaveLength(3);
  expect(f.diagnostics.map(entry => [entry.operation, entry.attempt, entry.retryable])).toEqual([
    ["filter-settings", 1, true], ["filter-settings", 2, false],
  ]);
});

test("metadata policy never executes writes, option injection, or unapproved read commands", async () => {
  const f = fixture([]);
  for (const args of [
    ["update-ref", "-d", "refs/lotus-yunzai/update/fixture"], ["fetch", "origin"], ["checkout", "main"],
    ["config", "--local", "branch.main.remote", "other"], ["remote", "get-url", "--all", "--upload-pack=other"],
    ["-c", "filter.fixture.process=arbitrary", "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty"],
  ]) expect(await f.git("fixture", args)).toBeUndefined();
  expect(f.calls).toHaveLength(0);
});

test("metadata cancellation during retry delay rejects immediately and never retries", async () => {
  const controller = new AbortController();
  let calls = 0;
  const git = createUpdateMetadataGit({
    checkId: "cancel-check", phase: "initial", signal: controller.signal,
    async run() { calls++; return timeout; },
    async pause() { controller.abort(); controller.signal.throwIfAborted(); },
    diagnostic() {},
  })!;
  await expect(git("fixture", ["symbolic-ref", "--quiet", "HEAD"])).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(1);
});

test.skipIf(process.platform === "win32")("metadata process execution distinguishes timeout and external cancellation", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-metadata-process-"));
  const binary = join(root, "delayed-git");
  try {
    await writeFile(binary, "#!/bin/sh\nexec sleep 2\n", { mode: 0o700 });
    const timed = await executeLocalGit(binary, root, ["symbolic-ref", "--quiet", "HEAD"], 50);
    expect(timed).toMatchObject({ timedOut: true, failureKind: "timeout" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      await expect(executeLocalGit(binary, root, ["symbolic-ref", "--quiet", "HEAD"], 2_000, controller.signal))
        .rejects.toMatchObject({ name: "AbortError" });
    } finally { clearTimeout(timer); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("metadata process diagnostics classify system I/O errors without treating repository names as transient", async () => {
  const root = await mkdtemp(join(tmpdir(), "lotus-metadata-failure-"));
  const binary = join(root, "failing-git");
  try {
    await writeFile(binary, "#!/bin/sh\nprintf 'fatal: cannot read metadata: Input/output error\\n' >&2\nexit 128\n", { mode: 0o700 });
    expect(await executeLocalGit(binary, root, [], 1_000)).toMatchObject({ exitCode: 128, failureKind: "transient-io" });
    await writeFile(binary, "#!/bin/sh\nprintf \"fatal: repository '/fixture/Resource temporarily unavailable' does not exist\\n\" >&2\nexit 128\n", { mode: 0o700 });
    const failed = await executeLocalGit(binary, root, [], 1_000);
    expect(failed).toMatchObject({ exitCode: 128, failureKind: "git" });
    expect(JSON.stringify(failed)).not.toContain("repository");
    expect(JSON.stringify(failed)).not.toContain("/fixture/");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
