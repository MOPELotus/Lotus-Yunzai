import type { CheckinAudienceContacts } from "./checkin-audience.ts";

export interface CheckinAudienceAccountIdentity { readonly adapter: string; readonly botId: number }
/** Bound read capabilities; every result belongs to this exact online connection. */
export interface CheckinAudienceContactAccount extends CheckinAudienceAccountIdentity {
  readonly session: object;
  readonly signal?: AbortSignal;
  readonly current: () => boolean;
  friends(signal: AbortSignal): Promise<ReadonlySet<number> | undefined>;
  groups(signal: AbortSignal): Promise<readonly { readonly id: number }[] | undefined>;
  /** Return undefined for an incomplete roster, including a changed member count. */
  members(groupId: number, signal: AbortSignal): Promise<ReadonlySet<number> | undefined>;
}
interface Options {
  readonly accounts: () => readonly CheckinAudienceContactAccount[];
  /** Include configured offline and unsupported accounts. Undefined means unknown inventory. */
  readonly expectedAccounts: () => readonly CheckinAudienceAccountIdentity[] | undefined;
  readonly inventoryComplete?: () => boolean;
  readonly requestTimeoutMs?: number;
  readonly deadlineMs?: number;
}
function positive(value: number) { return Number.isSafeInteger(value) && value > 0; }
function key(account: CheckinAudienceAccountIdentity) { return JSON.stringify([account.adapter, account.botId]); }
function valid(account: CheckinAudienceAccountIdentity) {
  return typeof account.adapter === "string" && /^[a-z][a-z0-9_-]{0,39}$/u.test(account.adapter) && positive(account.botId);
}
function ids(value: ReadonlySet<number> | undefined, limit: number) {
  return value instanceof Set && value.size <= limit && [...value].every(positive) ? value : undefined;
}
function inventory(value: readonly CheckinAudienceAccountIdentity[] | undefined) {
  if (!Array.isArray(value) || value.length > 20 || value.some(account => !valid(account))) return;
  const keys = value.map(key);
  if (new Set(keys).size !== keys.length) return;
  return keys.sort().join("\n");
}

/** Conservative aggregation: unavailable sessions never become verified empty contacts. */
export function createCheckinAudienceContacts(options: Options) {
  const requestTimeout = Math.min(3500, Math.max(1, options.requestTimeoutMs ?? 3500));
  const deadlineMs = Math.min(15_000, Math.max(1, options.deadlineMs ?? 15_000));
  // The slot belongs to the underlying promise, even after a caller's timeout.
  const inFlight = new Set<Promise<unknown>>();
  async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, operation: AbortSignal): Promise<T | undefined> {
    if (operation.aborted || inFlight.size >= 3) return;
    const signal = AbortSignal.any([operation, AbortSignal.timeout(requestTimeout)]);
    const pending = Promise.resolve().then(() => signal.aborted ? undefined : run(signal));
    inFlight.add(pending);
    const done = () => inFlight.delete(pending);
    void pending.then(done, done);
    return new Promise(resolve => {
      const finish = (value?: T) => { signal.removeEventListener("abort", aborted); resolve(value); };
      const aborted = () => finish();
      signal.addEventListener("abort", aborted, { once: true });
      void pending.then(value => finish(value), () => finish());
      if (signal.aborted) aborted();
    });
  }
  return async (request: { readonly groups: "all" | readonly number[]; readonly friends: boolean; readonly signal: AbortSignal }): Promise<CheckinAudienceContacts> => {
    request.signal.throwIfAborted();
    const deadline = AbortSignal.timeout(deadlineMs);
    const operation = AbortSignal.any([request.signal, deadline]);
    const expected = options.expectedAccounts(), expectedKey = inventory(expected);
    const accounts = options.accounts();
    const groupMembers = new Map<number, ReadonlySet<string>>(), friends = new Set<string>();
    if (accounts.length > 20 || accounts.some(account => !valid(account))) return { groups: groupMembers, allGroupsComplete: false };
    const byKey = new Map(accounts.map(account => [key(account), account]));
    const unique = byKey.size === accounts.length;
    const inventoryReady = options.inventoryComplete?.() !== false;
    const complete = inventoryReady && expectedKey !== undefined && !!expected?.length && unique && expected.every(account => byKey.has(key(account)));
    let friendsComplete = complete && request.friends;
    let groupsComplete = complete && request.groups === "all";
    const failedGroups = new Set<number>();
    let totalMembers = 0, totalGroups = 0;
    let limitExceeded = false;
    const wanted = request.groups === "all" ? undefined : new Set(request.groups);
    for (const account of accounts) {
      const active = () => !operation.aborted && !account.signal?.aborted && account.current();
      if (!active()) { friendsComplete = false; groupsComplete = false; continue; }
      const signal = account.signal ? AbortSignal.any([operation, account.signal]) : operation;
      let firstFriends: ReadonlySet<number> | undefined;
      if (request.friends) {
        const current = ids(await bounded(scope => account.friends(scope), signal), 50_000);
        if (!current || !active()) { friendsComplete = false; groupsComplete = false; }
        else {
          totalMembers += current.size;
          if (totalMembers > 200_000) { limitExceeded = true; break; }
          firstFriends = current; for (const id of current) friends.add(String(id));
        }
      }
      const listed = await bounded(scope => account.groups(scope), signal);
      if (!active() || !Array.isArray(listed) || listed.length > 200 || listed.some(group => !positive(group.id)) ||
          new Set(listed.map(group => group.id)).size !== listed.length) { friendsComplete = false; groupsComplete = false; continue; }
      totalGroups += listed.length;
      if (totalGroups > 200) { limitExceeded = true; break; }
      for (const { id: group } of listed) {
        if (wanted && !wanted.has(group)) continue;
        if (!active()) { failedGroups.add(group); friendsComplete = false; groupsComplete = false; break; }
        const current = ids(await bounded(scope => account.members(group, scope), signal), 10_000);
        if (!current || !current.has(account.botId) || !active()) { failedGroups.add(group); friendsComplete = false; groupsComplete = false; continue; }
        totalMembers += current.size;
        if (totalMembers > 200_000) { limitExceeded = true; break; }
        const previous = groupMembers.get(group);
        if (previous && (previous.size !== current.size || [...current].some(id => !previous.has(String(id))))) {
          // Different gateways observed a membership change; do not select a stale partial roster.
          failedGroups.add(group); friendsComplete = false; groupsComplete = false;
        } else groupMembers.set(group, new Set([...current].map(String)));
      }
      if (limitExceeded) break;
      const afterGroups = await bounded(scope => account.groups(scope), signal);
      if (!active() || !Array.isArray(afterGroups) || afterGroups.length !== listed.length ||
          afterGroups.some(group => !positive(group.id) || !listed.some(previous => previous.id === group.id)) ||
          new Set(afterGroups.map(group => group.id)).size !== afterGroups.length) {
        friendsComplete = false; groupsComplete = false;
        for (const group of listed) failedGroups.add(group.id);
      }
      if (request.friends && firstFriends) {
        const afterFriends = ids(await bounded(scope => account.friends(scope), signal), 50_000);
        if (!active() || !afterFriends || afterFriends.size !== firstFriends.size || [...afterFriends].some(id => !firstFriends!.has(id))) { friendsComplete = false; groupsComplete = false; }
      }
    }
    request.signal.throwIfAborted();
    const latest = options.accounts(), latestByKey = new Map(latest.map(account => [key(account), account]));
    if (limitExceeded || deadline.aborted || (options.inventoryComplete?.() !== false) !== inventoryReady || inventory(options.expectedAccounts()) !== expectedKey || latestByKey.size !== byKey.size ||
        accounts.some(account => latestByKey.get(key(account))?.session !== account.session || account.signal?.aborted || !account.current())) {
      friendsComplete = false;
      groupsComplete = false;
      // Even positive group links must not outlive the connection that read them.
      groupMembers.clear();
    }
    for (const id of failedGroups) groupMembers.delete(id);
    return { ...(friendsComplete ? { friends } : {}), groups: groupMembers, allGroupsComplete: groupsComplete };
  };
}
