import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { formatRedeemResult, parseRedeemCommand, RedeemCodeService,
  type RedeemPreviewOptions } from "@lotus-yunzai/hoyo-client/redeem-preview";
import { MAX_PROFILE_ID, ProfileError, profileGames, type Game, type createProfileStore } from "@lotus-yunzai/account";
import type { CommandContext, CommandModule, CommandReply } from "./commands.ts";
import { isManualRedeemCommand, type createManualRedeemCommand } from "./redeem-code-manual.ts";

const settingPattern = /^#(注册|关闭)自动兑换前瞻(?:兑换码|码|（兑换码）|\(兑换码\))?([1-9]\d{0,2})?$/u;
const individualSettingPattern = /^([#*%％&＆])(?:(开启|启用|关闭|禁用)(原神|星铁|崩坏：星穹铁道|绝区零|星布谷地)?|(原神|星铁|崩坏：星穹铁道|绝区零|星布谷地)(开启|启用|关闭|禁用))自动兑换(?:前瞻(?:兑换码|码)?)?(?:\s*(?:档案\s*)?([1-9]\d{0,2}))?$/u;
type RedeemSetting = { readonly id: number; readonly enabled: boolean; readonly game?: Game | "planet" };

function parseSetting(message: string): RedeemSetting | undefined {
  const legacy = settingPattern.exec(message);
  if (legacy) return { id: Number(legacy[2] ?? 1), enabled: legacy[1] === "注册" };
  const match = individualSettingPattern.exec(message);
  if (!match) return;
  const name = match[3] ?? match[4], action = match[2] ?? match[5];
  const game = name === "原神" ? "gs" : name === "星铁" || name === "崩坏：星穹铁道" ? "sr"
    : name === "绝区零" ? "zzz" : name === "星布谷地" ? "planet"
    : match[1] === "*" ? "sr" : match[1] === "%" || match[1] === "％" ? "zzz"
    : match[1] === "&" || match[1] === "＆" ? "planet" : undefined;
  if (!game) return;
  return { id: Number(match[6] ?? 1), game, enabled: action === "开启" || action === "启用" };
}

export function isPreviewRedeemSetting(message: string) {
  return parseSetting(message) !== undefined;
}

interface AutoRedeemCommands {
  readonly profiles: Pick<ReturnType<typeof createProfileStore>, "previewRedeemSettings" | "setPreviewRedeemSettings">;
  readonly signal: AbortSignal;
  readonly canRegister: (context: CommandContext) => boolean;
  readonly hasHistory: () => Promise<boolean>;
}

export function redeemCodeCommands(options: RedeemPreviewOptions = {},
  service = new RedeemCodeService(options), automatic?: AutoRedeemCommands,
  manual?: ReturnType<typeof createManualRedeemCommand>): CommandModule {

  async function replyFor(gameId: string): Promise<CommandReply> {
    const result = await service.query(gameId);
    if (result.status !== "available" || !result.codes.length) return formatRedeemResult(result);

    const [title, ...details] = formatRedeemResult({ ...result, codes: [] }).split("\n").filter(Boolean);
    const codes = result.codes.flatMap(({ code, reward }: { code: string; reward: string }) => reward ? [code, reward] : [code]);
    const manualNote = manual && (gameId === "gs" || gameId === "sr" || gameId === "zzz")
      ? [$t("lib.redeem-code-commands.text_cea4109f97") +
        $t("lib.redeem-code-commands.text_e237bce40f", { "value1": gameId === "sr" ? $t("lib.redeem-code-commands.text_a2927891f0") : gameId === "zzz" ? $t("lib.redeem-code-runner.text_b1110352c9") : "" })] : [];
    return { type: "forward", nodes: [title || $t("lib.redeem-code-commands.text_a9a43c79eb", { "gameName": result.gameName }), ...codes, ...details, ...manualNote] };
  }

  async function configure(setting: RedeemSetting, context: CommandContext, auto: AutoRedeemCommands) {
    const { id, enabled, game } = setting;
    if (id > MAX_PROFILE_ID) return $t("lib.redeem-code-commands.text_3dd62228d2");
    if (!context.privateCredentialSignal || context.isDelegated || context.message_type === "terminal" || !context.user_id ||
        !Number.isSafeInteger(context.user_id) || context.user_id < 1) return $t("lib.redeem-code-commands.text_48d0113bae");
    const qq = String(context.user_id);
    const signal = AbortSignal.any([auto.signal, context.privateCredentialSignal]);
    if (signal.aborted) return;
    try {
      const previous = await auto.profiles.previewRedeemSettings(qq, id);
      if (enabled && !previous.loggedIn) return $t("lib.redeem-code-commands.text_62b08191fe", { "id": id });
      // Registration also authorizes a missing-history recovery, even when an
      // imported profile already has enable:true. Always check enrollment access.
      if (enabled && !auto.canRegister(context)) return $t("lib.redeem-code-commands.text_933a5a70a9");
      const verifyRegistration = async () => {
        signal.throwIfAborted();
        if (enabled && !auto.canRegister(context)) throw new Error($t("lib.redeem-code-commands.text_d465e88b2a"));
      };
      let games: readonly Game[] | undefined = enabled ? profileGames : undefined;
      let planet: boolean | undefined = enabled ? true : undefined;
      let masterEnabled = enabled;
      if (game) {
        games = enabled ? previous.enabled ? [...previous.games] : [] : [...previous.games];
        planet = enabled ? previous.enabled && previous.planet : previous.planet;
        if (game === "planet") planet = enabled;
        else games = enabled ? [...new Set([...games, game])] : games.filter(value => value !== game);
        masterEnabled = enabled || previous.enabled && (games.length > 0 || planet);
      }
      const update = await auto.profiles.setPreviewRedeemSettings(qq, id, previous.revision, masterEnabled,
        games, signal, verifyRegistration, enabled ? { enroll: true, planet } : game ? { planet } : undefined);
      if (signal.aborted) return;
      if (!enabled && !game) return $t("lib.redeem-code-commands.text_27f809d59d", { "id": id });
      const saved = await auto.profiles.previewRedeemSettings(qq, id);
      if (saved.revision !== update.revision) return $t("lib.redeem-code-commands.text_8ddd81a278");
      if (enabled && !saved.allowNewJournal && !await auto.hasHistory().catch(() => false)) {
        return $t("lib.redeem-code-commands.text_eb1aeb8f05", { "id": id });
      }
      if (game) {
        const labels = { gs: $t("lib.redeem-code-commands.game-genshin"), sr: $t("lib.redeem-code-commands.game-starrail"),
          zzz: $t("lib.redeem-code-commands.game-zzz"), planet: $t("lib.redeem-code-commands.game-planet") };
        return $t(enabled ? "lib.redeem-code-commands.game-enabled" : "lib.redeem-code-commands.game-disabled", { id, game: labels[game] });
      }
      return $t("lib.redeem-code-commands.text_f82376cf45", { "id": id });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ProfileError && (error.code === "missing" || error.code === "login-required")) return $t("lib.redeem-code-commands.text_62b08191fe", { "id": id });
      if (error instanceof ProfileError && error.code === "changed") return $t("lib.redeem-code-commands.text_57818c07b1");
      return $t("lib.redeem-code-commands.text_16ff7c4e9c");
    }
  }

  return {
    name: "@lotus-yunzai/redeem-codes",
    commands: {},
    fallback(message, context) {
      if (manual && isManualRedeemCommand(context.normalizedMessage)) return manual(context.normalizedMessage, context);
      const setting = automatic && parseSetting(context.normalizedMessage ?? message);
      if (automatic && setting) return configure(setting, context, automatic);
      const game = parseRedeemCommand(message);
      if (game) return replyFor(game.id);
    },
  };
}
