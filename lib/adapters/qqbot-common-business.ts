import { activateCloudGame } from "../cloud-game-session.ts";
import { dailyNoteCommands } from "../daily-note.ts";
import { createTranslator } from "../../packages/i18n/index.ts";
import commonMessageCatalog from "../../i18n/zh-CN.json";
const $t = createTranslator("core", commonMessageCatalog.messages);
import { MAX_PROFILE_ID } from '@lotus-yunzai/account';
import { createMiyousheBalanceQuery, miyousheBalanceProfile } from '../miyoushe-balance.ts';
import { createAccountCookieStatus, matchesAccountCookieStatus } from '../account-cookie-status.ts';
import { reconcileCommonCheckinSubscription } from '../common-checkin-subscription.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProtocolBusinessDelivery, ProtocolBusinessTaskHandler } from '../protocol-business-tasks.ts';
import { join } from 'node:path';
import { createProfileHoyoClient, type HoyoTransport } from '@lotus-yunzai/hoyo-client';
import { previewRedeemIdentity } from '@lotus-yunzai/hoyo-client/redeem-submit';
import { RedeemCodeService, type RedeemPreviewOptions } from '@lotus-yunzai/hoyo-client/redeem-preview';
import { createCnAvailableCodeService } from '@lotus-yunzai/hoyo-client/cn-available-codes';
import type { AcquireRoleArchiveLock } from '@lotus-yunzai/storage';
import type { CommandContext, CommandModule, CommandReply, MessageFallbackContext } from '../commands.ts';
import { accountCommands, matchGameLoginRemoval, removeSelectedGameLogin } from '../account-commands.ts';
import { deviceCommands } from '../device-commands.ts';
import { hoyoLabProfileCommands } from '../hoyolab-profile-commands.ts';
import { cloudProfileCommands, cloudWalletProfile, createCloudGenshinWalletQuery } from '../cloud-profile-commands.ts';
import { createGameProfileDefaults } from '../game-profile-defaults.ts';
import { createGameProfileCommands, matchGameProfileCommand } from '../game-profile-commands.ts';
import { createGameProfileListReply } from '../game-profile-list-reply.ts';
import { gameCheckinCommands, namedCheckinCommand } from '../game-checkin-commands.ts';
import { createCheckinScheduleStore } from '../checkin-schedule-store.ts';
import { createCheckinScheduleRuntime } from '../checkin-schedule-runtime.ts';
import { checkinRegistrationCommands, checkinStatus, checkinUnregistration } from '../checkin-registration-commands.ts';
import { checkinProfileCommands } from '../checkin-profile-commands.ts';
import { checkinPlanCommands, checkinPlanNotice } from '../checkin-plan-commands.ts';
import { checkinAuditCommands } from '../checkin-audit-commands.ts';
import type { CheckinScheduleConfig } from '../checkin-schedule-plan.ts';
import { createCheckinAudit } from '../checkin-audit.ts';
import { createManualRedeemCommand } from '../redeem-code-manual.ts';
import { redeemCodeCommands } from '../redeem-code-commands.ts';
import { createPreviewRedeemRunner, recordedPreviewRole } from '../redeem-code-runner.ts';
import { createInternationalRedeemRunner } from '../international-redeem-runner.ts';
import { createCnAvailableRedeemRunner } from '../cn-available-redeem-runner.ts';
import { createRedeemProfileAccess } from '../redeem-profile-access.ts';
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from '../scoped-business-identity.ts';
import type { MessageReply } from '../messages.ts';

export interface QqBotCommonBusinessOptions {
  readonly profileScope: ScopedBusinessIdentity;
  readonly signal: AbortSignal;
  readonly transport: HoyoTransport;
  readonly lockFile: AcquireRoleArchiveLock;
  /** The host resolves an opaque proactive target; no QQ/friend identity is synthesized. */
  readonly notify?: (input: { readonly profileId: number; readonly reply: MessageReply; readonly signal: AbortSignal; readonly verify: () => Promise<void> }) => Promise<unknown>;
  readonly checkinConfig?: CheckinScheduleConfig;
  readonly checkin?: Pick<NonNullable<Parameters<typeof gameCheckinCommands>[2]>, 'makeClient' | 'renderReceipt' | 'manualRelay' | 'prepareDevice' | 'waitForReadRetry'>;
  readonly dailyNote?: Pick<NonNullable<Parameters<typeof dailyNoteCommands>[3]>, 'makeClient' | 'renderPage'>;
  readonly makeAccountClient?: Parameters<typeof accountCommands>[2];
  readonly renderAccountCard?: Parameters<typeof accountCommands>[3];
  readonly renderProfileList?: NonNullable<Parameters<typeof createGameProfileListReply>[2]>['render'];
}

/** Private registry member; constructing it never starts a timer or an authenticated request. */
export function createQqBotCommonBusiness(options: QqBotCommonBusinessOptions) {
  const scope = options.profileScope;
  if (!isScopedBusinessIdentity(scope) || !scope.current()) throw new DOMException('qqbot-common-scope-invalid', 'AbortError');
  const local = new AbortController(), signal = AbortSignal.any([scope.signal, options.signal, local.signal]);
  const profiles = scope.store, root = scope.dataRoot;
  const taskContext = new AsyncLocalStorage<Parameters<ProtocolBusinessTaskHandler>[0]>();
  const transport: HoyoTransport = async (url, init) => {
    await verify(); const task = taskContext.getStore(); task?.signal.throwIfAborted();
    return options.transport(url, { ...init, signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : []), ...(task ? [task.signal] : [])]) });
  };
  const current = () => scope.current() && !signal.aborted && !taskContext.getStore()?.signal.aborted;
  const verify = async () => { signal.throwIfAborted(); taskContext.getStore()?.signal.throwIfAborted(); await scope.verify(); };
  const accepts = (context: CommandContext) => context.profileOwner === scope && !context.isDelegated && scope.current() && !signal.aborted &&
    (context.protocolMessage === undefined || matchesScopedBusinessIdentity(scope, context.protocolMessage));
  const notify = async (profileId: number, reply: MessageReply, active: AbortSignal = signal, check: () => Promise<void> = verify) => {
    await verify(); await check(); active.throwIfAborted();
    const settings = await profiles.checkinSettings(scope.owner, profileId);
    await verify();
    if (!settings.notify.enabled) return { status: 'unsupported' as const };
    const task = taskContext.getStore();
    if (task) { task.signal.throwIfAborted(); return task.notify(reply); }
    else return options.notify?.({ profileId, reply, signal: AbortSignal.any([signal, active]), verify: async () => { await verify(); await check(); } });
  };
  const accounts = accountCommands(undefined, accepts,
    options.makeAccountClient ?? (store => createProfileHoyoClient(store, transport)), options.renderAccountCard, { profileScope: scope, transport: transport });
  const viewProfile = (id: number, context: CommandContext): CommandReply | Promise<CommandReply> =>
    accounts.commands[`#配置${id === 1 ? '' : id}`]!('', context);
  const defaults = createGameProfileDefaults(join(root, 'game-profile-defaults'), profiles, options.lockFile, { profileScope: scope });
  const profileCommands = createGameProfileCommands(profiles, defaults, { profileScope: scope });
  const profileList = createGameProfileListReply(profiles, defaults, { profileScope: scope, render: options.renderProfileList });
  const ownerPolicy = { owner: scope.owner, current, signal };
  const schedules = createCheckinScheduleStore(join(root, 'checkin', 'schedule.json'), [], { scopedOwner: ownerPolicy });
  const audit = createCheckinAudit(join(root, 'audit', 'checkin.jsonl'), undefined, [], { scopedOwner: ownerPolicy });
  const checkin = gameCheckinCommands(undefined, signal, { ...options.checkin, profiles, profileScope: scope,
    transport: transport, scheduleStore: schedules, audit });
  const scheduler = createCheckinScheduleRuntime({ store: schedules, config: options.checkinConfig ?? {}, scopedOwner: scope.owner, signal,
    listProfiles: async () => { await verify(); return profiles.listCheckinProfiles(new Set([scope.owner])); },
    runProfile: (entry, context) => checkin.runScheduled(entry.qq, entry.profileId, context),
    onComplete: async (entry, result) => { if (result.reply !== undefined) await notify(entry.profileId, result.reply); },
    noticeReady: async () => !!taskContext.getStore() || !!options.notify,
    onNotice: async (entry, date, late, isCurrent) => {
      const verifyNotice = async () => { await verify(); if (!await isCurrent()) throw new DOMException('checkin-plan-changed', 'AbortError'); };
      await verifyNotice();
      const reply = await checkinPlanNotice(entry, date, 'Lotus-Yunzai', late, signal);
      const receipt = await notify(entry.profileId, reply, signal, verifyNotice);
      const status = receipt && typeof receipt === 'object' && 'status' in receipt ? receipt.status : undefined;
      return { status: status === 'accepted' ? 'confirmed' : status === 'unknown' ? 'unknown' : 'unavailable' };
    },
  });
  const previewOptions: RedeemPreviewOptions = { historyFile: join(root, 'redeemCodes', 'activities.json'), signal, fetch: (url, init) => transport(new URL(url), init) };
  const previewSource = new RedeemCodeService(previewOptions);
  const availableSource = createCnAvailableCodeService({ signal, transport: transport });
  const readRoles = createRedeemProfileAccess(profiles, transport, { verify,
    notify: (profile, reply, active, check) => notify(profile.profileId, reply, active, check) });
  const codeJournal = join(root, 'redeemCodes', 'shared.json');
  const codeHistoryFiles = ['manual.json', 'cn-available-auto.json'].map(name => join(root, 'redeemCodes', name));
  const preview = createPreviewRedeemRunner({ journal: join(root, 'redeemCodes', 'auto.json'), current, signal, codeJournal, codeHistoryFiles,
    lookup: game => previewSource.query(game), listProfiles: profiles.listPreviewRedeemProfiles,
    async readBinding({ qq, profileId }, game, active) {
      await verify(); active?.throwIfAborted();
      const account = await profiles.previewRedeemAccount(qq, profileId, game);
      const accountId = account && previewRedeemIdentity(account);
      if (accountId) return { accountId, selectedUid: account!.selectedUid,
        recordedRole: recordedPreviewRole(account!.recordedRoles, account!.selectedUid, game) };
    }, readRoles,
  });
  const international = createInternationalRedeemRunner(profiles, transport, { journal: join(root, 'redeemCodes', 'international-auto.json'),
    signal, current, notify: (profile, reply, active, check) => notify(profile.profileId, reply, active, check) });
  const available = createCnAvailableRedeemRunner({ journal: join(root, 'redeemCodes', 'cn-available-auto.json'), signal, current, codeJournal, codeHistoryFiles,
    lookup: availableSource.query, listProfiles: () => profiles.listPreviewRedeemProfiles(signal), readRoles });
  const manual = createManualRedeemCommand(profiles, codeJournal, signal, transport, { profileScope: scope, historyFiles: codeHistoryFiles });
  const wallet = createCloudGenshinWalletQuery({ readDomesticCloud: profiles.domesticCloudGenshin, readProfile: profiles.checkinSettings,
    transport: transport, profileScope: scope });
  const delivery = (context: CommandContext) => (context as CommandContext & { protocolDelivery?: ProtocolBusinessDelivery }).protocolDelivery;
  const enableRedeem = async (context: CommandContext) => !!delivery(context)?.available && await delivery(context)!.subscribe({
    key: 'common-redeem', scope: 'principal', type: 'qqbot-common-redeem', intervalMs: 30 * 60_000, payload: { version: 1 } });
  const afterRedeem = async (context: CommandContext) => {
    const profilesLeft = await profiles.listPreviewRedeemProfiles(signal);
    if (!profilesLeft.some(profile => profile.games.length)) await delivery(context)?.unsubscribe('common-redeem', 'principal');
  };
  const balance = createMiyousheBalanceQuery(undefined, transport, { profileScope: scope });
  const cookieStatus = createAccountCookieStatus(profiles, createProfileHoyoClient(profiles, transport), { profileScope: scope });
  const status = checkinStatus(undefined, { profileScope: scope });
  const unregister = checkinUnregistration(undefined, scheduler.reconcileExistingPlans, { profileScope: scope });
  const personal: CommandModule = { name: '@lotus-yunzai/qqbot-personal-business', commands: {}, async fallback(_message, context) {
    if (!accepts(context)) return;
    const targetBinding = /^#(?:绑定|设置|切换)(?:通知群|签到通知群|本群通知)([1-9]\d{0,2})?$/u.exec(context.normalizedMessage);
    const preference = /^#设置通知(私聊|群聊)([1-9]\d{0,2})?$/u.exec(context.normalizedMessage);
    if (targetBinding || preference) {
      const id = Number(targetBinding?.[1] ?? preference?.[2] ?? 1);
      if (id > MAX_PROFILE_ID) return $t("lib.qqbot-common-business.invalid-profile");
      const targetType = targetBinding || preference?.[1] === '群聊' ? 'group' : 'private';
      if (context.message_type !== targetType) return targetType === 'group'
        ? $t("lib.qqbot-common-business.group-target-required") : $t("lib.qqbot-common-business.private-target-required");
      const target = delivery(context);
      if (!target?.available) return $t("lib.qqbot-common-business.target-unavailable");
      await verify();
      const state = await profiles.checkinSettings(scope.owner, id);
      if (!state.loggedIn) return $t("lib.qqbot-common-business.login-required", { id });
      const subscribed = await target.subscribe({ key: 'common-checkin', scope: 'principal', type: 'qqbot-common-checkin', intervalMs: 60_000, payload: { version: 1 } });
      await verify();
      if (subscribed && (await profiles.listPreviewRedeemProfiles(signal)).some(profile => profile.games.length)) {
        const redeem = await target.subscribe({ key: 'common-redeem', scope: 'principal', type: 'qqbot-common-redeem', intervalMs: 30 * 60_000, payload: { version: 1 } });
        if (!redeem) return $t("lib.qqbot-common-business.partial-target-update");
      }
      await verify();
      return subscribed ? $t("lib.qqbot-common-business.target-updated", { target: $t(`lib.qqbot-common-business.target-${targetType}`) }) : $t("lib.qqbot-common-business.target-update-failed");
    }
    if (context.normalizedMessage === '#签到状态') {
      const message = await status(scope.owner, { isCurrent: scope.current });
      const target = await delivery(context)?.describe?.('common-checkin', 'principal');
      await verify();
      const targetName = target && $t(`lib.qqbot-common-business.target-${target.kind}`);
      return message && target ? `${message}\n${$t("lib.qqbot-common-business.target-status", { target: targetName! })}` : message;
    }
    if (context.normalizedMessage === '#删除签到') {
      const result = await unregister(scope.owner, { signal, isCurrent: scope.current });
      await reconcileCommonCheckinSubscription(context, profiles); return result;
    }
    const balanceId = miyousheBalanceProfile(context.normalizedMessage);
    if (balanceId !== undefined) return balance(scope.owner, balanceId, signal);
    if (matchesAccountCookieStatus(context.normalizedMessage)) return cookieStatus({ user: scope.owner, signal, isCurrent: scope.current });
    const removeGame = matchGameLoginRemoval(context.normalizedMessage);
    if (removeGame) return removeSelectedGameLogin(profiles, removeGame, { user: scope.owner, signal, isCurrent: scope.current, profileScope: scope });
    const command = matchGameProfileCommand(context.normalizedMessage);
    if (command) return command.kind === 'list'
      ? profileList(command, { user: scope.owner, signal, isCurrent: () => current() && accepts(context),
        verifySession: async () => { await verify(); if (!accepts(context)) throw new DOMException('profile-list-context-revoked', 'AbortError'); },
        privateFriend: context.message_type === 'private' && context.protocolMessage?.scope.adapter === 'qqbot' &&
          context.protocolMessage.conversation.kind === 'private' && context.protocolMessage.conversation.transportKind === 'c2c' })
      : profileCommands(command, { user: scope.owner, signal, isCurrent: scope.current });
    const named = namedCheckinCommand(context.normalizedMessage);
    if (named) return checkin.runNamed(scope.owner, named, { signal, verifySession: verify, notify: message => context.reply?.(message) });
    const id = cloudWalletProfile(context.normalizedMessage);
    if (id !== undefined && id !== null) return wallet(scope.owner, id, signal);
  } };
  const taskModule: CommandModule & { protocolTasks: Record<string, ProtocolBusinessTaskHandler> } = {
    name: '@lotus-yunzai/qqbot-common-tasks', commands: {}, protocolTasks: {
      'qqbot-common-redeem': context => taskContext.run(context, async () => {
        await verify(); context.signal.throwIfAborted(); await preview.scan(AbortSignal.any([signal, context.signal]));
        context.signal.throwIfAborted(); await international.run(); context.signal.throwIfAborted(); await available.run();
      }),
      'qqbot-common-checkin': context => taskContext.run(context, async () => { await verify(); context.signal.throwIfAborted(); await scheduler.runPlanCatchUp(); await scheduler.runDue(); }),
    },
  };
  const modules: readonly CommandModule[] = [taskModule, personal, accounts,
    dailyNoteCommands(undefined, signal, transport, { ...options.dailyNote, profileScope: scope }),
    checkinRegistrationCommands(undefined, signal, { profileScope: scope, canRegister: accepts,
      addRegisteredProfile: scheduler.addRegisteredProfile, viewProfile }),
    checkinProfileCommands(undefined, signal, { profileScope: scope, reconcilePlans: scheduler.reconcileExistingPlans, viewProfile }),
    checkinPlanCommands(profiles, scheduler, signal, { profileScope: scope, canGenerate: accepts, canRunDue: accepts }),
    checkinAuditCommands(audit, signal, { profileScope: scope }),
    deviceCommands(undefined, signal, (id, context) => viewProfile(id, context), undefined, { transport: transport, profileScope: scope }),
    hoyoLabProfileCommands(undefined, signal, { viewProfile, transport: transport, profileScope: scope }),
    cloudProfileCommands({ signal, viewProfile, readProfile: profiles.checkinSettings, saveToken: profiles.saveCloudToken,
      setEnabled: profiles.setCloudGameEnabled, activate: (qq, id, game, active, verify) => activateCloudGame(profiles, createProfileHoyoClient(profiles, transport), qq, id, game, active, verify), transport: transport, profileScope: scope }),
    redeemCodeCommands(previewOptions, previewSource, { profiles, signal, profileScope: scope, canRegister: accepts, hasHistory: preview.hasHistory, beforeEnable: enableRedeem, afterConfigure: afterRedeem }, manual, availableSource), checkin];
  return { modules, defaults, checkin, schedules, audit, scheduler, preview, international, available, signal,
    async dispatchNamed(message: string, context: MessageFallbackContext) {
      if (!accepts(context)) return;
      return personal.fallback?.(message, context);
    },
    async dispatch(message: string, context: MessageFallbackContext) {
      if (!accepts(context)) return;
      for (const module of modules) {
        const [name, argument = ''] = message.split(/\s+(.*)/su);
        const handler = module.commands[name!];
        const reply = handler ? await handler(argument, context) : await module.fallback?.(message, context);
        await verify(); if (reply !== undefined) return reply;
      }
    },
    async tick() { await verify(); await scheduler.runPlanCatchUp(); return scheduler.runDue(); },
    async scanRedeem() { await verify(); await preview.scan(signal); await international.run(); await available.run(); },
    close() { local.abort(new DOMException('qqbot-common-business-closed', 'AbortError')); void scheduler.stop(); },
  };
}
