import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
import type { MessageEvent } from "./messages.ts";
import { createNicknameTargets, nicknameCancelCommand, nicknameChoiceCommand, validNickname,
  type NicknameTargetResult, type NicknameTargetScope } from "./nickname-target.ts";

const $t = createTextTranslator("core", messageCatalog.messages);

export function isNicknamePanelQuery(command: string) {
  if (/^#星布谷地/u.test(command)) return false;
  const prefix = /^(?:#(原神|星铁|崩铁|绝区零)?|([*＊%％]))\s*/u.exec(command);
  if (!prefix) return false;
  const game = prefix[1] === "星铁" || prefix[1] === "崩铁" || /[*＊]/u.test(prefix[2] ?? "") ? "sr"
    : prefix[1] === "绝区零" || /[%％]/u.test(prefix[2] ?? "") ? "zzz" : "gs";
  const body = command.slice(prefix[0].length).trim();
  if (!body || body.length > 100 || /[\p{Cc}\p{Cf}&＠@#]/u.test(body)) return false;
  // A character-name pattern must never swallow a panel maintenance workflow.
  if (/(?:修改|加载|重载|重新|更新|刷新|保存|删除|清空|清理|重置|切换|绑定|设置|登录|兑换|导入|导出|上传|同步|恢复|修复|重建|开启|启用|关闭|禁用|换)/u
    .test(body.replace(/\s+/gu, ""))) return false;
  const target = /^(.+?)(?:\s*(档案\s*)?([1-9]\d{0,2}))?$/u.exec(body);
  if (!target || Number(target[3] ?? 1) > 255) return false;
  const query = target[1]!.trim(), explicitArchive = !!target[2];
  if (/^(?:面板|面板列表)$/u.test(query)) return !explicitArchive;
  if (game !== "zzz" && /^(?:角色面板|面板角色)(?:列表)?$/u.test(query)) return !explicitArchive;
  if (game !== "zzz" && /^(?:面板)?练度统计$/u.test(query)) return true;
  if (game === "gs" && query === "天赋统计") return true;
  if (game === "zzz" && /^(?:展柜)?练度(?:统计)?$/u.test(query)) return !explicitArchive;
  if (explicitArchive && game !== "gs") return false;
  const character = /^([\p{L}\p{N}·・•_.★ -]+?)面板$/u.exec(query)?.[1]?.trim();
  if (!character || character.length > (game === "gs" ? 24 : game === "sr" ? 28 : 80) || /^[1-9]\d{8,9}/u.test(character)) return false;
  if (game === "sr" && /^(?:展板|备用)/u.test(character)) return false;
  return true;
}

/** A target is a suffix; the leading & game prefix remains available to Planet. */
export function splitNicknameQuery(message: string) {
  if (message.length > 240) return;
  const match = /^(.*?)\s*[&＠@]([^&＠@]*)$/u.exec(message.trim());
  if (!match || !match[1]?.trim()) return;
  return { command: match[1].trim(), name: match[2]!.trim() };
}

export type PreparedNicknameTarget =
  | { readonly kind: "unmatched" }
  | { readonly kind: "aborted" }
  | { readonly kind: "reply"; readonly message: string }
  | { readonly kind: "resolved"; readonly event: MessageEvent; readonly command: string };

/** Host routing helper: use before dispatch and keep the originating actor unchanged. */
export function createNicknameTargetCommands(options: Parameters<typeof createNicknameTargets>[0] & {
  readonly acceptsQuery?: (command: string) => boolean;
}) {
  const targets = createNicknameTargets(options);
  const accepts = options.acceptsQuery ?? isNicknamePanelQuery;
  function scope(event: MessageEvent, connection: AbortSignal | undefined): NicknameTargetScope | undefined {
    if (event.protocolMessage || event.isDelegated || event.message_type !== "group" || !connection ||
        !event.listCurrentGroupMembers || ![event.self_id, event.group_id, event.user_id].every(id =>
          typeof id === "number" && Number.isSafeInteger(id) && id > 0)) return;
    return { adapter: event.adapter ?? "onebot", bot: event.self_id!, group: event.group_id!, actor: event.user_id!,
      connection, readMembers: event.listCurrentGroupMembers };
  }
  function format(result: NicknameTargetResult, event: MessageEvent, name?: string): PreparedNicknameTarget {
    if (result.kind === "aborted") return result;
    if (result.kind === "target") {
      const parts = typeof event.message === "string" ? [] : event.message.filter(part => part.type !== "text" && part.type !== "at");
      return { kind: "resolved", command: result.command, event: { ...event, msg: result.command, raw_message: result.command,
        message: [{ type: "text", text: result.command }, ...parts, { type: "at", qq: result.user }] } };
    }
    if (result.kind === "choices") return { kind: "reply", message: [
      ...result.choices.map((choice, index) => $t("lib.nickname-target.choice-row", { index: index + 1, name: choice.name, id: choice.id })),
      $t("lib.nickname-target.choose", { seconds: result.seconds }),
    ].join("\n") };
    return { kind: "reply", message: $t(`lib.nickname-target.${result.notice}`, { name: name ?? "", max: targets.maxMatches }) };
  }
  return {
    acceptsContinuation(message: string) { return nicknameChoiceCommand.test(message.trim()) || nicknameCancelCommand.test(message.trim()); },
    async prepare(event: MessageEvent, message = event.msg, connection?: AbortSignal,
      allowedQuery?: (command: string) => boolean): Promise<PreparedNicknameTarget> {
      const input = message.trim();
      const continuation = nicknameChoiceCommand.test(input) || nicknameCancelCommand.test(input);
      const query = continuation ? undefined : splitNicknameQuery(input);
      if (!continuation && (!query || !accepts(query.command))) return { kind: "unmatched" };
      const origin = scope(event, connection);
      if (!origin) return { kind: "reply", message: $t("lib.nickname-target.unsupported") };
      if (origin.connection.aborted || options.signal.aborted) return { kind: "aborted" };
      if (continuation) return format((await targets.select(input, origin, allowedQuery))!, event);
      if (allowedQuery && !allowedQuery(query!.command)) {
        targets.discard(origin);
        return { kind: "aborted" };
      }
      if (!validNickname(query!.name)) return { kind: "reply", message: $t("lib.nickname-target.invalid-name") };
      const mentioned = typeof event.message !== "string" && event.message.some(part => part.type === "at" && String(part.qq) !== String(event.self_id));
      if (mentioned) return { kind: "reply", message: $t("lib.nickname-target.conflict") };
      return format(await targets.resolve(query!.command, query!.name, origin), event, query!.name);
    },
    dispose: targets.dispose,
  };
}
