import type { ProtocolIncomingMessage, ProtocolMessagePart } from "./optional-protocol.ts";
import { createQqBotCdnReader, type QqBotCdnReadOptions } from "./qqbot-cdn-reader.ts";
export { isPublicQqBotCdnAddress as isPublicQqBotAttachmentAddress } from "./qqbot-cdn-reader.ts";
export type QqBotAttachmentReadOptions = QqBotCdnReadOptions;
type Attachment = Extract<ProtocolMessagePart, {type:"image"|"audio"|"video"|"file"}>;
// Provider attachments[].url: tencent-connect/botgo dto/message.go, MessageAttachment.
// Exact CDN hosts observed in QQBot provider payloads; never accept arbitrary pasted URLs.
const hosts = new Set(["multimedia.nt.qq.com.cn", "multimedia.nt.qq.com", "grouptalk.c2c.qq.com",
  "grouppro.grouppro.qq.com", "gchat.qpic.cn", "c2cpicdw.qpic.cn"]);
export function qqBotAttachmentUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.length || value.length > 8192 || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return;
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || !hosts.has(url.hostname) || url.port || url.username || url.password || url.hash) return;
  return url;
}
export function createQqBotAttachmentReader(options: QqBotAttachmentReadOptions = {}) {
  const read=createQqBotCdnReader({url:qqBotAttachmentUrl,maxBytes:16*1024*1024,timeoutMs:20_000,maxRedirects:2},options);
  return async (message: ProtocolIncomingMessage, part: Attachment, signal: AbortSignal): Promise<Uint8Array | undefined> => {
    if(signal.aborted || message.scope.adapter !== "qqbot" || message.scope.platform !== "qq" || !message.parts.includes(part))return;
    return read(part.id,signal);
  };
}
export const readQqBotAttachment = createQqBotAttachmentReader();
