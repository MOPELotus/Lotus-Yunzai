import type { createProfileStore, Game } from "@lotus-yunzai/account";
import { matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "./scoped-business-identity.ts";
import type { ProtocolIncomingMessage } from "./adapters/optional-protocol.ts";

type Profiles = Pick<ReturnType<typeof createProfileStore>, "requestContext"> & Partial<Pick<ReturnType<typeof createProfileStore>, "roleCatalog">>;
export type OwnedPanelScope = {
  readonly user: number | string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly profileScope?: ScopedBusinessIdentity;
  readonly protocolMessage?: ProtocolIncomingMessage;
  readonly message_type?: string;
};

/** Explicit UID exports require a role belonging to the requested login profile. */
export async function ownedPanelAuthorization(profiles: Profiles, game: Game, uid: string, profileId: number, scope: OwnedPanelScope) {
  const identity = scope.profileScope, qq = String(scope.user);
  const active = () => {
    try {
      if (scope.signal.aborted || !scope.isCurrent() || String(scope.user) !== qq || scope.profileScope !== identity) return false;
      if (identity !== undefined) return scope.message_type === "private" && scope.protocolMessage?.conversation.kind === "private" &&
        matchesScopedBusinessIdentity(identity, scope.protocolMessage) && profiles === identity.store && identity.owner === qq;
      return typeof scope.user === "number" && Number.isSafeInteger(scope.user) && scope.user > 0;
    } catch { return false; }
  };
  if (!active()) return;
  const read = async () => {
    if (!active()) return;
    const roles = identity ? await profiles.roleCatalog?.(qq, profileId, { ownedOnly: true }).catch(() => undefined) : undefined;
    if (!active() || identity && !roles) return;
    const owned = roles?.catalog[game].find(role => role.uid === uid);
    if (identity && !owned) return;
    const source = await profiles.requestContext(qq, profileId, game, uid).catch(() => undefined);
    if (!source || source.role.uid !== uid || !active()) return;
    if (identity && (source.qq !== qq || source.profileId !== profileId || roles?.revision !== source.revision ||
        owned?.region !== source.role.region || owned?.gameBiz !== source.role.gameBiz)) return;
    return source;
  };
  const source = await read();
  if (!source) return;
  return async () => {
    const current = await read();
    return !!current && active() && current.revision === source.revision && current.role.uid === uid &&
      current.role.region === source.role.region && current.role.gameBiz === source.role.gameBiz;
  };
}
