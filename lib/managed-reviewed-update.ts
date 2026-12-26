import { createLocalGit, gitHead } from "./local-git.ts";
import type { ManagedUpdateRequest } from "./managed-update-protocol.ts";
import { isUpdateWorktreeDirty, updateBindingFingerprint } from "./update-candidate-git.ts";
import type { ReadyUpdate } from "./update-preflight.ts";

export async function bindManagedReviewedUpdate(
  ready: ReadyUpdate, expected: NonNullable<ManagedUpdateRequest["expectedUpdate"]>, signal?: AbortSignal,
): Promise<ReadyUpdate | undefined> {
  signal?.throwIfAborted();
  if (ready.scope !== "plugin" || ready.force || ready.current !== expected.current || ready.candidate !== expected.candidate) return;
  const git = createLocalGit();
  if (!git) return;
  const [current, dirty, binding] = await Promise.all([
    gitHead(git, ready.directory), isUpdateWorktreeDirty(git, ready.directory),
    updateBindingFingerprint(git, ready.directory),
  ]);
  signal?.throwIfAborted();
  if (current !== expected.current || dirty !== false || binding !== expected.binding) return;
  return { ...ready, binding: expected.binding };
}
