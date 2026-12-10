import type { MessageEvent, ReplyOptions } from "./messages.ts";

/** Select the actual transport receipt without fabricating a numeric provider ID. */
export function replyConfirmationOptions(
  context: Pick<MessageEvent, "protocolMessage">,
  confirmed: () => void | Promise<void>,
  options: Omit<ReplyOptions, "onDelivered" | "onProtocolDelivered"> = {},
): ReplyOptions {
  return context.protocolMessage
    ? { ...options, onProtocolDelivered: async () => { await confirmed(); } }
    : { ...options, onDelivered: async () => { await confirmed(); } };
}
