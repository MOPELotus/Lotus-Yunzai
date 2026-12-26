import { randomBytes } from "node:crypto";
import { createProfileStore, MAX_PROFILE_ID, ProfileError, type ProfileRequestContext } from "@lotus-yunzai/account";
import { createTranslator } from "../packages/i18n/index.ts";
import messageCatalog from "../i18n/zh-CN.json";
import {
  HoYoLabResignCardError, openHoYoLabGenshinResignCards,
  type HoYoLabResignCardInfo, type HoYoLabResignCardTask,
} from "../packages/hoyo-client/hoyolab-resign-card.ts";
import type { HoyoTransport } from "../packages/hoyo-client/credentials.ts";
import { accountCommandIdentity, accountCommandStore, guardAccountCommandModule } from "./account-command-scope.ts";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type GameCommandIdentity } from "./scoped-business-identity.ts";
import type { CommandModule } from "./commands.ts";

const $t = createTranslator("core", messageCatalog.messages);
const prefix = "lib.hoyolab-resign-card-commands.";
const lifetime = 5 * 60_000;
const taskStatusNames: Readonly<Record<string, string>> = { TT_Ready: "taskReady", TT_Done: "taskDone", TT_Award: "taskAward" };
const grammar = /^#国际服原神(补签卡(?:任务|帮助)?|领取补签卡\s+([1-9]\d{0,9})|使用补签卡|确认补签卡\s+([a-f0-9]{12}))(?:\s+档案\s*([1-9]\d{0,2}))?$/iu;

export function matchHoYoLabResignCardCommand(message: string) {
  const match = grammar.exec(message.trim().replace(/^＃/u, "#"));
  if (!match) return;
  const profileId = Number(match[4] || 1);
  if (match[2]) return { kind: "claim", id: Number(match[2]), profileId } as const;
  if (match[3]) return { kind: "confirm", code: match[3].toLowerCase(), profileId } as const;
  return { kind: match[1] === "使用补签卡" ? "resign" : match[1] === "补签卡任务" ? "tasks" :
    match[1] === "补签卡帮助" ? "help" : "status", profileId } as const;
}

interface Pending {
  readonly kind: "claim" | "resign";
  readonly code: string; readonly createdAt: number; readonly revision: string; readonly accountKey: string;
  readonly sourceRole: string; readonly info: HoYoLabResignCardInfo; readonly task?: HoYoLabResignCardTask;
}
const roleKey = (source: ProfileRequestContext) => JSON.stringify([source.role.uid, source.role.region, source.role.gameBiz]);
const accountKey = (source: ProfileRequestContext) => JSON.stringify([source.international?.realm, source.international?.accountId]);

export function hoyoLabResignCardCommands(directory: string | undefined, lifecycle: AbortSignal, {
  profileScope, profiles: providedProfiles, transport = fetch, now = Date.now,
}: {
  readonly profileScope?: GameCommandIdentity;
  readonly profiles?: ReturnType<typeof createProfileStore>;
  readonly transport?: HoyoTransport;
  readonly now?: () => number;
} = {}): CommandModule {
  if (profileScope && !isScopedBusinessIdentity(profileScope)) throw new TypeError("hoyolab-resign-scope-invalid");
  const profiles = profileScope ? accountCommandStore(directory, profileScope) : providedProfiles ?? accountCommandStore(directory);
  const pending = new Map<string, Pending>(), active = new Set<string>(), sessions = new WeakMap<AbortSignal, string>();
  lifecycle.addEventListener("abort", () => pending.clear(), { once: true });

  async function readSource(owner: string, profileId: number) {
    const contexts = await profiles.requestContexts(owner, profileId, ["gs"]);
    const source = contexts.find(item => item.game === "gs" && item.role.gameBiz === "hk4e_global" && item.international);
    if (!source) throw new HoYoLabResignCardError("invalid-input");
    return source;
  }
  function taskStatus(task: HoYoLabResignCardTask) {
    return $t(prefix + (taskStatusNames[task.status] ?? "taskUnknown"), { status: task.status });
  }
  const module: CommandModule = {
    name: "@lotus-yunzai/hoyolab-resign-card", commands: {},
    fallbackFeatures(context) { return matchHoYoLabResignCardCommand(context.normalizedMessage) ? ["HoYoLAB"] : []; },
    async fallback(_message, context) {
      const command = matchHoYoLabResignCardCommand(context.normalizedMessage);
      if (!command) return;
      if (command.kind === "help") return "https://www.lotusshared.cn/yunzai/";
      const identity = accountCommandIdentity(context, profileScope);
      const scope = isScopedBusinessIdentity(profileScope) ? profileScope : undefined;
      if (lifecycle.aborted || identity?.signal?.aborted) return;
      if (context.message_type !== "private" || context.isDelegated || !identity?.signal ||
          scope && context.protocolMessage && !matchesScopedBusinessIdentity(scope, context.protocolMessage)) return $t(prefix + "privateOnly");
      if (command.profileId < 1 || command.profileId > MAX_PROFILE_ID) return $t(prefix + "invalidProfile");
      const signal = AbortSignal.any([lifecycle, identity.signal]);
      let sessionKey: string;
      if (scope) sessionKey = JSON.stringify([scope.realmKey, identity.owner, scope.conversationKey, scope.authRevision, command.profileId]);
      else {
        let key = sessions.get(identity.signal);
        if (!key) { key = randomBytes(16).toString("hex"); sessions.set(identity.signal, key); }
        sessionKey = JSON.stringify([identity.owner, key, command.profileId]);
      }
      let lock: string | undefined, dispatched = false, accepted = false;
      try {
        const source = await readSource(identity.owner, command.profileId), loginKey = accountKey(source), sourceRole = roleKey(source);
        const verifyProfile = async () => {
          signal.throwIfAborted();
          await identity.verify();
          const live = await readSource(identity.owner, command.profileId);
          if (live.revision !== source.revision || accountKey(live) !== loginKey || roleKey(live) !== sourceRole) {
            throw new ProfileError("changed", "hoyolab-resign-profile-changed");
          }
          signal.throwIfAborted();
        };
        await verifyProfile();
        if (active.has(loginKey)) return $t(prefix + "busy");
        active.add(loginKey); lock = loginKey;
        for (const [key, value] of pending) if (now() - value.createdAt >= lifetime) pending.delete(key);
        const observedTransport: HoyoTransport = (url, init) => {
          if (init.method?.toUpperCase() === "POST") dispatched = true;
          return transport(url, init);
        };
        const session = openHoYoLabGenshinResignCards(source, observedTransport, { signal, verifyProfile });
        if (command.kind === "status") {
          const info = await session.readInfo();
          return $t(prefix + "status", { cards: info.cards, cost: info.cost, missed: info.missedDays,
            daily: info.resignsToday, dailyLimit: info.dailyLimit, monthly: info.resignsThisMonth,
            monthlyLimit: info.monthlyLimit, ready: $t(prefix + (info.canResign ? "readyYes" : "readyNo")) });
        }
        if (command.kind === "tasks") {
          const tasks = await session.readTasks();
          return tasks.length ? $t(prefix + "tasks", { tasks: tasks.map(task => $t(prefix + "taskLine", {
            id: task.id, name: task.name, status: taskStatus(task),
          })).join("\n") }) : $t(prefix + "noTasks");
        }
        if (command.kind === "claim" || command.kind === "resign") {
          pending.delete(sessionKey);
          const info = await session.readInfo();
          const task = command.kind === "claim" ? (await session.readTasks()).find(item => item.id === command.id && item.status === "TT_Done") : undefined;
          if (command.kind === "claim" ? !task : !info.canResign) return $t(prefix + "notReady");
          await verifyProfile();
          const code = randomBytes(6).toString("hex");
          if (pending.size >= 128) pending.delete(pending.keys().next().value!);
          pending.set(sessionKey, { kind: command.kind, code, createdAt: now(), revision: source.revision,
            accountKey: loginKey, sourceRole, info, ...(task && { task }) });
          return command.kind === "claim" ? $t(prefix + "prepareClaim", { id: task!.id, name: task!.name,
            cards: info.cards, code, profile: command.profileId }) : $t(prefix + "prepareResign", {
            cards: info.cards, cost: info.cost, missed: info.missedDays, code, profile: command.profileId,
          });
        }
        const prepared = pending.get(sessionKey);
        if (!prepared || prepared.code !== command.code || now() - prepared.createdAt >= lifetime) return $t(prefix + "confirmInvalid");
        pending.delete(sessionKey);
        if (prepared.revision !== source.revision || prepared.accountKey !== loginKey || prepared.sourceRole !== sourceRole) return $t(prefix + "changed");
        const info = await session.readInfo();
        if (JSON.stringify(info) !== JSON.stringify(prepared.info)) return $t(prefix + "changed");
        if (prepared.kind === "claim") {
          const task = (await session.readTasks()).find(item => item.id === prepared.task?.id && item.status === "TT_Done");
          if (!task || JSON.stringify(task) !== JSON.stringify(prepared.task)) return $t(prefix + "changed");
          await verifyProfile();
          await session.claimTask(task.id, { confirm: true });
        } else {
          if (!info.canResign) return $t(prefix + "notReady");
          await verifyProfile();
          await session.resign({ confirm: true });
        }
        accepted = true;
        const after = await session.readInfo();
        if (prepared.kind === "claim") {
          const afterTask = (await session.readTasks()).find(item => item.id === prepared.task?.id);
          return afterTask?.status === "TT_Award" || after.cards > info.cards ?
            $t(prefix + "claimDone", { id: prepared.task!.id, cards: after.cards }) : $t(prefix + "acceptedPending");
        }
        return after.resignsThisMonth === info.resignsThisMonth + 1 ?
          $t(prefix + "resignDone", { cards: after.cards, monthly: after.resignsThisMonth }) : $t(prefix + "acceptedPending");
      } catch (error) {
        if (signal.aborted || !identity.current()) return;
        if (accepted) return $t(prefix + "acceptedPending");
        if (dispatched) return $t(prefix + "unknownOutcome");
        if (error instanceof ProfileError && error.code === "changed") return $t(prefix + "changed");
        if (error instanceof HoYoLabResignCardError && error.reason === "invalid-input" || error instanceof ProfileError) return $t(prefix + "osRequired");
        if (error instanceof HoYoLabResignCardError && ["not-ready", "already-attempted"].includes(error.reason)) return $t(prefix + "notReady");
        return $t(prefix + "error");
      } finally { if (lock) active.delete(lock); }
    },
  };
  return guardAccountCommandModule(module, profileScope);
}
