import { executeLocalGit, isGitRevision, type LocalGit, type LocalGitExecution } from "./local-git.ts";

const phaseBudgetMs = 25_000;
const commandTimeoutMs = 10_000;
const retryDelayMs = 200;

export type UpdateMetadataOperation = "checkout" | "checkout-worktree" | "branch" | "head" | "upstream-remote" |
  "upstream-branch" | "upstream-ref" | "upstream-url" | "effective-upstream-url" | "filter-settings" |
  "worktree-status" | "candidate-ref" | "merge-base";

export interface UpdateMetadataDiagnostic {
  readonly at: string;
  readonly checkId: string;
  readonly phase: "initial" | "recheck";
  readonly operation: UpdateMetadataOperation;
  readonly attempt: number;
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly failureKind: LocalGitExecution["failureKind"] | "deadline";
  readonly retryable: boolean;
}

interface UpdateMetadataOptions {
  readonly checkId: string;
  readonly phase: UpdateMetadataDiagnostic["phase"];
  readonly signal?: AbortSignal;
  readonly run?: typeof executeLocalGit;
  readonly now?: () => number;
  readonly pause?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly diagnostic?: (entry: UpdateMetadataDiagnostic) => void;
}

function operation(args: readonly string[]): UpdateMetadataOperation | undefined {
  const match = (...values: string[]) => values.length === args.length && values.every((value, index) => args[index] === value);
  if (match("rev-parse", "--show-toplevel", "--absolute-git-dir")) return "checkout";
  if (match("rev-parse", "--verify", "HEAD^{commit}")) return "head";
  if (args.length === 3 && args[0] === "rev-parse" && args[1] === "--verify" &&
      /^refs\/lotus-yunzai\/update\/[a-f0-9-]+\^\{commit\}$/u.test(args[2]!)) return "candidate-ref";
  if (match("symbolic-ref", "--quiet", "HEAD")) return "branch";
  if (match("config", "--local", "--no-includes", "--get", "core.worktree")) return "checkout-worktree";
  if (match("config", "--name-only", "--null", "--get-regexp", "^filter\\..*\\.(clean|process|required)$")) return "filter-settings";
  if (args.length === 6 && args.slice(0, 5).join("\0") === "config\0--local\0--no-includes\0--null\0--get-all") {
    const key = args[5]!;
    if (/^branch\..+\.remote$/u.test(key)) return "upstream-remote";
    if (/^branch\..+\.merge$/u.test(key)) return "upstream-branch";
    if (/^remote\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.url$/u.test(key)) return "upstream-url";
  }
  if (args.length === 2 && args[0] === "check-ref-format" && args[1]!.startsWith("refs/heads/")) return "upstream-ref";
  if (args.length === 4 && args.slice(0, 3).join("\0") === "remote\0get-url\0--all" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(args[3]!)) return "effective-upstream-url";
  if (args.length === 3 && args[0] === "merge-base" && isGitRevision(args[1]!) && isGitRevision(args[2]!)) return "merge-base";
  let offset = 0;
  while (args[offset] === "-c" && /^filter\..+\.(?:(?:clean|process)=|required=false)$/u.test(args[offset + 1] ?? "")) offset += 2;
  if (args.slice(offset).join("\0") === "status\0--porcelain=v1\0-z\0--untracked-files=no\0--ignore-submodules=dirty") return "worktree-status";
}

async function pause(milliseconds: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const finish = () => { signal?.removeEventListener("abort", abort); resolve(); };
    const timer = setTimeout(finish, milliseconds);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal!.reason); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

// The budget belongs to one local-read phase; network fetches and ref writes never use this runner.
export function createUpdateMetadataGit(options: UpdateMetadataOptions): LocalGit | undefined {
  const binary = Bun.which("git");
  if (!binary) return;
  const now = options.now ?? (() => performance.now());
  const deadline = now() + phaseBudgetMs;
  const run = options.run ?? executeLocalGit;
  const diagnostic = options.diagnostic ?? ((entry) => console.warn("[update-metadata]", entry));
  return async (directory, args, allowEmpty = false) => {
    options.signal?.throwIfAborted();
    const name = operation(args);
    if (!name) return;
    for (let attempt = 1; attempt <= 2; attempt++) {
      options.signal?.throwIfAborted();
      const started = now();
      const remaining = deadline - started;
      if (remaining <= 0) {
        diagnostic({ at: new Date().toISOString(), checkId: options.checkId, phase: options.phase,
          operation: name, attempt, elapsedMs: 0, exitCode: null, timedOut: false, failureKind: "deadline", retryable: false });
        return;
      }
      const result = await run(binary, directory, args, Math.max(1, Math.ceil(Math.min(commandTimeoutMs, remaining))), options.signal);
      options.signal?.throwIfAborted();
      const elapsedMs = Math.max(0, Math.round(now() - started));
      const accepted = !result.timedOut && result.failureKind !== "transient-io" &&
        (result.exitCode === 0 || (result.exitCode === 1 && allowEmpty));
      const retryable = !accepted && attempt === 1 && deadline - now() > retryDelayMs &&
        (result.failureKind === "timeout" || result.failureKind === "transient-io");
      if (!accepted || attempt > 1) diagnostic({ at: new Date().toISOString(), checkId: options.checkId, phase: options.phase,
        operation: name, attempt, elapsedMs, exitCode: result.exitCode, timedOut: result.timedOut,
        failureKind: accepted ? "none" : result.failureKind, retryable });
      if (accepted) return result.output;
      if (!retryable) return;
      await (options.pause ?? pause)(retryDelayMs, options.signal);
    }
  };
}
