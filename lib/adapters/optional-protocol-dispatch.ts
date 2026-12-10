import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
import { normalizeGameCommand } from "../command-prefix.ts";
import { sendCommandReply, type CommandRegistry } from "../commands.ts";
import { notifyOwnReply, replyRecallSeconds, type MessageEvent, type MessageReply } from "../messages.ts";
import { isSystemHelpAlias, systemHelpReply } from "../../plugins/system/help-command.ts";
import type { ProtocolIncomingMessage, ProtocolSend, ProtocolReplyPart } from "./optional-protocol.ts";
const text = createTranslator("core", catalog.messages);
const publicModules = new Set(["@lotus-yunzai/weather", "@lotus-yunzai/gacha-expectation", "@lotus-yunzai/general-tools", "@lotus-yunzai/guides"]);

/** Only locally generated media bytes cross this boundary; user paths and URLs are never opened. */
export function optionalProtocolReplyParts(reply: MessageReply): readonly ProtocolReplyPart[] | undefined {
  const output: ProtocolReplyPart[] = [];
  const parts = Array.isArray(reply) ? reply : [reply];
  for (const part of parts) {
    if (typeof part === "string") { if (part) output.push({ type: "text", text: part }); continue; }
    if (part.type === "markdown" || part.type === "keyboard") { output.push(part); continue; }
    const data = "data" in part ? part.data : part;
    if (part.type === "text" && typeof data.text === "string") output.push({ type: "text", text: data.text });
    else if (part.type === "at" && (typeof data.qq === "string" || typeof data.qq === "number")) output.push({ type: "mention", id: String(data.qq) });
    else if ((part.type === "image" || part.type === "record" || part.type === "video") && data.file instanceof Uint8Array) {
      output.push({ type: part.type === "record" ? "audio" : part.type, bytes: data.file,
        name: part.type === "image" ? "image.png" : part.type === "video" ? "video.mp4" : "audio.silk" });
    } else return;
  }
  return output;
}
export interface OptionalProtocolDispatchOptions {
  readonly privateCommands?: (message: ProtocolIncomingMessage, input: string, signal: AbortSignal, send: ProtocolSend) => Promise<boolean>;
}
export function createOptionalProtocolDispatcher(commands: CommandRegistry, accepting: () => boolean,
  options: OptionalProtocolDispatchOptions = {}) {
  return async (message: ProtocolIncomingMessage, signal: AbortSignal,
    send: ProtocolSend): Promise<undefined> => {
    if (signal.aborted || !accepting()) return;
    const input = message.parts.filter(part => part.type === "text").map(part => part.text).join("").trim();
    if (!input) return;
    const reply: MessageEvent["reply"] = async (body, _quote, options) => {
      if (signal.aborted || !accepting()) return false;
      // Existing receipt callbacks require numeric provider IDs and cannot be guessed from an OpenID.
      if (options?.onDelivered || ((options?.onOwnReply || options?.recallMsg) && !send.recall)) return false;
      const parts = optionalProtocolReplyParts(body);
      if (!parts) {
        await send([{ type: "text", text: text("optional-protocol.unsupported-media") }]);
        return false;
      }
      if (!parts.length) return true;
      const receipt = await send(parts);
      if (receipt.status === "unsupported") await send([{ type: "text", text: text("optional-protocol.unsupported-media") }]);
      if (receipt.status === "accepted" && receipt.messageId && send.recall) {
        const recall = async () => {
          const result = await send.recall!(receipt.messageId!);
          return result === "unsupported" ? "rejected" as const : result;
        };
        if (options?.onOwnReply) await notifyOwnReply(options.onOwnReply, recall);
        const seconds = replyRecallSeconds(options?.recallMsg);
        if (seconds) {
          const expire = () => { signal.removeEventListener("abort", abort); if (!signal.aborted) void recall(); };
          const timer = setTimeout(expire, seconds * 1000); timer.unref();
          const abort = () => clearTimeout(timer); signal.addEventListener("abort", abort, { once: true });
        }
      }
      return receipt.status === "accepted";
    };
    if (isSystemHelpAlias(input)) { await reply(systemHelpReply()); return; }
    if (options.privateCommands) {
      try { if (await options.privateCommands(message, input, signal, send)) return; }
      catch { if (!signal.aborted) await reply(text("optional-protocol.dispatch-failed")); return; }
    }
    const event = normalizeGameCommand({
      msg: input, raw_message: input, message: input,
      post_type: "message", message_type: message.conversation.kind === "group" || message.conversation.kind === "channel" ? "group" : "private",
      isGroup: message.conversation.kind === "group" || message.conversation.kind === "channel", isPrivate: message.conversation.kind === "private",
      isMaster: false, reply,
    });
    const allowed = (names: readonly string[]) => publicModules.has(names[0] ?? "") && accepting() && !signal.aborted;
    try {
      const result = await commands.dispatch(event.msg, { ...event, calculationSignal: signal }, allowed) ??
        await commands.dispatchFallback(event, allowed, () => false, event.msg);
      if (result !== undefined) await sendCommandReply(event, result);
      else if (/^[#*&＆/%]|^(?:登录|签到|绑定|更新|体力|面板)/u.test(input)) await reply(text("optional-protocol.unsupported-identity"));
    } catch { if (!signal.aborted) await reply(text("optional-protocol.dispatch-failed")); }
  };
}
