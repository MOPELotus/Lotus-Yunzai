import { parseCustomerServicePayLink } from '../packages/hoyo-client/customer-service-pay-log.ts';
/** Route authorization-bearing links before legacy and unrelated plugin fallbacks. */
export function customerServicePayMessage(message: string) {
  const match = /^(\S+)(?:\s+(?:档案|profile)\s*\d{1,3})?$/iu.exec(message.trim());
  const authorization = match && parseCustomerServicePayLink(match[1]!);
  return authorization ? { game: authorization.game, message } : undefined;
}
