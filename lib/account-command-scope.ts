import { createProfileStore } from "@lotus-yunzai/account";
import type { CommandContext, CommandHandler, CommandModule } from "./commands.ts";
import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";

/** A scoped factory must only serve the capability it was constructed for. */
export function accountCommandIdentity(context: CommandContext, profileScope?: GameCommandIdentity) {
  if (profileScope) {
    if (!isScopedBusinessIdentity(profileScope) || context.profileOwner !== profileScope ||
        context.isDelegated || !profileScope.current() ||
        (context.message_type !== "private" && context.message_type !== "group")) return;
    return { owner: profileScope.owner, signal: profileScope.signal, current: profileScope.current,
      verify: profileScope.verify, kind: "qqbot" as const };
  }
  if (context.profileOwner !== undefined || context.isDelegated) return;
  const user = context.user_id;
  if (user === undefined || !Number.isSafeInteger(user) || user < 1) return;
  const signal = context.message_type === "group" ? context.groupActivitySignal : context.privateCredentialSignal;
  if (signal?.aborted) return;
  return { owner: String(user), signal, current: () => !signal?.aborted,
    verify: async () => { signal?.throwIfAborted(); }, kind: "qq" as const };
}

export function accountCommandStore(directory: string | undefined, profileScope?: GameCommandIdentity) {
  if (profileScope) {
    if (!isScopedBusinessIdentity(profileScope)) throw new TypeError("An issued scoped profile identity is required");
    return profileScope.store;
  }
  return createProfileStore(directory);
}

/** Prevent stale or cross-conversation replies even when an optional renderer finishes late. */
export function guardAccountCommandModule(module: CommandModule, profileScope?: GameCommandIdentity): CommandModule {
  if (!profileScope) return module;
  const commands: Record<string, CommandHandler> = {};
  for (const [name, handler] of Object.entries(module.commands)) {
    commands[name] = async (argument, context) => {
      const identity = accountCommandIdentity(context, profileScope);
      if (!identity) return [];
      try {
        const result = await handler(argument, context);
        return identity.current() ? result : [];
      } catch (error) { if (identity.current()) throw error; return []; }
    };
  }
  return { ...module, commands, ...(module.fallback ? { fallback: async (message, context) => {
    const identity = accountCommandIdentity(context, profileScope);
    if (!identity) return;
    try {
      const result = await module.fallback!(message, context);
      return identity.current() ? result : undefined;
    } catch (error) { if (identity.current()) throw error; }
  } } : {}) };
}
