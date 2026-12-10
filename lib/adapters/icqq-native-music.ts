import type { MusicCard } from "../messages.ts";
import type { ChatFileResult } from "../chat-files.ts";
import { encodeOneBotMusicCard } from "./onebot-message.ts";

export interface IcqqMusicShare {
  readonly url: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly image: string;
  readonly audio: string;
  readonly config: { readonly appid: number };
}
export interface IcqqMusicTarget { share?(content: IcqqMusicShare): Promise<void> }
export interface IcqqMusicClient {
  readonly uin: number;
  pickFriend(peer: number, strict?: boolean): IcqqMusicTarget;
  pickGroup(peer: number, strict?: boolean): IcqqMusicTarget;
}
export type IcqqMusicRecipient = { readonly group_id: number } | { readonly user_id: number; readonly temp_group_id?: number; readonly temp_source_message_id?: number };
const applications = { "163": 100495085, qq: 100497308, kugou: 205141, kuwo: 100243533, migu: 1101053067 } as const;
const numeric = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
function sdkRejected(error: unknown): boolean {
  // SDK 1.13.8 ApiRejection carries a provider code; negative timeout/offline codes remain uncertain.
  return error !== null && typeof error === "object" && error.constructor?.name === "ApiRejection" &&
    "code" in error && numeric(error.code);
}
async function bounded(pending: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/** SDK share is a separate single OIDB write; never pass it through sendMsg's preprocessing/fallback. */
export function createIcqqNativeMusic(account: number, native: IcqqMusicClient, isOnline: () => boolean) {
  const active = (signal: AbortSignal) => !signal.aborted && numeric(account) && native.uin === account && isOnline();
  return {
    async send(recipient: IcqqMusicRecipient, card: MusicCard, signal: AbortSignal): Promise<ChatFileResult> {
      if (!active(signal) || !recipient || typeof recipient !== "object" || !encodeOneBotMusicCard(card)) return "rejected";
      // SDK share builds only ordinary DM/group OIDB routes; Member.share cannot carry a temporary-session route.
      if ("temp_group_id" in recipient || "temp_source_message_id" in recipient) return "rejected";
      const group = "group_id" in recipient, privateChat = "user_id" in recipient;
      if (group === privateChat) return "rejected";
      const peer = group ? recipient.group_id : recipient.user_id;
      if (!numeric(peer)) return "rejected";
      const content: IcqqMusicShare = { url: card.url, title: card.title, summary: card.singer,
        content: card.content, image: card.image, audio: card.audio, config: { appid: applications[card.type] } };
      const current = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      try {
        const target = group ? native.pickGroup(peer, true) : native.pickFriend(peer, true);
        if (typeof target.share !== "function" || !active(current)) return "rejected";
        await bounded(target.share(content), current);
        return active(current) ? "confirmed" : "unknown";
      } catch (error) {
        return active(current) && sdkRejected(error) ? "rejected" : "unknown";
      }
    },
  };
}
