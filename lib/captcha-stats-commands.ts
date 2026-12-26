import { MAX_PROFILE_ID } from "@lotus-yunzai/account";
import { createTranslator } from "../packages/i18n/index.ts";
import catalog from "../i18n/zh-CN.json";
import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";
import type { CommandModule } from "./commands.ts";
import type { createCaptchaStatistics, CaptchaStatisticsGame, CaptchaStatisticsPeriod } from "./captcha-stats.ts";
const $t = createTranslator("core", catalog.messages);
const prefix = /^#过码统计(?:\s|$)/u;
const command = /^#过码统计(?:\s+(今日|本月))?(?:\s+(全部|原神|星铁|绝区零|星布谷地|社区|未分类))?(?:\s+档案\s*([1-9]\d{0,2}))?$/u;
const games: Readonly<Record<string, CaptchaStatisticsGame>> = { 原神: "gs", 星铁: "sr", 绝区零: "zzz", 星布谷地: "planet", 社区: "bbs", 未分类: "unknown" };
const labelKeys: Readonly<Record<CaptchaStatisticsGame, string>> = { gs: "genshin", sr: "starrail", zzz: "zzz", planet: "planet", bbs: "bbs", unknown: "unknown" };

export function captchaStatisticsCommands(statistics: Pick<ReturnType<typeof createCaptchaStatistics>, "query">,
  options: { readonly profileScope?: GameCommandIdentity; readonly signal?: AbortSignal } = {}): CommandModule {
  return { name: "@lotus-yunzai/captcha-statistics", commands: {}, async fallback(message, context) {
    const normalized = context.normalizedMessage ?? message;
    if (!prefix.test(normalized)) return;
    if (context.isDelegated || context.message_type === "terminal") return;
    const identity = context.profileOwner;
    const scoped = identity !== undefined && isScopedBusinessIdentity(identity) && identity.current() && options.profileScope === identity;
    if (context.message_type !== "private" || (identity !== undefined || options.profileScope !== undefined ? !scoped
      : !context.privateCredentialSignal || !context.user_id || !Number.isSafeInteger(context.user_id) || context.user_id < 1)) return $t("lib.host-candidates.captcha-stats-private");
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), scoped ? identity.signal : context.privateCredentialSignal!]);
    if (signal.aborted) return;
    const match = command.exec(normalized.trim());
    if (!match) return $t("lib.host-candidates.captcha-stats-usage");
    const period: CaptchaStatisticsPeriod = match[1] === "本月" ? "month" : "today", profileId = Number(match[3] ?? 1);
    if (profileId > MAX_PROFILE_ID) return $t("lib.host-candidates.captcha-stats-usage");
    const game = match[2] ? games[match[2]] : undefined;
    const gameLabel = (value: CaptchaStatisticsGame) => $t(`lib.host-candidates.captcha-stats-${labelKeys[value]}`);
    try {
      const rows = statistics.query({ owner: scoped ? identity.owner : String(context.user_id), profileId, period, game });
      if (signal.aborted) return;
      const totals = rows.reduce((sum, row) => ({ accepted: sum.accepted + row.accepted, failed: sum.failed + row.failed }), { accepted: 0, failed: 0 });
      return [$t("lib.host-candidates.captcha-stats-heading", { period: $t(`lib.host-candidates.captcha-stats-${period === "today" ? "today" : "month"}`),
        game: game ? gameLabel(game) : $t("lib.host-candidates.captcha-stats-all"), id: profileId }),
        $t("lib.host-candidates.captcha-stats-counts", totals),
        ...(!game ? rows.map(row => $t("lib.host-candidates.captcha-stats-row", { ...row, game: gameLabel(row.game) })) : []),
        $t("lib.host-candidates.captcha-stats-note")].join("\n");
    } catch { if (!signal.aborted) return $t("lib.host-candidates.captcha-stats-error"); }
  } };
}
