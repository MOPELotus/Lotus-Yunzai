import { isScopedBusinessIdentity, type ScopedBusinessIdentity } from "./scoped-business-identity.ts";

export interface GameSettingsAuthority {
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly user_id?: number;
  readonly isDelegated?: boolean;
  readonly isBotMaster?: (user: number) => boolean;
}
/** Explicit opaque operator policy and legacy QQ ownership are separate authority sources. */
export function mayManageGameSettings(context: GameSettingsAuthority): boolean {
  if (context.isDelegated) return false;
  if (context.profileOwner !== undefined) return isScopedBusinessIdentity(context.profileOwner) &&
    context.profileOwner.current() && context.profileOwner.allows("game-settings");
  return Number.isSafeInteger(context.user_id) && (context.user_id ?? 0) > 0 && context.isBotMaster?.(context.user_id!) === true;
}
export function gameSettingsContextCurrent(context: GameSettingsAuthority): boolean {
  return context.profileOwner === undefined || isScopedBusinessIdentity(context.profileOwner) && context.profileOwner.current();
}
