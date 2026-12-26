import type { ProfileRequestContext } from "@lotus-yunzai/account";
import type { HoyoTransport } from "./credentials.ts";
import { HoyoRequestError } from "./errors.ts";
import { readCnGameRecord } from "./game-record.ts";
import { genshinResponseRegion } from "./genshin-response-region.ts";
import { createTranslator } from "../i18n/index.ts";
import messageCatalog from "./i18n/zh-CN.json";
const $t = createTranslator("hoyo-client", messageCatalog.messages);

export type GenshinGcgBattleOptions = { readonly signal?: AbortSignal } & (
  { readonly kind: "schedules" | "matches" } | { readonly kind: "challenge"; readonly scheduleId: string }
);

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export async function readGenshinGcgBattle(source: ProfileRequestContext, transport: HoyoTransport,
  options: GenshinGcgBattleOptions, verifyProfile?: () => Promise<void>) {
  const request = options.kind === "challenge"
    ? { kind: "genshin-gcg-challenge" as const, scheduleId: options.scheduleId, signal: options.signal }
    : { kind: options.kind === "schedules" ? "genshin-gcg-schedules" as const : "genshin-gcg-matches" as const, signal: options.signal };
  const { data, region } = await readCnGameRecord(source, transport, request, verifyProfile);
  if (Object.hasOwn(data, "role") && data.role !== null && !object(data.role)) throw new HoyoRequestError("response", $t("genshin-gcg.text_9dbabc8b64"));
  for (const row of [data, object(data.role)]) {
    if (!row) continue;
    if (["uid", "role_id", "game_uid"].some(key => Object.hasOwn(row, key) && String(row[key]) !== source.role.uid) ||
      ["server", "region"].some(key => Object.hasOwn(row, key) && !(region.startsWith("os_") && row[key] === "") && genshinResponseRegion(row[key]) !== region) ||
      Object.hasOwn(row, "game_biz") && row.game_biz !== (region.startsWith("os_") ? "hk4e_global" : "hk4e_cn")) {
      throw new HoyoRequestError("response", $t("genshin-gcg.text_526cbdd718"));
    }
  }
  return { uid: source.role.uid, region, data };
}
