export interface NicknameGroupMember {
  readonly id: number;
  readonly name?: string;
}

export interface NicknameTargetScope {
  readonly adapter: string;
  readonly bot: number;
  readonly group: number;
  readonly actor: number;
  /** A stable signal belonging to this adapter connection, shared by its messages. */
  readonly connection: AbortSignal;
  readonly readMembers: () => Promise<readonly NicknameGroupMember[] | undefined>;
}

export type NicknameTargetNotice = "missing" | "unavailable" | "too-many" | "expired" | "invalid" | "cancelled";
export type NicknameTargetResult =
  | { readonly kind: "target"; readonly command: string; readonly user: number }
  | { readonly kind: "choices"; readonly choices: readonly Required<NicknameGroupMember>[]; readonly seconds: number }
  | { readonly kind: "notice"; readonly notice: NicknameTargetNotice }
  | { readonly kind: "aborted" };

const positiveId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const normalizedName = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
export const nicknameChoiceCommand = /^#选择查询成员(?:\s+(\S{1,16}))?$/u;
export const nicknameCancelCommand = /^#取消查询成员$/u;

export function validNickname(name: unknown): name is string {
  return typeof name === "string" && name.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(name) && !!normalizedName(name);
}

interface Pending {
  readonly connection: AbortSignal;
  readonly expires: number;
  readonly command: string;
  readonly choices: readonly Required<NicknameGroupMember>[];
}

/** Resolve only against the live current-group roster supplied by its adapter. */
export function createNicknameTargets({ signal, now = Date.now, maxMembers = 10_000, maxMatches = 8,
  timeoutMs = 2_500, ttlMs = 30_000, capacity = 128 }: {
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly maxMembers?: number;
  readonly maxMatches?: number;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly capacity?: number;
}) {
  for (const limit of [maxMembers, maxMatches, timeoutMs, ttlMs, capacity]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("nickname-target-limit");
  }
  const pending = new Map<string, Pending>();
  const reading = new Map<string, AbortController>();
  // Adapter reads cannot always be cancelled. Keep their slots until the
  // underlying promise settles, even after our timeout or supersession.
  let inFlightReads = 0;
  const key = (scope: NicknameTargetScope) => JSON.stringify([scope.adapter, scope.bot, scope.group, scope.actor]);
  const current = (scope: NicknameTargetScope) => !signal.aborted && !scope.connection.aborted &&
    !!scope.adapter && [scope.bot, scope.group, scope.actor].every(positiveId);
  function sweep() {
    for (const [id, row] of pending) if (row.connection.aborted || row.expires <= now()) pending.delete(id);
  }
  function discard(scope: NicknameTargetScope) {
    const id = key(scope);
    pending.delete(id);
    reading.get(id)?.abort();
  }
  const clear = () => {
    pending.clear();
    for (const abort of reading.values()) abort.abort();
    reading.clear();
  };
  signal.addEventListener("abort", clear, { once: true });

  async function roster(scope: NicknameTargetScope): Promise<readonly Required<NicknameGroupMember>[] | undefined | "aborted"> {
    if (!current(scope)) return "aborted";
    const id = key(scope);
    reading.get(id)?.abort();
    if (inFlightReads >= capacity || !reading.has(id) && reading.size >= capacity) return;
    const operation = new AbortController();
    reading.set(id, operation);
    const active = AbortSignal.any([signal, scope.connection, operation.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      const stop = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
        cancel = () => resolve(undefined);
        active.addEventListener("abort", cancel, { once: true });
      });
      inFlightReads++;
      const read = Promise.resolve().then(() => active.aborted ? undefined : scope.readMembers())
        .catch(() => undefined).finally(() => { inFlightReads--; });
      const rows = await Promise.race([read, stop]);
      if (!current(scope) || operation.signal.aborted) return "aborted";
      if (!Array.isArray(rows) || rows.length > maxMembers) return;
      const members = new Map<number, Required<NicknameGroupMember>>();
      for (const member of rows) {
        if (!positiveId(member?.id) || member.id === scope.bot || !validNickname(member?.name)) continue;
        const name = member.name.trim();
        const previous = members.get(member.id);
        // Conflicting copies do not establish an unambiguous live nickname.
        if (previous && normalizedName(previous.name) !== normalizedName(name)) return;
        members.set(member.id, { id: member.id, name });
      }
      return [...members.values()];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (cancel) active.removeEventListener("abort", cancel);
      if (reading.get(id) === operation) reading.delete(id);
    }
  }

  return {
    maxMatches,
    discard,
    async resolve(command: string, name: string, scope: NicknameTargetScope): Promise<NicknameTargetResult> {
      sweep();
      if (!validNickname(name)) return { kind: "notice", notice: "missing" };
      if (!current(scope)) return { kind: "aborted" };
      pending.delete(key(scope));
      const rows = await roster(scope);
      if (rows === "aborted") return { kind: "aborted" };
      if (!rows) return { kind: "notice", notice: "unavailable" };
      const nameKey = normalizedName(name);
      const exact = rows.filter(row => normalizedName(row.name) === nameKey);
      const choices = (exact.length ? exact : rows.filter(row => normalizedName(row.name).includes(nameKey)))
        .sort((a, b) => a.id - b.id);
      if (!choices.length) return { kind: "notice", notice: "missing" };
      if (choices.length > maxMatches) return { kind: "notice", notice: "too-many" };
      if (choices.length === 1) return { kind: "target", command, user: choices[0]!.id };
      if (pending.size >= capacity) pending.delete(pending.keys().next().value!);
      pending.set(key(scope), { connection: scope.connection, expires: now() + ttlMs, command, choices });
      return { kind: "choices", choices, seconds: Math.ceil(ttlMs / 1_000) };
    },
    async select(message: string, scope: NicknameTargetScope,
      allows?: (command: string) => boolean): Promise<NicknameTargetResult | undefined> {
      const selection = nicknameChoiceCommand.exec(message);
      const cancel = nicknameCancelCommand.test(message);
      if (!selection && !cancel) return;
      sweep();
      if (!current(scope)) return { kind: "aborted" };
      const id = key(scope), session = pending.get(id);
      if (!session || session.connection !== scope.connection) return { kind: "notice", notice: "expired" };
      if (allows && !allows(session.command)) {
        discard(scope);
        return { kind: "aborted" };
      }
      if (cancel) {
        pending.delete(id);
        return { kind: "notice", notice: "cancelled" };
      }
      const raw = selection?.[1] ?? "";
      const choice = /^[1-9]\d{0,2}$/u.test(raw) ? session.choices[Number(raw) - 1] : undefined;
      if (!choice) return { kind: "notice", notice: "invalid" };
      pending.delete(id);
      const rows = await roster(scope);
      if (rows === "aborted") return { kind: "aborted" };
      if (!rows) return { kind: "notice", notice: "unavailable" };
      if (!rows.some(row => row.id === choice.id && normalizedName(row.name) === normalizedName(choice.name))) {
        return { kind: "notice", notice: "expired" };
      }
      return { kind: "target", command: session.command, user: choice.id };
    },
    dispose() { clear(); signal.removeEventListener("abort", clear); },
  };
}
