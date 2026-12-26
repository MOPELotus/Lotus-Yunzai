import { createTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
import type { CommandModule } from "./commands.ts";
import { isCheckinCommandOwner } from "./command-permissions.ts";
import { CheckinAudienceError, type CheckinAudienceAccess, type CheckinAudienceScope, type createCheckinAudienceService } from "./checkin-audience.ts";

const text = createTranslator("core", messageCatalog.messages);
const prefix = "lib.checkin-audience-commands.";
const tokenPattern = /^[a-f0-9]{32}$/u;
const scopePattern = /^#设置签到范围\s+(档案|好友|群成员|群成员或好友)(?:\s+([\s\S]+))?$/u;
const auditPattern = /^#凭据体检\s+(本人|[1-9]\d{0,18})(?:\s+(?:档案\s*)?([1-9]\d{0,2}))?$/u;
type Service = ReturnType<typeof createCheckinAudienceService>;
function qq(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function label(scope: CheckinAudienceScope) { return text(`${prefix}scope-${scope.mode}`, { groups: scope.groups?.join("、") ?? "" }); }
function parseScope(message: string): CheckinAudienceScope | undefined {
  const match = scopePattern.exec(message);
  if (!match) return;
  const mode = match[1] === "档案" ? "profiles" : match[1] === "好友" ? "friends" : match[1] === "群成员" ? "groups" : "either";
  if (mode === "profiles" || mode === "friends") return match[2] === undefined ? { mode } : undefined;
  const values = match[2]?.trim().split(/[\s,，、]+/u);
  if (!values?.length || values.length > 20 || values.some(value => !/^[1-9]\d{0,15}$/u.test(value) || !Number.isSafeInteger(Number(value)))) return;
  return { mode, groups: [...new Set(values.map(Number))] };
}
export function checkinAudienceCommands(options: { readonly service: Service; readonly signal: AbortSignal;
  readonly afterScopeChange?: () => Promise<unknown> }): CommandModule {
  const busy = new Set<string>();
  return {
    name: "@lotus-yunzai/checkin-audience", commands: {},
    async fallback(_message, context) {
      const message = context.normalizedMessage;
      if (!/^#(?:签到范围|设置签到范围|凭据体检|确认清理凭据|撤销凭据清理)(?:\s|$)/u.test(message) || options.signal.aborted) return;
      if (context.isDelegated || context.profileOwner !== undefined || !qq(context.user_id) || !qq(context.self_id)) return text(`${prefix}denied`);
      const administrative = message === "#签到范围" || message.startsWith("#设置签到范围");
      if (administrative && !isCheckinCommandOwner(context)) return text(`${prefix}denied`);
      const connection = context.message_type === "private" ? context.privateCredentialSignal : context.groupActivitySignal;
      if (!connection || connection.aborted) return text(`${prefix}private-required`);
      if (!administrative && (context.message_type !== "private" || context.sub_type !== "friend")) return text(`${prefix}private-required`);
      const signal = AbortSignal.any([options.signal, connection]);
      const owner = String(context.user_id);
      const session = JSON.stringify([context.adapter, context.self_id, context.user_id, context.message_type, context.group_id ?? null]);
      const access = (): CheckinAudienceAccess => ({ actor: owner, session,
        administrator: () => isCheckinCommandOwner(context), signal,
        authorized: () => !signal.aborted && !context.isDelegated && (administrative ? isCheckinCommandOwner(context) : true),
      });
      if (busy.has(session)) return text(`${prefix}busy`);
      busy.add(session);
      try {
        if (message === "#签到范围") {
          const scope = await options.service.scope();
          if (signal.aborted) return;
          return isCheckinCommandOwner(context) ? text(`${prefix}scope`, { scope: label(scope) }) : text(`${prefix}denied`);
        }
        if (message.startsWith("#设置签到范围")) {
          const scope = parseScope(message);
          if (!scope) return text(`${prefix}usage`);
          const saved = await options.service.setScope(scope, access());
          if (!signal.aborted) await options.afterScopeChange?.().catch(() => undefined);
          if (!signal.aborted) return text(`${prefix}scope-saved`, { scope: label(saved) });
          return;
        }
        const match = auditPattern.exec(message);
        if (match) {
          const target = match[1] === "本人" ? owner : match[1]!;
          if (target !== owner && !isCheckinCommandOwner(context)) return text(`${prefix}denied`);
          const result = await options.service.audit(target, match[2] === undefined ? undefined : Number(match[2]), access());
          if (signal.aborted) return;
          const rows = [text(`${prefix}audit-title`, { qq: target }), ...result.rows.map(row => text(`${prefix}audit-row`, {
            id: row.profileId, status: text(`${prefix}status-${row.status}`),
          }))];
          rows.push(result.token ? text(`${prefix}audit-confirm`, { count: result.rows.filter(row => row.status === "departed").length, token: result.token })
            : text(`${prefix}audit-empty`));
          return rows.join("\n");
        }
        const mutation = /^#(确认清理凭据|撤销凭据清理)\s+(\S+)$/u.exec(message);
        if (!mutation || !tokenPattern.test(mutation[2]!)) return text(`${prefix}usage`);
        const result = mutation[1] === "确认清理凭据"
          ? await options.service.confirm(mutation[2]!, access()) : await options.service.restore(mutation[2]!, access());
        if (signal.aborted) return;
        const rows = [text(`${prefix}${mutation[1] === "确认清理凭据" ? "cleanup" : "restored"}`, { count: result.count, token: mutation[2]! })];
        if (result.skipped) rows.push(text(`${prefix}partial`, { count: result.skipped }));
        return rows.join("\n");
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof CheckinAudienceError ? error.code : "failed";
        return text(`${prefix}${code === "invalid" || code === "limit" ? "usage" : code}`);
      } finally { busy.delete(session); }
    },
  };
}
