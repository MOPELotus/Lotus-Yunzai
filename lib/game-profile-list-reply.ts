import { MAX_PROFILE_ID, ProfileError, type createProfileStore, type GameCommandProfiles } from "@lotus-yunzai/account";
import { createTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
import { imageRenderFailureCategory } from "@lotus-yunzai/skia";
import type { CommandReply } from "./commands.ts";
import type { createGameProfileDefaults } from "./game-profile-defaults.ts";
import type { GameProfileCommand } from "./game-profile-commands.ts";
import { gameProfileListModel, gameProfileListText, type ProfileRoleSnapshot } from "./game-profile-list-model.ts";
import { renderGameProfileListCard } from "./game-profile-list-card.ts";
import { segment, type MessageReply } from "./messages.ts";
import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";

const $t = createTranslator("core", messageCatalog.messages);
type Profiles = Pick<ReturnType<typeof createProfileStore>, "listIds" | "roleCatalog">;
type Scope = { readonly user: number | string; readonly signal: AbortSignal; readonly isCurrent: () => boolean;
  readonly isDelegated?: boolean; readonly privateFriend?: boolean; readonly verifySession?: () => Promise<void> };
type Options = { readonly profileScope?: GameCommandIdentity; readonly render?: typeof renderGameProfileListCard };
const changed = () => new DOMException("profile-list-changed", "AbortError");
const normalizedIds = (ids: readonly number[]) => [...new Set(ids.filter(id => Number.isSafeInteger(id) && id >= 1 && id <= MAX_PROFILE_ID))].sort((a, b) => a - b);
const sameDefaults = (a: GameCommandProfiles, b: GameCommandProfiles) => (["gs", "sr", "zzz"] as const).every(game => (a[game] ?? 1) === (b[game] ?? 1));

/** Local account presentation only. All images and text use the same privacy-projected model. */
export function createGameProfileListReply(profiles: Profiles, defaults: Pick<ReturnType<typeof createGameProfileDefaults>, "read">,
  { profileScope, render = renderGameProfileListCard }: Options = {}) {
  if (profileScope && !isScopedBusinessIdentity(profileScope)) throw changed();
  return async (command: Extract<GameProfileCommand, { kind: "list" }>, scope: Scope): Promise<CommandReply | undefined> => {
    const active = () => !scope.isDelegated && !scope.signal.aborted && scope.isCurrent() && (profileScope
      ? String(scope.user) === profileScope.owner && profileScope.current()
      : typeof scope.user === "number" && Number.isSafeInteger(scope.user) && scope.user > 0);
    if (!active()) return;
    const wrap = (message: MessageReply): CommandReply => scope.privateFriend === true ? message : { type: "recallable", seconds: 120, message };
    const check = async () => {
      if (!active()) throw changed();
      await profileScope?.verify();
      if (!active()) throw changed();
      await scope.verifySession?.();
      if (!active()) throw changed();
    };
    const read = async <T>(operation: () => Promise<T>) => { await check(); const result = await operation(); await check(); return result; };
    const owner = String(scope.user);
    try {
      const ids = normalizedIds(await read(() => profiles.listIds(owner)));
      const preferences = await read(() => defaults.read(owner));
      const snapshots: { id: number; roles: ProfileRoleSnapshot }[] = [];
      for (const id of ids) snapshots.push({ id, roles: await read(() => profiles.roleCatalog(owner, id, { ownedOnly: true })) });
      const verifySnapshot = async () => {
        if (JSON.stringify(normalizedIds(await read(() => profiles.listIds(owner)))) !== JSON.stringify(ids) ||
          !sameDefaults(preferences, await read(() => defaults.read(owner)))) throw changed();
        for (const { id, roles } of snapshots) {
          if ((await read(() => profiles.roleCatalog(owner, id, { ownedOnly: true }))).revision !== roles.revision) throw changed();
        }
        await check();
      };
      const model = gameProfileListModel(snapshots, preferences, command.page === undefined
        ? { game: command.game, privateFriend: scope.privateFriend } : { game: command.game, page: command.page, privateFriend: scope.privateFriend });
      if (!model) {
        const first = gameProfileListModel(snapshots, preferences, { game: command.game })!;
        await verifySnapshot();
        return wrap($t("lib.game-profile-list.invalid-page", { pages: first.pages }));
      }
      let reply: MessageReply;
      await check();
      try { const image = await render(model); reply = segment.image(image.png); }
      catch (error) {
        if (!active()) throw error;
        const category = imageRenderFailureCategory(error);
        if (category === "aborted") throw error;
        console.warn($t("lib.game-profile-list.render-fallback-log", { command: "#档案列表", category }));
        reply = gameProfileListText(model);
      }
      await check();
      await verifySnapshot();
      return wrap(reply);
    } catch (error) {
      if (!active()) return;
      return wrap(error instanceof DOMException && error.name === "AbortError" || error instanceof ProfileError && error.code === "missing"
        ? $t("lib.game-profile-list.changed") : $t("lib.game-profile-commands.failed"));
    }
  };
}
