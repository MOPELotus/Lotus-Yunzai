import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import { HoyoRequestError, withHoyoReadRetries } from "@lotus-yunzai/hoyo-client";

import { getOutboundProxyAddress, parseOutboundProxyAddress, proxyFetch } from '@lotus-yunzai/http/outbound-proxy';

export function hoyoTransportForBot(proxyAddress: unknown) {
  let proxy: string | undefined;
  try { proxy = parseOutboundProxyAddress(proxyAddress); } catch {
    console.warn($t("lib.hoyolab-network.text_ca5400b486"));
    return withHoyoReadRetries(async () => { throw new HoyoRequestError("transport", $t("lib.hoyolab-network.text_f9821ec8c5")); });
  }
  return withHoyoReadRetries(proxy && getOutboundProxyAddress() !== proxy ? proxyFetch(fetch, proxy) : fetch);
}
