/** A host-issued receipt-registration capability, never a profile-operation grant. */
export const delegatedPanelOriginal = Symbol('delegatedPanelOriginal');
export interface DelegatedPanelOriginalContext {
  readonly [delegatedPanelOriginal]?: object;
  readonly isDelegated?: boolean;
  readonly adapter?: string;
  readonly self_id?: number;
  readonly user_id?: number;
  readonly group_id?: number;
  readonly message_type?: string;
}
interface Grant {
  readonly actor: number;
  readonly owner: number;
  readonly bot: number;
  readonly group?: number;
  readonly chat: 'group' | 'private';
  readonly adapter: 'onebot' | 'milky';
  readonly signal: AbortSignal;
  readonly current: () => boolean;
}
const grants = new WeakMap<object, Grant>();
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export function issueDelegatedPanelOriginal(grant: Grant): object | undefined {
  if (![grant.actor, grant.owner, grant.bot].every(positive) || grant.signal.aborted || !grant.current() ||
      !['onebot', 'milky'].includes(grant.adapter) ||
      (grant.chat === 'group' ? !positive(grant.group) : grant.chat !== 'private' || grant.group !== undefined || grant.actor !== grant.owner)) return;
  const token = Object.freeze({});
  grants.set(token, Object.freeze({ ...grant }));
  return token;
}
export function delegatedPanelOriginalGrant(context: DelegatedPanelOriginalContext) {
  const token = context[delegatedPanelOriginal], grant = token && grants.get(token);
  if (!context.isDelegated || !grant || grant.signal.aborted || !grant.current() ||
      (context.adapter ?? 'onebot') !== grant.adapter || context.self_id !== grant.bot || context.user_id !== grant.owner ||
      context.message_type !== grant.chat || context.group_id !== grant.group) return;
  return { actor: grant.actor, owner: grant.owner, signal: grant.signal } as const;
}
export function isOriginalProfileOwner(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value));
}
