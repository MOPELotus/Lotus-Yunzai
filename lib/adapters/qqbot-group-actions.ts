import { randomBytes } from "node:crypto";
import { protocolBusinessSession, type ProtocolBusinessContext } from "../protocol-business-session.ts";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../scoped-business-identity.ts";
import { protocolConversationKey, type ProtocolIncomingMessage } from "./optional-protocol.ts";
import type { QqBotScopeOperation, QqBotScopeOperationResult } from "../../adapters/qqbot/index.ts";

export interface QqBotGroupActionContext extends ProtocolBusinessContext { readonly isDelegated?: boolean }
export interface QqBotGroupActionsOptions {
  readonly signal: AbortSignal;
  readonly operation: (message: ProtocolIncomingMessage, operation: QqBotScopeOperation, signal: AbortSignal) => Promise<QqBotScopeOperationResult>;
  readonly clock?: () => number;
}
type Command = { readonly kind: "info" | "member" | "mutes" | "requests" | "blacklist" | "channels" | "roles" | "pins" | "channel-info" | "bot-info"; readonly next?: boolean }
  | { readonly kind: "mute"; readonly seconds: number }
  | { readonly kind: "remove" | "remove-black" | "black-add" | "black-del"; readonly index?: number }
  | { readonly kind: "release-all" }
  | { readonly kind: "rename-channel"; readonly name: string }
  | { readonly kind: "whole-mute"; readonly enabled: boolean }
  | { readonly kind: "admin"; readonly enabled: boolean }
  | { readonly kind: "pin" | "unpin" | "announce" | "remove-announce"; readonly all?: boolean }
  | { readonly kind: "approve" | "decline"; readonly index: number; readonly reason?: string }
  | { readonly kind: "confirm" | "cancel"; readonly token: string }
  | { readonly kind: "unsupported"; readonly label: string }
  | { readonly kind: "invalid"; readonly message: string };
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value);
async function command(input: string): Promise<Command | undefined> {
  const text = input.trim();
  if (/^#(?:群信息|本群信息)$/u.test(text)) return { kind: "info" };
  if (text === "#频道信息" || text === "#子频道信息") return { kind: "channel-info" };
  if (text === "#机器人频道身份") return { kind: "bot-info" };
  const rename=/^#(?:改子频道名|改群(?:昵称?|名(?!片)(?:称|字)?))\s*([\s\S]*)$/u.exec(text);
  if(rename)return rename[1]?.trim()&&rename[1].trim().length<=128&&!/[\p{Cc}\p{Cf}]/u.test(rename[1])?{kind:"rename-channel",name:rename[1].trim()}:{kind:"invalid",message:"请输入有效的新名称，最长 128 个字符。"};
  if (/^#(?:子频道列表|频道列表)$/u.test(text)) return { kind: "channels" };
  if (/^#(?:频道角色列表|群角色列表)$/u.test(text)) return { kind: "roles" };
  if (/^#(?:精华列表|置顶列表)$/u.test(text)) return { kind: "pins" };
  const whole = /^#全[体员](禁言|解禁)$/u.exec(text); if (whole) return { kind: "whole-mute", enabled: whole[1] === "禁言" };
  const admin = /^#(设置|取消)管理$/u.exec(text); if (admin) return { kind: "admin", enabled: admin[1] === "设置" };
  if (/^#(?:加精|设精)$/u.test(text)) return { kind: "pin" };
  if (text === "#移精") return { kind: "unpin" };
  if (text === "#清空精华") return { kind: "unpin", all: true };
  if (text === "#设公告") return { kind: "announce" };
  if (text === "#撤公告") return { kind: "remove-announce" };
  if (text === "#清空群公告") return { kind: "remove-announce", all: true };
  if (/^#(?:群成员信息|成员信息)$/u.test(text)) return { kind: "member" };
  const muted=/^#(?:(?:获取|查看)?禁言列表)(?:\s+(下一页))?$/u.exec(text);if(muted)return {kind:"mutes",next:!!muted[1]};
  if(text==="#解除全部禁言")return {kind:"release-all"};
  const list = /^#(?:查看)?(入群申请|平台群管黑名单|平台群黑名单)(?:\s+(下一页))?$/u.exec(text);
  if (list) return { kind: list[1] === "入群申请" ? "requests" : "blacklist", next: !!list[2] };
  const confirmation = /^#(确认|取消)群操作\s+([a-f0-9]{12})$/u.exec(text);
  if (confirmation) return { kind: confirmation[1] === "确认" ? "confirm" : "cancel", token: confirmation[2]! };
  if (/^#踢(黑)?$/u.test(text)) return { kind: text === "#踢黑" ? "remove-black" : "remove" };
  const black = /^#平台群管(加|删)黑(?:名单)?(?:\s+([1-9]\d{0,2}))?$/u.exec(text);
  if (black) return { kind: black[1] === "加" ? "black-add" : "black-del", index: black[2] ? Number(black[2]) : undefined };
  const mute = /^#(禁言|解禁)(?:\s+([\d零一壹二两三四五六七八九十百千万亿]+)(?:\s*(秒|分钟?|小时|天))?)?$/u.exec(text);
  if (mute) {
    if (mute[1] === "解禁") return mute[2] ? { kind: "invalid", message: "解禁指令不接受时长。" } : { kind: "mute", seconds: 0 };
    let parser: typeof import("../../plugins/group/group-mute.ts")["parseGroupMuteDuration"];
    try { parser = (await import("../../plugins/group/group-mute.ts")).parseGroupMuteDuration; }
    catch { return { kind: "invalid", message: "当前未安装群管理时长解析模块，未提交禁言操作。" }; }
    const seconds = parser((mute[2] ?? "") + (mute[3] ?? "")) ?? NaN;
    return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 30 * 86400
      ? { kind: "mute", seconds } : { kind: "invalid", message: "禁言时长无效，最长 30 天。" };
  }
  const review = /^#(同意|拒绝)入群\s+([1-9]\d{0,2})(?:\s+([^\r\n]{1,200}))?$/u.exec(text);
  if (review) return { kind: review[1] === "同意" ? "approve" : "decline", index: Number(review[2]), reason: review[3] };
  if (/^#(?:全[体员](?:禁言|解禁)|改群(?:名|昵称)|(?:设置|取消)管理|(?:同意|拒绝)(?:全部)?群邀请|群管(?:加|删)白|(?:开启|关闭)白名单自动解禁|踢黑|解除全部禁言|(?:加|设|移)精)/u.test(text)) return { kind: "unsupported", label: "此项群操作" };
}
interface Pending {
  readonly owner: ScopedBusinessIdentity; readonly token: string; readonly expires: number; readonly originalMessageId: string;
  readonly command: Command; readonly targets: readonly string[]; readonly label: string;
  readonly request?: { readonly memberId: string; readonly requestId: string; readonly cursor?: string };
  readonly quotedMessageId?: string;
}
interface Page { readonly expires: number; readonly cursor?: string; readonly next?: string; readonly rows: readonly Record<string, unknown>[] }
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const display = (value: unknown, limit = 80) => typeof value === "string" ? [...value.replace(/[\p{Cc}\p{Cf}]/gu," ")].slice(0,limit).join("") : "未知";
const roleName = (value: unknown) => value === "owner" ? "群主" : value === "admin" ? "管理员" : value === "member" ? "成员" : "未知";
function failure(result: QqBotScopeOperationResult): string {
  if (result.status === "unknown") return "请求结果未确认，请先查询当前状态；不会自动重发该操作。";
  if (result.status === "unsupported") return "当前连接未启用此项官方能力，或平台尚未向此 Bot 开放。";
  if (result.status === "partial") {
    const data=object(result.data),failed=data?.fail_openids,success=data?.user_ids;
    const detail=Array.isArray(failed)?`失败目标：${failed.filter(id).slice(0,20).join("、")}`:Array.isArray(success)?`已确认目标：${success.filter(id).slice(0,20).join("、")}`:"目标明细未确认";
    return `平台仅确认部分目标完成，${detail}；不会自动重发。`.slice(0,1800);
  }
  if (result.status === "rejected" && result.failure?.reason === "permission") return `平台拒绝操作：Bot 缺少群管理权限或接口白名单${result.failure.code ? `（${result.failure.code}）` : ""}。`;
  if (result.status === "rejected" && result.failure?.reason === "rate-limit") return "平台限制了请求频率，请稍后重新查询状态。";
  return "平台拒绝了本次请求，请检查当前权限和目标状态。";
}
/** Opaque native group actions never enter the numeric QQ moderation store or privilege path. */
export function createQqBotGroupActions(options: QqBotGroupActionsOptions) {
  const lifetime=new AbortController();let closed=false;
  const now = options.clock ?? Date.now, pending = new Map<string, Pending>(), pages = new Map<string, Page>();
  const seen = new Map<string, Promise<string | undefined>>();
  const close = () => { closed=true;lifetime.abort();pending.clear(); pages.clear(); seen.clear(); options.signal.removeEventListener("abort",close); };
  options.signal.addEventListener("abort",close,{once:true});
  const prune = () => { for (const [key,row] of pending) if (row.expires <= now()) pending.delete(key); for (const [key,row] of pages) if (row.expires <= now()) pages.delete(key); };
  async function dispatch(input: string, context: QqBotGroupActionContext): Promise<string | undefined> {
    const parsed = await command(input); if (!parsed) return;
    const message = context.protocolMessage, session = protocolBusinessSession(context);
    if (!message || !session || context.profileOwner && !matchesScopedBusinessIdentity(context.profileOwner,message) || context.isDelegated || closed || options.signal.aborted || !session.current() || message.scope.platform !== "qq") return;
    const guild = message.conversation.transportKind === "guild" && message.conversation.kind === "channel";
    const group = message.conversation.transportKind === "group" && message.conversation.kind === "group";
    if (!guild && !group) return "请在要操作的 QQ 群或 QQ 频道内发送指令；不会根据数字猜测目标群。";
    const key = JSON.stringify([session.key,message.messageId]);
    const existing = seen.get(key); if (existing) return existing;
    const operation = run(parsed,context,message,session,guild); seen.set(key,operation);
    if (seen.size > 2048) seen.delete(seen.keys().next().value!);
    return operation;
  }
  async function run(parsed: Command, context: QqBotGroupActionContext, message: ProtocolIncomingMessage,
    session: NonNullable<ReturnType<typeof protocolBusinessSession>>, guild: boolean): Promise<string | undefined> {
    prune();
    const owner = context.profileOwner;
    const signal = AbortSignal.any([options.signal,lifetime.signal,session.signal]);
    const active = () => !signal.aborted && session.current() && message.actor === session.actor && protocolConversationKey(message) === session.conversationKey && (!context.profileOwner || matchesScopedBusinessIdentity(context.profileOwner,message));
    const call = async (op: QqBotScopeOperation): Promise<QqBotScopeOperationResult> => {
      if (!active()) return { status: "rejected" };
      try { await session.verify(); const result = await options.operation(message,op,signal); return active() ? result : { status: "unknown" }; }
      catch { return { status: "unknown" }; }
    };
    const authorized = async (): Promise<string | undefined> => {
      const owner = context.profileOwner;
      if (!owner || !isScopedBusinessIdentity(owner) || !owner.current() || !owner.allows("host-maintenance")) return "此群操作需要当前会话的明确管理授权，QQ 主人号或消息自带权限标记不会代替授权。";
      const member = await call({type:guild?"guild.member":"group.member",memberId:message.actor});
      if (member.status !== "ok") return failure(member);
      const data = object(member.data), roles = data?.roles;
      const allowed = guild ? Array.isArray(roles) && roles.some(role => role === "2" || role === "4") : data?.member_role === "admin" || data?.member_role === "owner";
      if (!active() || !owner.current() || !owner.allows("host-maintenance") || !allowed) return "已核对当前平台成员身份：只有本群群主或管理员可以执行此项群管理操作。";
      if (!guild) { const bot=await call({type:"group.bot-state"});if(bot.status!=="ok")return failure(bot);const role=object(bot.data)?.member_role;if(role!=="admin"&&role!=="owner")return "平台显示 Bot 当前不是本群管理员，未执行群管理操作。"; }
      else { const self=await call({type:"guild.self"});if(self.status!=="ok")return failure(self);const botId=object(self.data)?.id;if(!id(botId))return "平台机器人身份无法识别，未执行群管理操作。";const bot=await call({type:"guild.member",memberId:botId});if(bot.status!=="ok")return failure(bot);const roles=object(bot.data)?.roles;if(!Array.isArray(roles)||!roles.some(role=>role==="2"||role==="4"))return "平台显示 Bot 当前不是频道管理员，未执行群管理操作。"; }
      return active() ? undefined : "当前会话已结束。";
    };
    if (parsed.kind === "invalid") return parsed.message;
    if (parsed.kind === "unsupported") return `${parsed.label}暂无可直接使用的当前场景官方接口合同，未模拟执行。`;
    const mentions = [...new Set(message.parts.filter(part => part.type === "mention").map(part => part.id))];
    if (mentions.some(value => !id(value)) || mentions.length > 20) return "一次最多选择 20 位真实提及的成员。";
    if (parsed.kind === "cancel") {
      const row = pending.get(session.key);
      if (!row || row.owner.authRevision !== owner?.authRevision || row.owner.owner !== owner?.owner || !row.owner.current() || row.token !== parsed.token) return "该确认编号已失效，或不属于当前账号与会话。";
      pending.delete(session.key); return "已取消本次群操作。";
    }
    if (parsed.kind === "confirm") {
      const row = pending.get(session.key);
      if (!row || row.owner.authRevision !== owner?.authRevision || row.owner.owner !== owner?.owner || !row.owner.current() || row.token !== parsed.token || row.expires <= now() || row.originalMessageId === message.messageId) return "该确认编号已失效，或不属于当前账号与会话。";
      pending.delete(session.key); // Consume before any await: reconnects and duplicate messages cannot repeat the write.
      const denied = await authorized(); if (denied) return denied;
      if (row.request) {
        const latest = await call({type:"group.join-requests",limit:10,...(row.request.cursor ? {cursor:row.request.cursor} : {})});
        if (latest.status !== "ok") return failure(latest);
        const list = object(latest.data)?.list;
        if (!Array.isArray(list) || !list.some(item => { const value=object(item);return value?.member_openid===row.request!.memberId && value.join_request_id===row.request!.requestId; })) return "该申请已变化或不在当前申请页中，请重新查询入群申请。";
      }
      const actions = await build(row.command,row.targets,row.quotedMessageId,row.request);
      if (typeof actions === "string") return actions;
      let done=0;
      for (const op of actions) {
        const authority = await authorized(); if (authority) return `已确认 ${done}/${actions.length} 项。${authority}`;
        if (!active()) return `已确认 ${done}/${actions.length} 项；会话已结束，其余未执行。`;
        const result = await call(op);
        if (result.status !== "ok") return `已确认 ${done}/${actions.length} 项。${failure(result)}`;
        done++;
      }
      return `平台已确认：${row.label}。`;
    }
    if(parsed.kind === "channel-info" || parsed.kind === "bot-info") {
      if(!guild)return "这项能力属于 QQ 频道接口，不能用于普通 QQ 群。";
      const result=await call({type:parsed.kind==="channel-info"?"guild.channel-info":"guild.self"});if(result.status!=="ok")return failure(result);const data=object(result.data);
      return parsed.kind==="channel-info"?`当前子频道：${display(data?.name)}\n子频道 ID：${message.conversation.id}\n所属频道 ID：${message.conversation.parentId}`:`机器人：${display(data?.username)}\n用户 ID：${display(data?.id,128)}`;
    }
    if (parsed.kind === "info") {
      const result = await call({type:guild?"guild.info":"group.info"}); if (result.status !== "ok") return failure(result);
      const data=object(result.data);return guild ? `频道：${display(data?.name)}\n频道 ID：${message.conversation.parentId}\n成员数：${data?.member_count ?? "未知"}` : `群名：${display(data?.group_name)}\n群 OpenID：${message.conversation.id}\n成员数：${data?.group_member_num ?? "未知"}`;
    }
    if (parsed.kind === "member") {
      const targets=mentions.length ? mentions : [message.actor],rows:string[]=[];
      for (const memberId of targets) { const result=await call({type:guild?"guild.member":"group.member",memberId});if(result.status!=="ok")return failure(result);const data=object(result.data),user=object(data?.user);rows.push(`${display(guild?user?.username:data?.username)} · ${memberId}\n${guild?`角色：${Array.isArray(data?.roles)?data.roles.join("、"):"未知"}`:`身份：${roleName(data?.member_role)}`}`); }
      return rows.join("\n\n").slice(0,1900);
    }
    const denied=await authorized();if(denied)return denied;
    if (["channels","roles","pins"].includes(parsed.kind)) {
      if(!guild)return "这项能力属于 QQ 频道接口，不能用于普通 QQ 群。";
      const kind=parsed.kind as "channels"|"roles"|"pins",result=await call({type:`guild.${kind}`});if(result.status!=="ok")return failure(result);
      const data=object(result.data),rows=kind==="channels"?result.data:kind==="roles"?data?.roles:data?.message_ids;
      return Array.isArray(rows)?rows.slice(0,20).map((value,index)=>{const row=object(value);return `${index+1}、${row?`${display(row.name)} · ${display(row.id,128)}`:display(value,128)}`;}).join("\n")||"当前列表为空。":"平台返回的列表无法识别。";
    }
    if(parsed.kind==="requests"||parsed.kind==="blacklist"||parsed.kind==="mutes") {
      if(guild)return "当前频道合同未提供此类申请、群黑名单或禁言成员列表。";
      const pageKey=JSON.stringify([session.key,parsed.kind]),before=pages.get(pageKey);
      if(parsed.next&&(!before?.next||before.expires<=now()))return "没有已确认的下一页，请重新查询列表。";
      const cursor=parsed.next?before!.next:undefined;
      const result=await call(parsed.kind==="mutes"?{type:"group.mute-status"}:{type:parsed.kind==="requests"?"group.join-requests":"group.blacklist",limit:10,...(cursor?{cursor}:{})});
      if(result.status!=="ok")return failure(result);const data=object(result.data),raw=parsed.kind==="requests"?data?.list:parsed.kind==="blacklist"?data?.users:data?.members;
      if(!Array.isArray(raw))return "平台返回的列表无法识别。";const rows=raw.filter((row):row is Record<string,unknown>=>!!object(row));
      const offset=parsed.kind==="mutes"&&cursor?Number(cursor):0;
      const visible=parsed.kind==="mutes"?rows.slice(offset,offset+10):rows;
      const next=parsed.kind==="mutes"?(offset+10<rows.length?String(offset+10):undefined):typeof data?.next_cursor==="string"&&data.next_cursor?data.next_cursor:undefined;
      pages.set(pageKey,{expires:now()+120_000,cursor,next,rows:visible});if(pages.size>1024)pages.delete(pages.keys().next().value!);
      const title=parsed.kind==="requests"?"当前页入群申请":parsed.kind==="blacklist"?"当前页群黑名单":"当前禁言成员";
      return `${title}：${rows.length}\n${visible.slice(0,10).map((row,index)=>`${index+1}、${display(row.username)} · ${row.member_openid}${parsed.kind==="mutes"?` · 至 ${display(row.mute_expire_at)}`:""}`).join("\n")}${parsed.kind!=="mutes"&&rows.length>10?`\n本次仅展示前 10 条，共 ${rows.length} 条。`:""}${next?`\n发送 #${parsed.kind==="requests"?"入群申请":parsed.kind==="mutes"?"禁言列表":"平台群管黑名单"} 下一页 继续查看。`:""}${parsed.kind==="requests"&&rows.length?"\n用 #同意入群 序号 或 #拒绝入群 序号 [原因] 发起确认。":""}${parsed.kind==="blacklist"&&rows.length?"\n用 #平台群管删黑 序号 发起确认。":""}`.slice(0,1900);
    }
    let targets=mentions,request:Pending["request"];
    if(parsed.kind==="release-all") {
      if(guild)return "QQ 频道当前没有禁言成员枚举合同，无法安全解除所有成员的个人禁言；#全体解禁只解除频道全体禁言规则。";
      const result=await call({type:"group.mute-status"});if(result.status!=="ok")return failure(result);const members=object(result.data)?.members;
      if(!Array.isArray(members))return "平台禁言状态无法识别，未提交操作。";targets=[...new Set(members.map(value=>object(value)?.member_openid).filter(id))];if(!targets.length)return "当前没有可解除禁言的成员。";
    }
    if(parsed.kind==="approve"||parsed.kind==="decline") {
      if(guild)return "QQ 频道当前没有对应的入群申请审核合同。";
      if(parsed.kind==="approve"&&parsed.reason)return "同意申请时不接受拒绝原因。";
      const page=pages.get(JSON.stringify([session.key,"requests"])),selected=page?.rows[parsed.index-1];
      if(!selected||page!.expires<=now()||!id(selected.member_openid)||!(typeof selected.join_request_id==="string"&&selected.join_request_id.length>0&&selected.join_request_id.length<=4096&&!/[\p{Cc}\p{Cf}]/u.test(selected.join_request_id)))return "请先查询 #入群申请，并使用当前页的有效序号。";
      request={memberId:selected.member_openid,requestId:selected.join_request_id,cursor:page!.cursor};targets=[request.memberId];
    } else if(parsed.kind==="black-del"&&parsed.index!==undefined) {
      if(mentions.length)return "序号与提及不能混用。";const page=pages.get(JSON.stringify([session.key,"blacklist"])),selected=page?.rows[parsed.index-1];
      if(!selected||page!.expires<=now()||!id(selected.member_openid))return "请先查询 #平台群管黑名单，再使用当前页的有效序号。";targets=[selected.member_openid];
    } else if(parsed.kind==="black-add"&&parsed.index!==undefined)return "加入黑名单请选择真实提及的成员，数字不会被当作 QQ 号。";
    const quotedMessageId=message.replyTo,actions=await build(parsed,targets,quotedMessageId,request);if(typeof actions==="string")return actions;
    const label=parsed.kind==="release-all"?`解除已查询到的 ${targets.length} 位成员禁言`:parsed.kind==="rename-channel"?`将当前子频道改名为「${parsed.name}」（不修改整个频道服务器名称）`:parsed.kind==="mute"?`${parsed.seconds?`禁言 ${parsed.seconds} 秒`:"解除禁言"}（${targets.length} 位成员）`:parsed.kind==="remove"?`移出 ${targets.length} 位成员（不拉黑、不删除历史）`:parsed.kind==="remove-black"?`移出并拉黑 ${targets.length} 位成员（不删除历史）`:parsed.kind==="approve"?"同意所选入群申请":parsed.kind==="decline"?"拒绝所选入群申请":parsed.kind==="black-add"?`拉黑 ${targets.length} 位成员`:parsed.kind==="black-del"?`移出黑名单 ${targets.length} 位成员`:parsed.kind==="whole-mute"?`${parsed.enabled?"开启频道全体禁言（24 小时）":"关闭频道全体禁言"}`:parsed.kind==="admin"?`${parsed.enabled?"设置":"取消"} ${targets.length} 位频道管理员`:parsed.kind==="pin"?"置顶引用消息":parsed.kind==="unpin"?"取消消息置顶":parsed.kind==="announce"?"设置引用消息为频道公告":"撤销频道公告";
    if(pending.size>=1024&&!pending.has(session.key))return "待确认操作过多，请稍后重试。";
    const token=randomBytes(6).toString("hex");pending.set(session.key,{owner:owner!,token,expires:now()+120_000,originalMessageId:message.messageId,command:parsed,targets:[...targets],label,request,quotedMessageId});
    return `待确认：${label}。${targets.length?`\n目标：${targets.slice(0,10).map(value=>display(value,64)).join("、")}${targets.length>10?`（另有 ${targets.length-10} 位）`:""}`:""}\n目标仅限当前${guild?"频道":"群聊"}，有效期 2 分钟。\n发送 #确认群操作 ${token} 执行，或 #取消群操作 ${token} 取消。`;

    async function build(action:Command,targets:readonly string[],quoted?:string,request?:Pending["request"]):Promise<readonly QqBotScopeOperation[]|string> {
      if(action.kind==="release-all") {
        const result=await call({type:"group.mute-status"});if(result.status!=="ok")return failure(result);const members=object(result.data)?.members;if(!Array.isArray(members))return "平台禁言状态无法识别，未提交操作。";
        const current=new Set(members.map(value=>object(value)?.member_openid).filter(id)),remaining=targets.filter(value=>current.has(value));
        if(!remaining.length)return "所选成员当前已经全部解禁，未重复提交。";
        const operations:QqBotScopeOperation[]=[];for(let index=0;index<remaining.length;index+=20)operations.push({type:"group.mute-members",members:remaining.slice(index,index+20).map(memberId=>({op:"del",memberId}))});return operations;
      }
      if(action.kind==="rename-channel")return guild?[{type:"guild.rename-channel",name:action.name}]:"普通 QQ 群当前没有群名称修改的官方接口合同；子频道名称接口不能代替群改名。";
      if(["mute","remove","remove-black","black-add","black-del","admin"].includes(action.kind)&&!targets.length)return "请真实提及要操作的成员，数字不会被当作 QQ 号。";
      if(["remove","remove-black","black-add","admin"].includes(action.kind)&&targets.includes(message.actor))return "此操作不能以发起者本人作为目标。";
      if(action.kind==="mute") {
        if(guild)return targets.length===1?[{type:"guild.mute-member",memberId:targets[0]!,seconds:action.seconds}]:[{type:"guild.mute-members",memberIds:targets,seconds:action.seconds}];
        const current=await call({type:"group.mute-status"});if(current.status!=="ok")return failure(current);
        const muted=object(current.data)?.members;if(!Array.isArray(muted))return "平台禁言状态无法识别，未提交操作。";
        for(const memberId of targets){const target=await call({type:"group.member",memberId});if(target.status!=="ok")return failure(target);if(object(target.data)?.member_role!=="member")return "普通 QQ 群接口仅允许对普通成员设置禁言，未向群主或管理员提交操作。";}
        return [{type:"group.mute-members",members:targets.map(memberId=>({op:action.seconds?(muted.some(row=>object(row)?.member_openid===memberId)?"update":"add"):"del",memberId,...(action.seconds?{expiresAt:new Date(now()+action.seconds*1000).toISOString()}:{})}))}];
      }
      if(action.kind==="remove"||action.kind==="remove-black")return guild?targets.map(memberId=>({type:"guild.remove-member",memberId,...(action.kind==="remove-black"?{blacklist:true}:{})})):[{type:"group.remove-members",members:targets},...(action.kind==="remove-black"?[{type:"group.set-blacklist" as const,action:"add" as const,members:targets}]:[])];
      if(action.kind==="black-add"||action.kind==="black-del")return guild?"频道当前没有独立的群黑名单增删合同。":[{type:"group.set-blacklist",action:action.kind==="black-add"?"add":"del",members:targets}];
      if(action.kind==="approve"||action.kind==="decline")return request?[{type:"group.approve-join",memberId:request.memberId,requestId:request.requestId,action:action.kind==="approve"?"approve":"decline",...(action.kind==="decline"&&action.reason?{reason:action.reason}:{})}]:"请重新选择已查询的申请。";
      if(action.kind==="whole-mute")return guild?[{type:"guild.mute-all",seconds:action.enabled?86400:0}]:"普通 QQ 群当前只有全员禁言状态的读取合同，没有全员禁言写入接口；未模拟执行。";
      if(action.kind==="admin")return guild?targets.map(memberId=>({type:"guild.set-member-role",memberId,roleId:"2",enabled:action.enabled})):"普通 QQ 群当前没有设置管理员的官方接口合同。";
      if(action.kind==="pin"||action.kind==="unpin"||action.kind==="announce"||action.kind==="remove-announce") {
        if(!guild)return "普通 QQ 群当前没有对应的精华或群公告官方接口合同。";
        if(!action.all&&!id(quoted))return "请引用当前频道中要操作的消息后发送指令。";
        if(action.kind==="pin"||action.kind==="announce")return [{type:action.kind==="pin"?"guild.pin":"guild.announce",messageId:quoted!}];
        return [action.all?{type:action.kind==="unpin"?"guild.unpin":"guild.remove-announce",all:true}:{type:action.kind==="unpin"?"guild.unpin":"guild.remove-announce",messageId:quoted!}];
      }
      return "该指令没有匹配到可执行的官方群操作。";
    }
  }
  return {dispatch,close};
}
