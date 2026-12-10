import type { ProtocolIncomingMessage } from './optional-protocol.ts';
import type { QqBotNoticeCategory } from './qqbot-notices.ts';
export interface QqBotNoticeCapabilities {
  readonly instance: string;
  readonly appId: string;
  readonly groupAndPrivate: boolean;
  readonly guild: boolean;
  readonly noticeGroups: readonly string[];
}
/** Resolve support from the enabled connection and actual subscribed event categories. */
export function qqBotNoticeSupports(config: QqBotNoticeCapabilities, source: ProtocolIncomingMessage, category: QqBotNoticeCategory): boolean {
  if (source.scope.adapter !== 'qqbot' || source.scope.platform !== 'qq' || source.scope.instance !== config.instance || source.scope.account !== config.appId) return false;
  const group = (name: string) => config.groupAndPrivate && config.noticeGroups.includes(name);
  const guild = (name: string) => config.guild && config.noticeGroups.includes(name);
  switch (category) {
    case 'welcome': case 'departure':
      return source.conversation.transportKind === 'group' ? group('group-members') : source.conversation.transportKind === 'guild' && guild('guild-members');
    case 'member': return group('group-members') || guild('guild-members');
    case 'bot': return group('group-lifecycle') || guild('guild-lifecycle');
    case 'friend': return group('c2c-lifecycle');
    case 'request': return group('group-members');
    case 'admin': return guild('guild-members');
    case 'guild': return guild('guild-lifecycle');
    case 'permission': return group('group-lifecycle') || group('c2c-lifecycle');
  }
}
