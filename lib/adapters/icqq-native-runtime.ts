import type { IcqqMarkdownOptions, IcqqNativeExtensionOptions } from "../../adapters/icqq/src/native-extension.ts";
import type { IcqqWebOptions } from "./icqq-web-session.ts";
import type { IcqqFileTransferOptions } from "./icqq-file-transfer.ts";
import { createIcqqMessageIdAllocator } from "./icqq-native-message-ids.ts";
import type { BotEvent } from "../messages.ts";
import { createOneBotLocalSession } from "./onebot.ts";
import { createIcqqNativeBridge, type IcqqNativeBridgeClient } from "./icqq-native-bridge.ts";
import type { ConfiguredIcqqInstance } from "./optional-protocol-config.ts";

type LocalOptions = Parameters<typeof createOneBotLocalSession>[2];
export interface IcqqNativeRuntimeOptions extends Omit<LocalOptions, "execute"> {
  readonly onStopped?: (instance: string, stage: "login" | "receive" | "disconnected") => void;
  readonly reconnectMs?: number;
  readonly messageIdDirectory: string;
  readonly fileOptions?: IcqqFileTransferOptions;
  readonly webOptions?: IcqqWebOptions;
  readonly markdown?: IcqqMarkdownOptions;
  readonly importNativeModule?: IcqqNativeExtensionOptions["importModule"];
  /** Trusted in-process SDK compatibility; never exposed through OneBot JSON or a public server. */
  readonly onNativeExtension?: (context: {account:number;instance:string;bot:Record<string,any>;signal:AbortSignal}) => void | (()=>void) | Promise<void | (()=>void)>;
  readonly onNativeEvent?: (context: {account:number;instance:string;event:"internal.input"|"sync";data:unknown;signal:AbortSignal}) => void | Promise<void>;
}
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
/** Native SDK and network OneBot connections share normalization, never a listening loopback bridge. */
export async function runIcqqNativeInstance(config: ConfiguredIcqqInstance,
  dispatch: (event: BotEvent) => Promise<void>, options: IcqqNativeRuntimeOptions): Promise<void> {
  const account = Number(config.account);
  const allocateMessageId = createIcqqMessageIdAllocator(options.messageIdDirectory, account);
  const report = (stage: "login" | "receive" | "disconnected") => { try { options.onStopped?.(config.instance, stage); } catch {} };
  while (!options.signal.aborted) {
    if (options.groups.onlineBots().includes(account)) { report("login"); return; }
    let lease: Awaited<ReturnType<typeof config.factory>>;
    try { lease = await config.factory({ adapter: "icqq", instance: config.instance, account: config.account }, options.signal); }
    catch { if (!options.signal.aborted) report("login"); return; }
    let local: ReturnType<typeof createOneBotLocalSession> | undefined;
    const subscriptions: (() => unknown)[] = [];
    const active = AbortSignal.any([options.signal, lease.offlineSignal]);
    try {
      if (active.aborted) return;
      const candidate: unknown = lease.native;
      if (!candidate || typeof candidate !== "object" || !["getFriendList", "getGroupList", "getGroupInfo", "getGroupMemberInfo", "pickFriend", "pickGroup"]
        .every(name => typeof (candidate as Record<string, unknown>)[name] === "function")) throw new Error("icqq-native-api");
      const sdk = candidate as IcqqNativeBridgeClient;
      let extension: Record<string,any> | undefined;
      if(options.onNativeExtension || options.markdown?.mode || options.markdown?.button){
        const {createIcqqNativeExtension}=await import('../../adapters/icqq/src/native-extension.ts');
        extension=await createIcqqNativeExtension(account,sdk as unknown as Record<string,any>,{signal:active,online:()=>lease.client.isOnline(),markdown:options.markdown,importModule:options.importNativeModule});
      }
      // The same native target wrappers serve ordinary normalized replies and trusted extensions.
      const native = (extension ?? sdk) as IcqqNativeBridgeClient;
      const bridge = createIcqqNativeBridge(account, native, () => lease.client.isOnline(), allocateMessageId, options.fileOptions, options.webOptions);
      const ownerMethods = { nickname: "setNickname", signature: "setSignature", status: "setOnlineStatus",
        gender: "setGender", avatar: "setAvatar", deleteFriend: "deleteFriend" } as const;
      local = createOneBotLocalSession(account, dispatch, { ...options, signal: active, execute: bridge.execute,
        localCapabilities: { qzone: !!native.cookies && typeof native.webTickets?.getPSkey === "function", temporaryMessages: typeof native.pickMember === "function", groupRequests: typeof native.getSystemMsg === "function", groupAnnouncements: typeof native.pickGroup === "function", groupAvatar: typeof native.setGroupPortrait === "function",
          ownerAccount: (Object.keys(ownerMethods) as (keyof typeof ownerMethods)[]).filter(kind =>
            typeof native[ownerMethods[kind]] === "function" && (kind !== "gender" || typeof native.getStrangerInfo === "function")) },
        sendRich: (target, reply, settings, signal) => bridge.sendRich(target, reply, settings, AbortSignal.any([active, signal])),
        sendMusicCard: (target, card, signal) => bridge.sendMusicCard(target, card, AbortSignal.any([active, signal])),
        resolveMedia: (target, _type, handle, signal) => bridge.resolveMedia("group_id" in target ? "group" : "private",
          "group_id" in target ? target.group_id : target.user_id, handle, AbortSignal.any([active,signal]),_type) });
      const session = local;
      const receive = (raw: unknown) => {
        try {
          void bridge.normalizeIncoming(raw, active).then(message => {
            if (message && !active.aborted) return session.receive(message);
          }).catch(() => report("receive"));
        } catch { report("receive"); session.close(); }
      };
      subscriptions.push(lease.client.on("message", receive));
      if (options.onNativeExtension) {
        const cleanup=await options.onNativeExtension({account,instance:config.instance,bot:extension!,signal:active});
        if(typeof cleanup==='function')subscriptions.push(cleanup);
      }
      if(options.onNativeEvent)for(const event of ['internal.input','sync'] as const){
        const handler=(raw:unknown)=>{
          if(active.aborted || !lease.client.isOnline())return;
          const data=raw&&typeof raw==='object'&&!Array.isArray(raw)?{...raw,self_id:account}:raw;
          try{void Promise.resolve(options.onNativeEvent!({account,instance:config.instance,event,data,signal:active})).catch(()=>report('receive'));}catch{report('receive');}
        };
        const dispose=lease.native.on(event,handler);
        if(typeof dispose==='function')subscriptions.push(()=>dispose());
        else if(lease.native.removeListener)subscriptions.push(()=>lease.native.removeListener!(event,handler));
        else throw new Error('icqq-native-subscription');
      }
      for (const category of ["notice", "request"]) {
        const handler = (raw: unknown) => {
          if (raw && typeof raw === "object" && !Array.isArray(raw)) receive({ ...raw, post_type: category });
        };
        const subscription = lease.native.on(category, handler);
        if (typeof subscription === "function") subscriptions.push(() => subscription());
        else if (lease.native.removeListener) subscriptions.push(() => lease.native.removeListener!(category, handler));
        else throw new Error("icqq-native-subscription");
      }
      if (!lease.client.isOnline()) return;
      await delay(2_147_483_647, AbortSignal.any([active, session.signal]));
    } catch { if (!options.signal.aborted) report("receive"); return; }
    finally {
      for (const dispose of subscriptions) { try { dispose(); } catch {} }
      local?.close();
      try { await lease.close(); } catch {}
    }
    if (options.signal.aborted) return;
    report("disconnected");
    await delay(options.reconnectMs ?? 5_000, options.signal);
  }
}
