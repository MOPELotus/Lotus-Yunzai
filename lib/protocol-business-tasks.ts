import type { MessageReply } from './messages.ts';
import type { ProtocolReceipt } from './adapters/optional-protocol.ts';
export interface ProtocolBusinessSubscription {
  readonly key: string;
  readonly scope?: "conversation" | "principal" | "conversation-singleton" | "guild-singleton";
  readonly type: string;
  readonly intervalMs: number;
  readonly payload: unknown;
}
export interface ProtocolBusinessDelivery {
  readonly available: boolean;
  subscribe(task: ProtocolBusinessSubscription): Promise<boolean>;
  describe?(key: string, scope?: "conversation" | "principal" | "conversation-singleton" | "guild-singleton", type?: string): Promise<{ readonly kind: "private" | "group" | "channel" | "temporary"; readonly owned: boolean } | undefined>;
  unsubscribe(key: string, scope?: "conversation" | "principal" | "conversation-singleton" | "guild-singleton", type?: string): Promise<boolean>;
}
export type ProtocolBusinessTaskHandler = (context: {
  readonly payload: unknown;
  readonly signal: AbortSignal;
  readonly notify: (message: MessageReply) => Promise<ProtocolReceipt>;
}) => void | Promise<void>;
