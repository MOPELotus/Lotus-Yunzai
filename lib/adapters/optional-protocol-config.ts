import { qqBotNoticeSupports, type QqBotNoticeCapabilities } from "./qqbot-notice-support.ts";
import type { ProtocolIncomingMessage } from "./optional-protocol.ts";
import type { QqBotNoticeCategory } from "./qqbot-notices.ts";
import { fileURLToPath } from "node:url";
import { isAbsolute, join } from "node:path";
import { readOptionalConfigFile } from "../config.ts";
import { createQqBotOperatorPermissions, parseQqBotOperatorPrincipals, type QqBotOperatorPolicy } from "./qqbot-operator-policy.ts";
import type { ProtocolGateway } from "./optional-protocol.ts";
import type { OptionalProtocolRegistration } from "./optional-protocol-runtime.ts";
import type { QqBotDependencies } from "../../adapters/qqbot/index.ts";
import type { IcqqNativeSdkFactory, IcqqSdkOptions } from "../../adapters/icqq/src/sdk.ts";

export type OptionalProtocolId = "qqbot" | "icqq";
export interface ConfiguredIcqqInstance {
  readonly instance: string;
  readonly account: string;
  readonly factory: IcqqNativeSdkFactory;
  readonly markdown?: import("../../adapters/icqq/src/native-extension.ts").IcqqMarkdownOptions;
}
export interface ConfiguredOptionalProtocols {
  readonly qqBotOperatorPermissions?: ReturnType<typeof createQqBotOperatorPermissions>;
  readonly gateways: readonly OptionalProtocolRegistration[];
  readonly icqq: readonly ConfiguredIcqqInstance[];
  readonly qqBotNoticeSupports?: (source: ProtocolIncomingMessage, category: QqBotNoticeCategory) => boolean;
}
const instancePattern = /^[a-z][a-z0-9-]{0,47}$/u;
const properties = {
  qqbot: new Set(["appId", "appSecret", "sandbox", "groupAndPrivate", "guild", "guildDirect", "transport", "interactions", "allowedButtonSchemes", "proactive", "members", "guildDiscovery", "userInfo", "moderationRecall", "scopeOperations", "noticeGroups", "operatorPrincipals", "markdown", "imageMaxBytes", "callbackCommands", "urlToQr"]),
  icqq: new Set(["account", "password", "platform", "version", "signEndpoint", "dataDirectory", "loginTimeoutMs", "markdown"]),
};
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function parseOptionalProtocolSettings(adapter: OptionalProtocolId, input: unknown) {
  const config = object(input);
  if (input === undefined || config?.enable === undefined || config?.enable === false) return [];
  if (config.enable !== true || Object.keys(config).some(key => !["enable", "instances"].includes(key))) {
    throw new Error(`optional-protocol:${adapter}:configuration`);
  }
  const instances = object(config.instances);
  if (!instances || !Object.keys(instances).length || Object.keys(instances).length > 32) throw new Error(`optional-protocol:${adapter}:instances`);
  return Object.entries(instances).map(([instance, source]) => {
    const options = object(source);
    if (!instancePattern.test(instance) || !options || Object.keys(options).some(key => !properties[adapter].has(key))) {
      throw new Error(`optional-protocol:${adapter}:instance`);
    }
    if (adapter === "qqbot") parseQqBotOperatorPrincipals(options.operatorPrincipals);
    return { instance, options };
  });
}
interface Modules {
  qqbot: Pick<typeof import("../../adapters/qqbot/index.ts"), "createQqBotGateway" | "parseQqBotConfig">;
  icqq: Pick<typeof import("../../adapters/icqq/src/index.ts"), "createIcqqNativeSdkFactory">;
}
export interface OptionalProtocolLoadOptions {
  readonly signal: AbortSignal;
  readonly loadModule?: <T extends OptionalProtocolId>(adapter: T) => Promise<Modules[T]>;
  readonly onQqBotInteraction?: (instance: string) => QqBotDependencies["onInteraction"];
  readonly onQqBotNotice?: (instance: string) => QqBotDependencies["onNotice"];
  readonly onQqBotLifecycle?: (instance: string) => QqBotDependencies["onLifecycle"];
  readonly onIcqqChallenge?: (instance: string) => IcqqSdkOptions["onLoginChallenge"];
  readonly qqBotMedia?: Pick<QqBotDependencies, "publishFile" | "transformAudio" | "compressImage" | "qrCode">;
}
/** Only explicitly enabled adapters are imported. Package credentials stay in the package manager. */
export async function loadConfiguredOptionalProtocols(root: URL, options: OptionalProtocolLoadOptions): Promise<ConfiguredOptionalProtocols> {
  const gateways: OptionalProtocolRegistration[] = [];
  const icqq: ConfiguredIcqqInstance[] = [];
  const operatorPolicies: QqBotOperatorPolicy[] = [];
  const noticeCapabilities: QqBotNoticeCapabilities[] = [];
  const load = options.loadModule ?? (async (adapter: OptionalProtocolId) => adapter === "qqbot"
    ? import("../../adapters/qqbot/index.ts") : import("../../adapters/icqq/src/index.ts"));
  for (const adapter of ["qqbot", "icqq"] as const) {
    options.signal.throwIfAborted();
    const config = await readOptionalConfigFile(root, `config/optional-protocols/${adapter}.yaml`);
    const instances = parseOptionalProtocolSettings(adapter, config);
    if (!instances.length) continue;
    try {
      if (adapter === "qqbot") {
        const mod = await load("qqbot") as Modules["qqbot"];
        for (const { instance, options: settings } of instances) {
          const { operatorPrincipals, ...sdkSettings } = settings;
          const parsed = mod.parseQqBotConfig({ ...sdkSettings, instance });
          noticeCapabilities.push({ instance, appId: parsed.appId, groupAndPrivate: parsed.groupAndPrivate !== false,
            guild: parsed.guild !== undefined && parsed.guild !== "off", noticeGroups: Object.freeze([...(parsed.noticeGroups ?? [])]) });
          const principals = parseQqBotOperatorPrincipals(operatorPrincipals);
          if (principals.length) operatorPolicies.push({ instance, appId: parsed.appId, principals });
          const gateway: ProtocolGateway = mod.createQqBotGateway(parsed, {...options.qqBotMedia, onInteraction: options.onQqBotInteraction?.(instance), onNotice: options.onQqBotNotice?.(instance), onLifecycle: options.onQqBotLifecycle?.(instance)});
          gateways.push({ adapter, instance, gateway });
        }
      } else {
        const mod = await load("icqq") as Modules["icqq"];
        const accounts = new Set<string>();
        for (const { instance, options: settings } of instances) {
          const { account, password, platform, version, signEndpoint, dataDirectory, loginTimeoutMs, markdown } = settings;
          const md = markdown === undefined ? undefined : object(markdown);
          if (markdown !== undefined && (!md || Object.keys(md).some(key => !["mode", "button", "appid"].includes(key)) ||
            md.mode !== undefined && md.mode !== false && !["markdown", "mix"].includes(String(md.mode)) ||
            md.button !== undefined && md.button !== false && !["direct", "separate"].includes(String(md.button)) ||
            md.appid !== undefined && (typeof md.appid !== "number" || !Number.isSafeInteger(md.appid) || md.appid <= 0))) throw new Error("configuration");
          if (typeof account !== "string" || !/^[1-9]\d*$/u.test(account) || !Number.isSafeInteger(Number(account)) || accounts.has(account) ||
              (password !== undefined && typeof password !== "string") || (version !== undefined && typeof version !== "string") ||
              (platform !== undefined && (typeof platform !== "number" || !Number.isInteger(platform) || platform < 1 || platform > 7)) ||
              (signEndpoint !== undefined && typeof signEndpoint !== "string") ||
              (loginTimeoutMs !== undefined && (typeof loginTimeoutMs !== "number" || !Number.isSafeInteger(loginTimeoutMs) || loginTimeoutMs < 1 || loginTimeoutMs > 1_800_000)) ||
              (dataDirectory !== undefined && (typeof dataDirectory !== "string" || !isAbsolute(dataDirectory)))) throw new Error("configuration");
          accounts.add(account);
          const factory = mod.createIcqqNativeSdkFactory({
            dataDirectory: dataDirectory as string | undefined ?? join(fileURLToPath(root), "data", "icqq"),
            password: password as string | undefined, platform: platform as number | undefined,
            version: version as string | undefined, signEndpoint: signEndpoint as string | undefined,
            loginTimeoutMs: loginTimeoutMs as number | undefined, onLoginChallenge: options.onIcqqChallenge?.(instance),
            diagnose: (code, details) => console.warn({ event: "icqq-diagnostic", instance, code, details }),
          });
          icqq.push({ instance, account, factory, ...(md && {markdown: md as ConfiguredIcqqInstance["markdown"]}) });
        }
      }
    } catch {
      options.signal.throwIfAborted();
      throw new Error(`optional-protocol:${adapter}:load-failed`);
    }
  }
  return { gateways, icqq, ...(noticeCapabilities.length ? { qqBotNoticeSupports: (source: ProtocolIncomingMessage, category: QqBotNoticeCategory) => noticeCapabilities.some(config => qqBotNoticeSupports(config, source, category)) } : {}), ...(operatorPolicies.length && { qqBotOperatorPermissions: createQqBotOperatorPermissions(operatorPolicies) }) };
}
