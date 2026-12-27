import type { createProfileStore } from "../../packages/account/index.ts";
import type { Game } from "../../packages/account/index.ts";
import { maxChatFileBytes } from "../chat-files.ts";
import { sendCommandReply, type CommandReply } from "../commands.ts";
import type { MessageEvent, ProtocolDeliveredReceipt } from "../messages.ts";
import { matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../scoped-business-identity.ts";
import { protocolConversationKey } from "./optional-protocol.ts";
import { getQqBotDelegatedOriginalSource, matchesQqBotDelegatedExecution, type QqBotDelegatedOriginalSource, type QqBotDelegatedLease } from "./qqbot-execute.ts";

export interface QqBotOriginalContext extends Partial<Pick<MessageEvent, "protocolMessage" | "profileOwner" | "protocolDelegation" | "isDelegated" | "privateCredentialSignal" | "inlineImageByteLimit" | "msg">> {
  readonly normalizedMessage?: string;
  readonly protocolOriginals?: object;
  readonly protocolOriginalPurpose?: object;
}
interface Selection {
  readonly game: Game; readonly owner: string; readonly profileId: number;
  readonly uid: string; readonly region: string; readonly gameBiz: string;
}
interface Purpose extends Selection { readonly signal: AbortSignal; verify(): Promise<void> }
type Context = QqBotOriginalContext;
type Reader = (context: MessageEvent) => Promise<CommandReply | undefined>;
interface RecordEntry { readonly source: QqBotDelegatedOriginalSource; readonly selection: Selection; readonly read: Reader; readonly expires: number }
interface Stamp { readonly lease: QqBotDelegatedLease; readonly signature: string }
interface State {
  register(context: Context, receipt: ProtocolDeliveredReceipt, selection: Selection, reader: Reader, lifetime: number): Promise<void>;
}
const registrars = new WeakMap<object, State>();
const purposes = new WeakMap<object, { readonly purpose: Purpose; readonly context: Context; readonly store: ReturnType<typeof createProfileStore> }>();
const originalCommand = /^(?:(?:[#＃](?:原神|星铁|崩铁|绝区零|zzz)?)|[*＊%％])?原图$/iu;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const receiptSignature = (receipt: ProtocolDeliveredReceipt) => JSON.stringify([receipt.id, receipt.conversationKey, receipt.scope, receipt.conversation, receipt.actor]);

/** Only the registry's exact in-process purpose can read the target-owned original. */
export function getQqBotDelegatedOriginal(context: Context, profiles: object): Purpose | undefined {
  const record = context.protocolOriginalPurpose && purposes.get(context.protocolOriginalPurpose);
  if (!record || record.store !== profiles || record.context.profileOwner !== context.profileOwner ||
      record.context.protocolMessage !== context.protocolMessage || context.isDelegated !== true ||
      record.context.privateCredentialSignal !== context.privateCredentialSignal) return;
  return record.purpose;
}

export async function registerQqBotDelegatedOriginal(context: Context, receipt: ProtocolDeliveredReceipt, selection: Selection,
  reader: Reader, options: { readonly lifetimeMs: number }) {
  const registry = context.protocolOriginals && registrars.get(context.protocolOriginals);
  if (!registry || typeof reader !== "function" || !Number.isFinite(options.lifetimeMs) || options.lifetimeMs <= 0) return;
  await registry.register(context, receipt, selection, reader, Math.min(options.lifetimeMs, 10_800_000));
}

/** Original images remain tied to an actual same-conversation send and its original operator. */
export function createQqBotDelegatedOriginalRegistry(options: { readonly signal: AbortSignal; readonly clock?: () => number }) {
  const now = options.clock ?? Date.now, lifetime = new AbortController();
  const receipts = new WeakMap<object, Stamp>(), used = new WeakSet<object>(), records = new Map<string, RecordEntry>();
  const registrar = Object.freeze({}); let closed = false;
  const current = (record: RecordEntry) => !closed && !options.signal.aborted && !lifetime.signal.aborted &&
    record.expires > now() && record.source.current();
  const key = (conversation: string, actor: string, id: string) => JSON.stringify([conversation, actor, id]);
  const prune = () => { for (const [id, record] of records) if (!current(record)) records.delete(id); };
  const close = () => { if (closed) return; closed = true; lifetime.abort(); records.clear(); registrars.delete(registrar); options.signal.removeEventListener("abort", close); };
  const state: State = {
    async register(context, receipt, selection, read, milliseconds) {
      const stamp = receipt && receipts.get(receipt), message = context.protocolMessage;
      const descriptor = Object.freeze({ game: selection.game, owner: selection.owner, profileId: selection.profileId,
        uid: selection.uid, region: selection.region, gameBiz: selection.gameBiz });
      if (closed || !stamp || used.has(receipt) || stamp.lease !== context.protocolDelegation ||
          !message || !["gs", "sr", "zzz"].includes(descriptor.game) || stamp.signature !== receiptSignature(receipt) || ![descriptor.owner, descriptor.uid, descriptor.region, descriptor.gameBiz].every(value =>
            typeof value === "string" && !!value && value.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(value))) return;
      const source = getQqBotDelegatedOriginalSource(context, descriptor);
      if (!source || descriptor.owner !== source.identity.owner || source.actor !== receipt.actor ||
          receipt.conversationKey !== source.actorIdentity.conversationKey || !same(receipt.scope, message.scope) ||
          !same(receipt.conversation, message.conversation) || !receipt.id || receipt.id.length > 4096) return;
      const location = key(receipt.conversationKey, source.actor, receipt.id);
      await source.verify();
      if (closed || options.signal.aborted || context.privateCredentialSignal?.aborted || !source.current() || used.has(receipt) ||
          stamp.signature !== receiptSignature(receipt) || stamp.lease !== context.protocolDelegation) return;
      prune(); if (records.size >= 512) records.delete(records.keys().next().value!);
      used.add(receipt);
      records.set(location, { source, selection: descriptor, read, expires: now() + milliseconds });
    },
  };
  registrars.set(registrar, state); options.signal.addEventListener("abort", close, { once: true });
  if (options.signal.aborted) close();
  return {
    registrar,
    /** Called only by the trusted business reply wrapper, before its actual receipt callback. */
    delivered(context: Context, receipt: ProtocolDeliveredReceipt) {
      const message = context.protocolMessage;
      if (closed || options.signal.aborted || !message || !matchesQqBotDelegatedExecution(context) ||
          receipt.actor !== message.actor || receipt.conversationKey !== protocolConversationKey(message) ||
          !same(receipt.scope, message.scope) || !same(receipt.conversation, message.conversation) ||
          !receipt.id || receipt.id.length > 4096 || receipts.has(receipt)) return;
      receipts.set(receipt, { lease: context.protocolDelegation!, signature: receiptSignature(receipt) });
    },
    async handle(event: MessageEvent, actor: ScopedBusinessIdentity, allowed: (game: Game) => boolean | Promise<boolean> = () => true,
      bind?: (scope: ScopedBusinessIdentity) => void): Promise<boolean> {
      const message = event.protocolMessage;
      if (closed || options.signal.aborted || event.isDelegated || !message || !matchesScopedBusinessIdentity(actor, message) ||
          !originalCommand.test(event.msg.trim()) || !message.replyTo || message.replyTo.length > 4096) return false;
      prune(); const record = records.get(key(actor.conversationKey, message.actor, message.replyTo));
      if (!record || actor !== record.source.actorIdentity || event.profileOwner !== actor || !await allowed(record.selection.game)) return false;
      const command = event.msg.trim(), requestedGame = /^(?:[*＊]|[#＃](?:星铁|崩铁))/u.test(command) ? "sr"
        : /^(?:[%％]|[#＃](?:绝区零|zzz))/iu.test(command) ? "zzz" : /^[#＃]原神/u.test(command) ? "gs" : undefined;
      if (requestedGame && requestedGame !== record.selection.game) return false;
      const active = AbortSignal.any([options.signal, lifetime.signal, actor.signal, record.source.signal,
        ...(event.privateCredentialSignal ? [event.privateCredentialSignal] : [])]);
      const verify = async () => { await actor.verify(); await record.source.verify();
        if (active.aborted || !current(record) || !matchesScopedBusinessIdentity(actor, message) || !await allowed(record.selection.game)) throw new DOMException("qqbot-original-revoked", "AbortError"); };
      try {
        await verify();
        bind?.(record.source.identity);
        const token = Object.freeze({});
        const context: MessageEvent = { ...event, profileOwner: record.source.identity, isDelegated: true,
          protocolDelegation: record.source.lease, protocolOriginals: registrar, protocolOriginalPurpose: token, privateCredentialSignal: active };
        const purpose = Object.freeze({ ...record.selection, signal: active, verify });
        purposes.set(token, { purpose, context, store: record.source.identity.store });
        let reply: CommandReply | undefined;
        try { reply = await record.read(context); } finally { purposes.delete(token); }
        await verify();
        if (reply === undefined) return true;
        if (typeof reply !== "string") {
          const image = typeof reply === "object" && !Array.isArray(reply) && "type" in reply && reply.type === "recallable" ? reply.message : reply;
          const inline = event.inlineImageByteLimit;
          if (!image || typeof image !== "object" || Array.isArray(image) || !("type" in image) || image.type !== "image" ||
              !("file" in image) || !(image.file instanceof Uint8Array) || !image.file.byteLength || image.file.byteLength > maxChatFileBytes ||
              inline !== undefined && (!Number.isSafeInteger(inline) || inline < 0 || image.file.byteLength > inline)) return true;
        }
        await verify(); await sendCommandReply(event, reply); await verify();
      } catch { records.delete(key(actor.conversationKey, message.actor, message.replyTo)); }
      return true;
    },
    close,
  };
}
