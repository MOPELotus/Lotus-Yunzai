import type { ProtocolIncomingMessage } from "./adapters/optional-protocol.ts";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "./scoped-business-identity.ts";

export interface GameSettingsAuthority {
  readonly profileOwner?: ScopedBusinessIdentity;
  readonly protocolMessage?: ProtocolIncomingMessage;
  readonly user_id?: number;
  readonly isDelegated?: boolean;
  readonly isBotMaster?: (user: number) => boolean;
}
/** Explicit opaque operator policy and legacy QQ ownership are separate authority sources. */
export function mayManageGameSettings(context: GameSettingsAuthority): boolean {
  if (context.isDelegated) return false;
  if (context.profileOwner !== undefined || context.protocolMessage !== undefined) return gameSettingsContextCurrent(context) &&
    context.profileOwner?.allows("game-settings") === true;
  return Number.isSafeInteger(context.user_id) && (context.user_id ?? 0) > 0 && context.isBotMaster?.(context.user_id!) === true;
}
export function gameSettingsContextCurrent(context: GameSettingsAuthority): boolean {
  if (context.protocolMessage !== undefined) return matchesScopedBusinessIdentity(context.profileOwner, context.protocolMessage);
  return context.profileOwner === undefined || isScopedBusinessIdentity(context.profileOwner) && context.profileOwner.current();
}
