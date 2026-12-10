import type { ScopedBusinessPermission } from "../scoped-business-identity.ts";
import type { ProtocolIncomingMessage } from "./optional-protocol.ts";

export interface QqBotOperatorPrincipal {
  readonly scene: "c2c" | "group" | "guild" | "dm";
  readonly actorId: string;
  readonly conversationId?: string;
  readonly parentId?: string;
  readonly permissions: readonly ScopedBusinessPermission[];
}
export interface QqBotOperatorPolicy {
  readonly instance: string;
  readonly appId: string;
  readonly principals: readonly QqBotOperatorPrincipal[];
}
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 512 && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value);
const invalid = () => new Error("optional-protocol:qqbot:operator-policy");
/** Host-only grants are explicit and scoped to a single provider scene and actor. */
export function parseQqBotOperatorPrincipals(input: unknown): readonly QqBotOperatorPrincipal[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 128) throw invalid();
  return Object.freeze(input.map((value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    const row = value as Record<string, unknown>;
    if (Object.keys(row).some(key => !["scene", "actorId", "conversationId", "parentId", "permissions"].includes(key)) ||
        (typeof row.scene !== "string" || !["c2c", "group", "guild", "dm"].includes(row.scene)) || !validId(row.actorId) ||
        (row.conversationId !== undefined && !validId(row.conversationId)) ||
        (row.parentId !== undefined && !validId(row.parentId)) ||
        (row.scene !== "c2c" && !validId(row.conversationId)) ||
        (row.scene === "guild" && !validId(row.parentId)) ||
        (row.scene === "c2c" && row.parentId !== undefined) ||
        !Array.isArray(row.permissions) || !row.permissions.length || row.permissions.length > 2 ||
        row.permissions.some(permission => permission !== "game-settings" && permission !== "host-maintenance") ||
        new Set(row.permissions).size !== row.permissions.length) throw invalid();
    return Object.freeze({ scene: row.scene, actorId: row.actorId,
      ...(row.conversationId !== undefined && { conversationId: row.conversationId }),
      ...(row.parentId !== undefined && { parentId: row.parentId }),
      permissions: Object.freeze([...row.permissions]),
    }) as QqBotOperatorPrincipal;
  }));
}
/** The caller supplies trusted local configuration; event master/role fields never grant access. */
export function createQqBotOperatorPermissions(policies: readonly QqBotOperatorPolicy[]) {
  const snapshot = policies.map(policy => {
    if (!validId(policy.instance) || !validId(policy.appId)) throw invalid();
    return { instance: policy.instance, appId: policy.appId, principals: parseQqBotOperatorPrincipals(policy.principals) };
  });
  return (message: ProtocolIncomingMessage): readonly ScopedBusinessPermission[] => {
    if (message.scope.adapter !== "qqbot" || message.scope.platform !== "qq") return [];
    const conversation = message.conversation, scene = conversation.transportKind;
    if (scene === "c2c" ? conversation.kind !== "private" || conversation.parentId !== undefined || conversation.id !== message.actor :
        scene === "group" ? conversation.kind !== "group" :
        scene === "guild" ? conversation.kind !== "channel" :
        scene === "dm" ? conversation.kind !== "private" : true) return [];
    const permissions = new Set<ScopedBusinessPermission>();
    for (const policy of snapshot) {
      if (policy.instance !== message.scope.instance || policy.appId !== message.scope.account) continue;
      for (const principal of policy.principals) {
        if (principal.scene !== scene || principal.actorId !== message.actor ||
            (principal.conversationId !== undefined && principal.conversationId !== conversation.id) ||
            (principal.parentId !== undefined && principal.parentId !== conversation.parentId)) continue;
        for (const permission of principal.permissions) permissions.add(permission);
      }
    }
    return Object.freeze([...permissions]);
  };
}
