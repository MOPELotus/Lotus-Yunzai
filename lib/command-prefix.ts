import { createTranslator as createTextTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
const $t = createTextTranslator("core", messageCatalog.messages);
import type { MessageEvent } from "./messages.ts";

// The standalone plugin also used sr. Limit its Latin suffixes to commands and panel names.
const starRail = /^(?:[#*]?sr(?=\p{Script=Han}|(?:help|(?:API|api)列表)$|[A-Za-z0-9_-]{1,32}面板)|#?(?:\*|星铁|星轨|穹轨|星穹|崩铁|星穹铁道|崩坏星穹铁道|铁道)+)/u;
const zenless = /^(?:[#/%％]?zzz(?=\p{Script=Han})|\/绝区零|#?(?:%|％|绝区零|绝区)+)/iu;
const originalPicture = /^(?:获取|给我|我要|求|发|发下|发个|发一下)?原图(?:吧|呗)?$/u;
const genshinOrGeneric = /^#(?:原神)?/u;

export function normalizeOriginalPictureCommand(message: string): string {
  const prefix = (starRail.exec(message) ?? zenless.exec(message) ?? genshinOrGeneric.exec(message))?.[0] ?? "";
  return originalPicture.test(message.slice(prefix.length)) ? $t("lib.command-prefix.text_66fed98e1f", { "prefix": prefix }) : message;
}

export function normalizePlanetSymbolCommand(message: string): string {
  const matched = /^[&＆]\s*(.*)$/u.exec(message);
  if (!matched) return message;
  const command = matched[1]!.trim();
  const community = /^(?:社区|米游社|mys)签到([1-9]\d{0,2})?$/iu.exec(command);
  if (community) return '#米游社星布谷地签到' + (community[1] ?? '');
  const setting = /^(启用|开启|关闭|禁用)(游戏)?签到([1-9]\d{0,2})?$/u.exec(command);
  if (setting) return '#' + setting[1] + '星布谷地' + (setting[2] ?? '') + '签到' + (setting[3] ?? '');
  return '#星布谷地' + command;
}

export function normalizeGameCommand(event: MessageEvent): MessageEvent {
  const { msg } = event;
  const game = starRail.test(msg) ? "sr" : zenless.test(msg) ? "zzz" : event.game;
  const planetCommand = normalizePlanetSymbolCommand(msg);
  const command = planetCommand !== msg ? planetCommand : game === "sr" ? msg.replace(starRail, "#星铁")
    : game === "zzz" ? msg.replace(zenless, "#绝区零") : msg;
  return {
    ...event,
    msg: command,
    game,
    get isSr() { return this.game === "sr"; },
    set isSr(enabled) { this.game = enabled ? "sr" : "gs"; },
    get isGs() { return this.game === "gs"; },
    set isGs(enabled) { this.game = enabled ? "gs" : "sr"; },
  };
}
