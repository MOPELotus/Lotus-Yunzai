import { protocolBusinessSession, type ProtocolBusinessContext } from "../protocol-business-session.ts";
import { isScopedBusinessIdentity } from "../scoped-business-identity.ts";
import { matchesQqBotExecuteSession, matchesQqBotDelegatedExecution, type QqBotExecuteSession, type QqBotDelegatedLease } from "./qqbot-execute.ts";

export interface QqBotModulePolicyContext extends ProtocolBusinessContext {
  readonly normalizedMessage?: string;
  readonly msg?: string;
  readonly isDelegated?: boolean;
  readonly protocolExecute?: QqBotExecuteSession;
  readonly protocolDelegation?: QqBotDelegatedLease;
}
export type QqBotModulePolicyKind = "public" | "game-settings" | "host-maintenance" | "platform-capability" | "scoped-factory-only" | "unregistered";
export interface QqBotModuleDecision { readonly allowed: boolean; readonly kind: QqBotModulePolicyKind; readonly reason: string }
/** Reviewed native modules. New modules remain denied until their handlers have been audited. */
export const qqbotPublicBusinessModules = Object.freeze([
  "@lotus-yunzai/weather", "@lotus-yunzai/gacha-expectation", "@lotus-yunzai/general-tools",
  "@lotus-yunzai/atlas", "@lotus-yunzai/guides", "@lotus-yunzai/media", "@lotus-yunzai/meme", "@lotus-yunzai/system", "@lotus-yunzai/notice",
] as const);
const reviewed = new Set<string>(qqbotPublicBusinessModules);
const privateGames = new Set(["@lotus-yunzai/genshin", "@lotus-yunzai/starrail", "@lotus-yunzai/zzz", "@lotus-yunzai/planet"]);
const decision = (allowed: boolean, kind: QqBotModulePolicyKind, reason: string): QqBotModuleDecision => ({allowed,kind,reason});

export function qqbotModuleDecision(names: readonly string[], context: QqBotModulePolicyContext): QqBotModuleDecision {
  const session = protocolBusinessSession(context);
  const delegated = context.isDelegated === true;
  if (!session || !session.current() || delegated && !matchesQqBotDelegatedExecution(context)) return decision(false,"platform-capability","missing-current-protocol-session");
  const module = names[0] ?? "", input = (context.normalizedMessage ?? context.msg ?? "").trim();
  if (privateGames.has(module)) return decision(false,"scoped-factory-only","private-game-factory-required");
  if (module === "@lotus-yunzai/group") return decision(false,"scoped-factory-only","typed-group-action-bridge-required");
  if (module === "@lotus-yunzai/execute") return decision(!delegated && matchesQqBotExecuteSession(context.protocolExecute,context),"platform-capability","verified-opaque-execute-session-required");
  if (!reviewed.has(module)) return decision(false,"unregistered","module-not-reviewed");
  let permission: "game-settings" | "host-maintenance" | undefined;
  if (module === "@lotus-yunzai/atlas" && /^#?(?:检查图鉴更新|(?:强制)?更新图鉴|重置图鉴|全量更新图鉴)(?:\s|$)/u.test(input)) permission="host-maintenance";
  if (module === "@lotus-yunzai/guides") {
    if (/^#?(?:强制)?更新(?:配队|攻略)资源(?:\s|$)/u.test(input)) permission="host-maintenance";
    else if (/^#?(?:原神|星铁|星穹铁道|绝区零)?设置默认攻略/u.test(input)) permission="game-settings";
  }
  if (module === "@lotus-yunzai/notice") {
    if (/^#{0,2}(?:(?:原神|星铁|星穹铁道|绝区零|zzz|崩坏3|崩坏三|崩三|星布谷地|谷地)?(?:开启|关闭|推送).*(?:公告|资讯)|(?:发布|编辑|撤回|推送|广播|执行|添加|删除|清空|设置).*(?:公告|资讯)|.*(?:公告|资讯)(?:推送|订阅))/u.test(input)) permission="host-maintenance";
  }
  if (module === "@lotus-yunzai/media" && /^#?(?:初始化(?:工具|签到)?环境|(?:B站|哔哩|bili|微博|网易云|QQ音乐|酷狗|音乐).*(?:登录|注销|退出|Cookie|cookie)|执行(?:B站|哔哩|bilibili|微博|weibo)任务)/iu.test(input)) permission="host-maintenance";
  if (module === "@lotus-yunzai/media" && /^[#/]\s*(?:注销(?:微博|weibo)服务端登录|(?:网易云|网易)历史日推|历史日推(?:下一页|上一页))(?:\s|$)/iu.test(input)) permission="host-maintenance";
  if (module === "@lotus-yunzai/meme") {
    if (/^#?(?:表情(?:合成)?|meme)(?:插件(?:强制)?更新|(?:强制)?更新(?:资源|列表|缓存)?)/iu.test(input)) permission="host-maintenance";
    else if (/^#?(?:表情(?:合成)?|meme)(?:设置|启用|禁用|开启|关闭)/iu.test(input)) permission="game-settings";
  }
  if (permission) {
    if (delegated) return decision(false,permission,"delegated-management-forbidden");
    const cap=context.profileOwner;
    return decision(!!cap && isScopedBusinessIdentity(cap) && cap.current() && cap.allows(permission),permission,`explicit-${permission}-required`);
  }
  return decision(true,"public",delegated ? "verified-delegated-public-handler-with-native-capability-guards" : "reviewed-public-handler-with-native-capability-guards");
}
export function qqbotModuleAllowed(names: readonly string[], context: QqBotModulePolicyContext): boolean {
  return qqbotModuleDecision(names,context).allowed;
}
