import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createQqBotProfileCommands } from "../../lib/adapters/qqbot-profiles.ts";
import { createQqBotExecute } from "../../lib/adapters/qqbot-execute.ts";
import { createQqBotBusinessRuntime } from "../../lib/adapters/qqbot-business-runtime.ts";
import { createOptionalProtocolDispatcher } from "../../lib/adapters/optional-protocol-dispatch.ts";
import { CommandRegistry, type CommandReply, type MessageFallbackContext } from "../../lib/commands.ts";
import type { MessageEvent, MessageReply } from "../../lib/messages.ts";
import type { ProtocolIncomingMessage, ProtocolReceipt, ProtocolReplyPart } from "../../lib/adapters/optional-protocol.ts";
import type { createQqBotDelegatedOriginalRegistry } from "../../lib/adapters/qqbot-delegated-original.ts";

const message = (actor: string, group = true): ProtocolIncomingMessage => ({
  scope: { adapter: "qqbot", instance: "fixture", account: "fixture-app" }, actor,
  conversation: { kind: group ? "group" : "private", transportKind: group ? "group" : "c2c", id: group ? "fixture-group" : actor },
  messageId: "fixture-event", parts: [],
});
const login = (game: "gs" | "sr" | "zzz", uid: string) => ({
  stuid: "12345", stoken: "fixture-stoken", mid: "fixture-mid",
  credentials: { cookie: "account_id=12345;cookie_token=fixture;ltuid=12345;ltoken=fixture", stokenCookie: "stuid=12345;stoken=fixture-stoken", ltoken: "fixture" },
  roles: { gs: [], sr: [], zzz: [], [game]: [{ uid, region: game === "gs" ? "cn_gf01" : "prod_gf_cn", gameBiz: game === "gs" ? "hk4e_cn" : game === "sr" ? "hkrpg_cn" : "nap_cn", nickname: "fixture", chosen: true }] },
});

export async function createExecuteHereFixture(options: {
  readonly originals: ReturnType<typeof createQqBotDelegatedOriginalRegistry>;
  readonly queryCommand?: string;
  readonly game?: "gs" | "sr" | "zzz";
  readonly roleUids?: { readonly a: string; readonly b: string };
  readonly query: (context: MessageEvent) => CommandReply | undefined | Promise<CommandReply | undefined>;
  readonly clock?: () => number;
  readonly allowed?: (names: readonly string[], event: MessageEvent) => boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "lotus-qqbot-execute-here-")), stop = new AbortController(), signal = stop.signal;
  const profiles = createQqBotProfileCommands({ directory: join(root, "profiles"), permissions: source => source.actor === "a" ? ["host-maintenance"] : [] });
  const game = options.game ?? "gs", gameName = game === "gs" ? "genshin" : game === "sr" ? "starrail" : "zzz";
  const roleUids = options.roleUids ?? (game === "sr" ? { a: "700000001", b: "700000002" } : game === "zzz" ? { a: "10000001", b: "10000002" } : { a: "100000001", b: "100000002" });
  let sequence = 0, receiptSequence = 0, networkRequests = 0, inlineImageByteLimit: number | undefined;
  let beforeReply: ((body: MessageReply) => void | Promise<void>) | undefined;
  let imageReceipt: ProtocolReceipt | undefined;
  const setupReplies: string[] = [], queryEvents: MessageEvent[] = [], businessEvents: MessageEvent[] = [];
  const sends: { readonly source: ProtocolIncomingMessage; readonly parts: readonly ProtocolReplyPart[]; readonly receipt: ProtocolReceipt }[] = [], recallCalls: string[] = [];
  const setupSend = async (parts: readonly ProtocolReplyPart[]) => { setupReplies.push(JSON.stringify(parts)); return { status: "accepted" as const }; };
  let runtime: ReturnType<typeof createQqBotBusinessRuntime> | undefined;
  let execute: ReturnType<typeof createQqBotExecute> | undefined;
  try {
    for (const actor of ["a", "b"]) {
      const privateMessage = message(actor, false), groupMessage = message(actor);
      const cap = await profiles.resolveProfileScope(privateMessage, signal);
      if (!cap) throw Error("fixture-profile-scope-missing");
      await cap.store.saveLogin(await cap.store.openLoginSlot(cap.owner), login(game, actor === "a" ? roleUids.a : roleUids.b));
      const path = join(cap.dataRoot, cap.owner + ".yaml");
      const document = Bun.YAML.parse(await readFile(path, "utf8")) as { device: { fp?: string } };
      document.device.fp = "fixture-fp";
      await writeFile(path, Bun.YAML.stringify(document));
      await profiles(privateMessage, "#关联档案", signal, setupSend);
      const code = setupReplies.at(-1)?.match(/[a-f0-9]{32}/u)?.[0];
      if (!code) throw Error("fixture-profile-link-code-missing");
      await profiles(groupMessage, `#关联档案 ${code}`, signal, setupSend);
      await profiles(privateMessage, `#确认关联 ${code}`, signal, setupSend);
      await profiles(privateMessage, `#确认关联 ${code}`, signal, setupSend);
    }
    const queryCommand = options.queryCommand ?? (game === "sr" ? "#星铁希儿面板" : game === "zzz" ? "#绝区零艾莲面板" : "#胡桃面板");
    const command = "#代 间隔=0 -- " + queryCommand;
    execute = createQqBotExecute({ signal, clock: options.clock, lockFile: async () => ({ close() {} }), resolveScope: profiles.resolveProfileScope,
      readMembers: async () => ({ members: [{ actor: "a" }, { actor: "b" }], complete: true }),
      dispatch: (input, event, lease, bind) => runtime!.handleDelegated(input, event, lease, bind),
    });
    const controller = execute;
    runtime = createQqBotBusinessRuntime({ signal, originals: options.originals, resolveScope: profiles.resolveProfileScope, allowed: options.allowed,
      transport: async () => { networkRequests++; throw Error("unexpected-fixture-network"); },
      lockFile: async () => ({ close() {} }), execute: controller,
      enabled: { common: false, genshin: false, starrail: false, zzz: false, planet: false, [gameName]: true },
      moduleFactories: { execute: () => controller.createModule() },
      factories: { [gameName]: () => ({ name: "@lotus-yunzai/" + gameName,
        fallbackFeatures: (context: MessageFallbackContext) => ["#原图", game === "gs" ? "#原神原图" : game === "sr" ? "#星铁原图" : "#绝区零原图", game === "sr" ? "*原图" : game === "zzz" ? "%原图" : "#原图"]
          .includes(context.normalizedMessage) ? ["fixture-original"] : [],
        commands: {}, fallback: async (input: string, context: MessageFallbackContext) => {
          if (input !== queryCommand) return;
          const event = context as unknown as MessageEvent; queryEvents.push(event); return options.query(event);
        } }) },
    });
    const business = runtime;
    let handled = false;
    const dispatcher = createOptionalProtocolDispatcher(new CommandRegistry(), () => !signal.aborted, {
      privateCommands: profiles,
      business: async (_source, event, _signal, _send, bind) => {
        const current = { ...event, ...(inlineImageByteLimit !== undefined && { inlineImageByteLimit }),
          reply: async (...args: Parameters<MessageEvent["reply"]>) => { await beforeReply?.(args[0]); return event.reply(...args); },
        };
        businessEvents.push(current); handled = await business.handle(current.msg, current, bind); return handled;
      },
    });
    const deliver = async (base: ProtocolIncomingMessage, input: string, target?: string) => {
      const offset = input.indexOf("--");
      const source: ProtocolIncomingMessage = { ...base, messageId: `here-input-${++sequence}`,
        parts: target && offset >= 0 ? [{ type: "text", text: input.slice(0, offset) }, { type: "mention", id: target }, { type: "text", text: input.slice(offset) }]
          : [{ type: "text", text: input }],
      };
      handled = false;
      const transport = Object.assign(async (parts: readonly ProtocolReplyPart[]) => {
        const receipt = parts.some(part => part.type === "image") && imageReceipt ? imageReceipt
          : { status: "accepted" as const, messageId: `here-receipt-${++receiptSequence}` };
        sends.push({ source, parts, receipt }); return receipt;
      }, { async recall(id: string) { recallCalls.push(id); return "confirmed" as const; } });
      await dispatcher(source, signal, transport);
      return handled;
    };
    const sourceA = message("a"), sourceB = message("b");
    const firstImageReceiptId = () => {
      const receipt = sends.find(row => row.parts.some(part => part.type === "image"))?.receipt;
      return receipt?.status === "accepted" ? receipt.messageId : undefined;
    };
    return {
      root, signal, stop, profiles, runtime: business, execute: controller, command, sourceA, sourceB, privateA: message("a", false), privateB: message("b", false),
      roleUids, sends, recallCalls, queryEvents, businessEvents, deliver,
      get networkRequests() { return networkRequests; },
      imageSends() { return sends.filter(row => row.parts.some(part => part.type === "image")); },
      setImageReceipt(value: ProtocolReceipt | undefined) { imageReceipt = value; },
      setInlineImageByteLimit(value: number | undefined) { inlineImageByteLimit = value; },
      setBeforeReply(value: typeof beforeReply) { beforeReply = value; },
      async consent() {
        const start = sends.length;
        await deliver(sourceA, command, "b");
        const text = sends.slice(start).flatMap(row => row.parts).filter(part => part.type === "text").map(part => part.text).join("\n");
        const code = /#确认代操作 ([a-f0-9]{32})/u.exec(text)?.[1];
        if (!code) throw Error("fixture-delegation-consent-code-missing");
        await deliver(sourceB, `#确认代操作 ${code}`);
        return code;
      },
      requestOriginal(base = sourceA, receipt = firstImageReceiptId()) {
        return deliver({ ...base, replyTo: receipt }, "#原图");
      },
      async close() { controller.close(); await business.close(); await profiles.close(); stop.abort(); await rm(root, { recursive: true, force: true }); },
    };
  } catch (error) {
    execute?.close(); await runtime?.close(); await profiles.close(); stop.abort(); await rm(root, { recursive: true, force: true }); throw error;
  }
}
