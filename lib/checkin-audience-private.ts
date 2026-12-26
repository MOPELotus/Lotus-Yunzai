/** Capability commands remain sensitive before legacy prefix normalization. */
export function isSensitiveCheckinAudienceInput(message: string): boolean {
  return /[#＃井\/](?:\s|\\[nrt])*(?:确认清理凭据|撤销凭据清理)(?:\s|\\[nrt]|$)/u.test(message);
}

/** Used only at storage/logging boundaries, never on the actual private reply. */
export function redactCheckinAudienceCapabilities(message: string, hidden: string): string {
  return message.replace(/([#＃井\/](?:\s|\\[nrt])*(?:确认清理凭据|撤销凭据清理)(?:\s|\\[nrt])+)([^\s"'\\<>]+)/gu,
    (_match, prefix: string) => prefix + hidden);
}
