import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { createProfileStore, MAX_PROFILE_ID, ProfileError,
  type ProfileCheckinSettingsChange } from "@lotus-yunzai/account";
import type { CommandContext, CommandModule, CommandReply, MessageFallbackContext } from "./commands.ts";
import { ensureCommonCheckinSubscription, commonCheckinSubscriptionUnavailable, commonCheckinRegistrationHint } from "./common-checkin-subscription.ts";
import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";
import { isCheckinCommandOwner } from "./command-permissions.ts";

const toggle = /^#(启用|开启|关闭|禁用)((?:原神|星铁|崩铁|绝区零|绝|未定事件簿|未定|崩坏3|崩三|崩坏2|崩二|因缘精灵|星布谷地)(?:游戏)?|全部游戏)签到([1-9]\d{0,2})?$/u;
const notifyToggle = /^#(启用|开启|关闭|禁用)签到通知([1-9]\d{0,2})?$/u;
const communityToggle = /^#(启用|开启|关闭|禁用)社区签到([1-9]\d{0,2})?$/u;
const forumToggle = /^#(启用|开启|关闭|禁用)(原神|星铁|崩铁|绝区零|绝|未定事件簿|未定|崩坏3|崩三|崩坏2|崩二|因缘精灵|星布谷地|大别野)(?:社区|米游社)签到([1-9]\d{0,2})?$/u;
const forumFirstToggle = /^#(原神|星铁|崩铁|绝区零|绝|未定事件簿|未定|崩坏3|崩三|崩坏2|崩二|因缘精灵|星布谷地|大别野)(启用|开启|关闭|禁用)(?:社区|米游社)签到([1-9]\d{0,2})?$/u;
const gameFirstToggle = /^#(原神|星铁|崩铁|绝区零|绝|未定事件簿|未定|崩坏3|崩三|崩坏2|崩二|因缘精灵|星布谷地)(启用|开启|关闭|禁用)(游戏)?签到([1-9]\d{0,2})?$/u;
const notifyPrefer = /^#设置通知(私聊|群聊)([1-9]\d{0,2})?$/u;
const bindGroup = /^#(?:绑定|设置|切换)(?:通知群|签到通知群|本群通知)([1-9]\d{0,2})?$/u;
const inheritTime = /^#(?:跟随|继承)(?:全局)?签到时间([1-9]\d{0,2})?$/u;
const randomTime = /^#随机签到时间([1-9]\d{0,2})?$/u;
const fixedTime = /^#(?:固定|设置)签到时间([1-9]\d{0,2})?\s+(\d{1,2}:\d{2})$/u;
type CheckinGame = Extract<ProfileCheckinSettingsChange, { type: "game" }>["game"];
const games = new Map<string, CheckinGame>([
  ["原神", "gs"], ["星铁", "sr"], ["崩铁", "sr"], ["绝区零", "zzz"], ["绝", "zzz"],
  ["未定事件簿", "nxx"], ["未定", "nxx"],
  ["崩坏3", "bh3"], ["崩三", "bh3"], ["崩坏2", "bh2"], ["崩二", "bh2"],
  ["因缘精灵", "hna"], ["星布谷地", "hyg"],
]);
const forums = new Map<string, string>([
  ["原神", "2"], ["星铁", "6"], ["崩铁", "6"], ["绝区零", "8"], ["绝", "8"],
  ["未定事件簿", "4"], ["未定", "4"], ["崩坏3", "1"], ["崩三", "1"],
  ["崩坏2", "3"], ["崩二", "3"], ["因缘精灵", "9"], ["星布谷地", "10"], ["大别野", "5"],
]);

export function checkinSettingsNickname({ sender, user_id: user, message_type, sub_type, isDelegated,
  groupActivitySignal, privateCredentialSignal }: Pick<MessageFallbackContext,
    "sender" | "user_id" | "message_type" | "sub_type" | "isDelegated" | "groupActivitySignal" | "privateCredentialSignal">) {
  if (isDelegated || !sender || !user || (sender.user_id !== user && sender.user_id !== String(user))) return;
  if (message_type === "group" && sub_type === "normal" && groupActivitySignal?.aborted === false) {
    if (typeof sender.card === "string" && sender.card.trim()) return sender.card;
  } else if (message_type !== "private" || sub_type !== "friend" || privateCredentialSignal?.aborted !== false) return;
  if (typeof sender.nickname === "string") return sender.nickname;
}

function isEnabled(action: string) {
  return action === "启用" || action === "开启";
}

function matchSettings(message: string, groupId: number | undefined) {
  function action(id: string | undefined, change: ProfileCheckinSettingsChange) {
    return { id: Number(id || 1), change };
  }
  const notification = notifyToggle.exec(message);
  if (notification) return action(notification[2], { type: "notify-enabled", enabled: isEnabled(notification[1]!) });
  const community = communityToggle.exec(message);
  if (community) return action(community[2], { type: "community", enabled: isEnabled(community[1]!) });
  const forum = forumToggle.exec(message);
  if (forum) return action(forum[3], { type: "community-forum", forum: forums.get(forum[2]!)!, enabled: isEnabled(forum[1]!) });
  const forumFirst = forumFirstToggle.exec(message);
  if (forumFirst) return action(forumFirst[3], { type: "community-forum", forum: forums.get(forumFirst[1]!)!, enabled: isEnabled(forumFirst[2]!) });
  const gameFirst = gameFirstToggle.exec(message);
  if (gameFirst) return action(gameFirst[4], { type: "game", game: games.get(gameFirst[1]!)!, enabled: isEnabled(gameFirst[2]!) });
  const game = toggle.exec(message);
  if (game) {
    const enabled = isEnabled(game[1]!);
    const key = game[2]!;
    if (key === "全部游戏") return action(game[3], { type: "all-games", enabled });
    const code = games.get(key.replace(/游戏$/u, ""));
    if (code) return action(game[3], { type: "game", game: code, enabled });
  }
  const preference = notifyPrefer.exec(message);
  if (preference) return action(preference[2], preference[1] === "群聊"
    ? { type: "notify-preference", prefer: "group", groupId } : { type: "notify-preference", prefer: "private" });
  const binding = bindGroup.exec(message);
  if (binding) return groupId ? action(binding[1], { type: "bind-notify-group", groupId }) : $t("lib.checkin-profile-commands.text_a2dbb88811");
  const inherit = inheritTime.exec(message);
  if (inherit) return action(inherit[1], { type: "schedule", mode: "inherit" });
  const random = randomTime.exec(message);
  if (random) return action(random[1], { type: "schedule", mode: "random" });
  const fixed = fixedTime.exec(message);
  if (fixed) return action(fixed[1], { type: "schedule", mode: "fixed", time: fixed[2]! });
}

export function checkinProfileCommands(directory: string | undefined, signal: AbortSignal, {
  reconcilePlans, viewProfile, profiles:providedProfiles, profileScope,
}: {
  readonly profiles?: ReturnType<typeof createProfileStore>;
  readonly profileScope?: GameCommandIdentity;
  readonly reconcilePlans: () => Promise<void>;
  readonly viewProfile: (profileId: number, context: CommandContext) => CommandReply | Promise<CommandReply>;
}): CommandModule {
  if (profileScope && !isScopedBusinessIdentity(profileScope)) throw new DOMException("profile-scope-invalid", "AbortError");
  if (profileScope) signal = AbortSignal.any([signal,profileScope.signal]);
  const profiles = profileScope?.store ?? providedProfiles ?? createProfileStore(directory);
  return {
    name: "@lotus-yunzai/checkin-profile", commands: {},
    async fallback(_message, context) {
      if (signal.aborted || context.isDelegated) return;
      if (profileScope && (context.profileOwner !== profileScope || !profileScope.current())) return;
      const group = context.group_id;
      const groupId = context.message_type === "group" && group !== undefined && Number.isSafeInteger(group) && group > 0
        ? group : undefined;
      const match = matchSettings(context.normalizedMessage, groupId);
      if (typeof match === "string" || !match) return match;
      const { id, change } = match;
      if (id > MAX_PROFILE_ID) return $t("lib.checkin-profile-commands.text_3dd62228d2");
      if (!profileScope && (context.profileOwner !== undefined || !context.user_id || !Number.isSafeInteger(context.user_id) || context.user_id < 1)) return $t("lib.checkin-profile-commands.text_39246a9f12");
      if (change.type === "schedule" && !profileScope && !isCheckinCommandOwner(context)) return $t("lib.checkin-profile-commands.text_7469e28273");
      if (profileScope && (change.type === "bind-notify-group" || (change.type === "notify-preference" && change.prefer === "group"))) return $t("lib.checkin-profile-commands.text_a2dbb88811");
      const qq = profileScope?.owner ?? String(context.user_id);
      let saved = false;
      try {
        const current = await profiles.checkinSettings(qq, id);
        if (signal.aborted) return;
        const enabling = "enabled" in change && change.enabled === true && change.type !== "notify-enabled";
        if (enabling && !await ensureCommonCheckinSubscription(context)) return commonCheckinSubscriptionUnavailable;
        await profileScope?.verify();
        const result = await profiles.setProfileCheckinSettings(qq, id, current.revision, change, () => checkinSettingsNickname(context));
        saved = true;
        if (profileScope && enabling && !current.enabled && !signal.aborted) await context.reply?.(commonCheckinRegistrationHint);
        if (result.changed && change.type === "schedule") await reconcilePlans();
        if (signal.aborted) return;
        return await viewProfile(id, context);
      } catch (error) {
        if (signal.aborted) return;
        if (saved) return $t("lib.checkin-profile-commands.text_db7e54b3f0", { "id": id });
        if (error instanceof ProfileError) {
          if (error.code === "missing" || error.code === "login-required") return $t("lib.checkin-profile-commands.text_62b08191fe", { "id": id });
          if (error.code === "changed") return $t("lib.checkin-profile-commands.text_3ddebc59b1");
          if (change.type === "schedule" && change.mode === "fixed") return $t("lib.checkin-profile-commands.text_98f25b374f");
        }
        return $t("lib.checkin-profile-commands.text_96e6c87e64");
      }
    },
  };
}
