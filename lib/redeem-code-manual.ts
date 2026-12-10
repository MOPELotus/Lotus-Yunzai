import { isScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";
import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { MAX_PROFILE_ID, ProfileError, type createProfileStore } from "@lotus-yunzai/account";
import { createHoyoClient, HoyoRequestError } from "@lotus-yunzai/hoyo-client";
import { isRedeemCode, openHoYoLabRedemption, previewRedeemIdentity } from "@lotus-yunzai/hoyo-client/redeem-submit";
import { createCredentialExchange } from "../packages/hoyo-client/credentials.ts";
import { createCnRedeemSession, isRedeemLoginRefusal } from "../packages/hoyo-client/redeem-renew.ts";
import type { CommandContext } from "./commands.ts";
import { createManualRedeemLedger, redeemResultText } from "./redeem-code-runner.ts";

const command = /^([#*%％])(?:(原神|星铁|绝区零))?(兑换码使用|cdk-u)(.*)$/iu;
const target = /^(\S+)(?:[ \t]+档案[ \t]*([1-9]\d{0,2}))?$/u;

export function isManualRedeemCommand(input: string) {
  return command.test(input.trim());
}

export function createManualRedeemCommand(
  profiles: Pick<ReturnType<typeof createProfileStore>, "internationalRedeemContext" | "requestSelectedContext" | "accountContext" | "selectedShopRoleUid" | "saveRefreshedCredentials" | "saveRoles" | "credentialRefreshScope">,
  ledgerFile: string, signal: AbortSignal, transport: Parameters<typeof openHoYoLabRedemption>[2],
  options: { readonly profileScope?: GameCommandIdentity } = {},
) {
  const ledger = createManualRedeemLedger(ledgerFile, { current: options.profileScope?.current, signal: options.profileScope ? AbortSignal.any([signal, options.profileScope.signal]) : signal }), domesticClient = createHoyoClient(transport, { profiles, exchange: createCredentialExchange(transport), scope: profiles.credentialRefreshScope, syncRoles: true });
  return async (message: string, context: CommandContext) => {
    const match = command.exec(message.trim());
    if (!match || context.isDelegated || context.message_type === "terminal") return;
    const opaque = context.profileOwner;
    const scoped = opaque !== undefined && isScopedBusinessIdentity(opaque) && opaque.current() &&
      options.profileScope === opaque && profiles === opaque.store;
    if (context.message_type !== "private" || (opaque !== undefined || options.profileScope !== undefined
      ? !scoped : !context.privateCredentialSignal || !context.user_id || !Number.isSafeInteger(context.user_id) || context.user_id < 1)) {
      return $t("lib.redeem-code-manual.text_629260d3d1");
    }
    const active = AbortSignal.any([signal, ...(scoped ? [opaque.signal] : [context.privateCredentialSignal!])]);
    if (active.aborted) return;
    const game = match[2] === "绝区零" || (!match[2] && (match[1] === "%" || match[1] === "％")) ? "zzz"
      : match[2] === "星铁" || (!match[2] && match[1] === "*") ? "sr" : "gs";
    const label = game === "zzz" ? $t("lib.redeem-code-runner.text_b1110352c9") : game === "sr" ? $t("lib.redeem-code-manual.text_a2927891f0") : $t("lib.redeem-code-manual.text_d1597c51ed");
    const usage = $t("lib.redeem-code-manual.text_e7b4074acc", { "value1": game === "zzz" ? $t("lib.redeem-code-runner.text_b1110352c9") : game === "sr" ? $t("lib.redeem-code-manual.text_a2927891f0") : "" });
    const input = target.exec(match[4]?.trim() ?? "");
    const code = input?.[1];
    if (!code || !isRedeemCode(code)) return usage;
    const id = Number(input[2] ?? 1);
    if (id > MAX_PROFILE_ID) return $t("lib.redeem-code-manual.text_3dd62228d2");
    const qq = scoped ? opaque.owner : String(context.user_id);
    let loginTip = $t("lib.redeem-code-commands.text_62b08191fe", { id });
    const missingRole = () => $t("lib.redeem-code-manual.role-missing", { id, label });
    let claim: Awaited<ReturnType<typeof ledger.claim>>;
    let possiblySent = false;
    const redemptionTransport: typeof transport = (url, init) => {
      if (url.pathname.startsWith("/common/apicdkey/api/")) possiblySent = true;
      return transport(url, init);
    };
    try {
      const selected = await profiles.requestSelectedContext(qq, id, game).catch(error => {
        if (error instanceof ProfileError && error.code === "role-missing") return undefined;
        throw error;
      });
      const cnBiz = game === "gs" ? "hk4e_cn" : game === "sr" ? "hkrpg_cn" : "nap_cn";
      const osBiz = game === "gs" ? "hk4e_global" : game === "sr" ? "hkrpg_global" : "nap_global";
      let domestic: Awaited<ReturnType<typeof profiles.accountContext>> | undefined;
      if (!selected?.role.gameBiz.endsWith("_global")) {
        domestic = await profiles.accountContext(qq, id).catch(error => {
          if (!selected && error instanceof ProfileError && error.code === "login-required") return undefined;
          throw error;
        });
      }
      if (domestic) {
        let account = domestic;
        const identity = previewRedeemIdentity(account);
        if (!identity) return loginTip;
        if (selected && selected.revision !== account.revision) return $t("lib.redeem-code-manual.text_3a686f6291");
        const selectedUid = selected?.role.uid ?? await profiles.selectedShopRoleUid(qq, id, game);
        const verify = async (candidate = account) => {
          active.throwIfAborted();
          const current = await profiles.accountContext(qq, id);
          if (current.revision !== candidate.revision || previewRedeemIdentity(current) !== identity) {
            throw new ProfileError("changed", $t("lib.redeem-code-manual.text_8a1edc5158"));
          }
          active.throwIfAborted();
        };
        const bound = await domesticClient.fetchBoundRoles(account, game, active);
        if (previewRedeemIdentity(bound.context) !== identity) return $t("lib.redeem-code-manual.text_3a686f6291");
        account = bound.context;
        const roles = bound.roles.filter(role => role.gameBiz === cnBiz);
        const candidates = selectedUid ? roles.filter(role => role.uid === selectedUid && (!selected?.role.region || role.region === selected.role.region))
          : roles.length === 1 ? roles : roles.filter(role => role.chosen);
        if (candidates.length !== 1) return missingRole();
        const role = candidates[0]!;
        await verify();
        claim = await ledger.claim(identity, game, role, code);
        if (!claim) return $t("lib.redeem-code-manual.text_789ecedc4f");
        const session = createCnRedeemSession(account, game, redemptionTransport, {
          verify,
          async renew(candidate, target, activeSignal) {
            activeSignal?.throwIfAborted();
            const refreshed = await domesticClient.refreshCredentials(candidate);
            activeSignal?.throwIfAborted();
            const current = await profiles.accountContext(qq, id);
            const selected = await profiles.selectedShopRoleUid(qq, id, game);
            if (current.revision !== refreshed.revision || selected && selected !== target.uid) {
              throw new ProfileError("changed", $t("lib.redeem-code-manual.text_8a1edc5158"));
            }
            const freshRoles = await domesticClient.fetchCheckinRoles(current, game, activeSignal);
            if (!freshRoles.some(item => item.uid === target.uid && item.region === target.region && item.gameBiz === cnBiz)) {
              throw new ProfileError("changed", $t("lib.redeem-code-manual.text_8a1edc5158"));
            }
            account = current;
            return current;
          },
          onDiagnostic: diagnostic => {
            const expiredCredential = isRedeemLoginRefusal(diagnostic);
            if (expiredCredential) possiblySent = false;
            console.warn({ event: "manual-redeem-diagnostic", game, diagnostic });
          },
        });
        const result = await session.submit(code, role, active);
        if (result.retryAfterLogin) {
          await claim.release();
          return loginTip;
        }
        if (result.status === "rate-limited") await claim.release();
        else await claim.finish(result.status);
        if (!active.aborted) return $t("lib.redeem-code-manual.domestic-result", { label, id, value3: redeemResultText[result.status] });
        return;
      }
      if (selected && selected.role.gameBiz !== osBiz) return missingRole();
      // Only a selected overseas role or a verified overseas-only account reaches this branch.
      if (selected?.role.gameBiz === osBiz) loginTip = $t("lib.redeem-code-manual.text_71141d994a", { id });
      const source = await profiles.internationalRedeemContext(qq, id, game);
      if (!source) return loginTip;
      loginTip = $t("lib.redeem-code-manual.text_71141d994a", { id });
      if (selected && selected.revision !== source.revision) return $t("lib.redeem-code-manual.text_3a686f6291");
      if (game !== "gs" && !source.activityCookie) return loginTip;
      const verifyProfile = async () => {
        active.throwIfAborted();
        const latest = await profiles.internationalRedeemContext(qq, id, game).catch(() => undefined);
        if (latest?.revision !== source.revision) throw new ProfileError("changed", $t("lib.redeem-code-manual.text_8a1edc5158"));
        active.throwIfAborted();
      };
      const client = await openHoYoLabRedemption(source, game, redemptionTransport, { signal: active, verifyProfile,
        onDiagnostic: diagnostic => console.warn({ event: "manual-redeem-diagnostic", game, diagnostic }) });
      const targetUid = selected?.role.uid ?? source.selectedUid;
      const matched = targetUid ? client.roles.filter(role => role.uid === targetUid && (!selected?.role.region || role.region === selected.role.region)) : [];
      const choices = targetUid ? matched : client.roles.length === 1 ? client.roles : client.roles.filter(role => role.chosen);
      if (choices.length !== 1) return missingRole();
      const role = choices[0]!;
      const result = await client.submit(code, role, async () => {
        claim = await ledger.claim(source.accountId, game, role, code);
        return Boolean(claim);
      });
      if (result === "duplicate") return $t("lib.redeem-code-manual.text_789ecedc4f");
      if (result === "login-expired") {
        await claim?.release().catch(() => undefined);
        return loginTip;
      }
      if (result === "rate-limited") await claim?.release().catch(() => undefined);
      else await claim?.finish(result).catch(() => undefined);
      if (!active.aborted) return $t("lib.redeem-code-manual.text_8b852ebfd3", { "label": label, "id": id, "value3": redeemResultText[result] });
    } catch (error) {
      if (!possiblySent) await claim?.release().catch(() => undefined);
      if (active.aborted) return;
      if (error instanceof ProfileError) {
        if (error.code === "missing" || error.code === "login-required") return loginTip;
        if (error.code === "changed") return $t("lib.redeem-code-manual.text_3a686f6291");
      }
      if (error instanceof HoyoRequestError && error.code === "profile-changed") return $t("lib.redeem-code-manual.text_3a686f6291");
      if (error instanceof HoyoRequestError && (error.retcode === -100 || error.status === 401)) return loginTip;
      return $t("lib.redeem-code-manual.text_b85b62bf4a");
    }
  };
}
