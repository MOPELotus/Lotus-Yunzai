import type { QqBotGuildMuteGrant, QqBotGuildMuteOptions } from "../../adapters/qqbot/index.ts";
import { createTranslator } from "../../packages/i18n/index.ts";
import guildScheduleCatalog from "../../i18n/zh-CN.json";
const $t = createTranslator("core", guildScheduleCatalog.messages);
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createRoleJsonArchive, type AcquireRoleArchiveLock } from '@lotus-yunzai/storage';
import type { CommandModule, MessageFallbackContext } from '../commands.ts';
import type { ProtocolBusinessTaskHandler } from '../protocol-business-tasks.ts';
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from '../scoped-business-identity.ts';
import { protocolConversationKey, type ProtocolIncomingMessage, type ProtocolScopeOperationResult } from './optional-protocol.ts';

// Use the same cron-parser implementation as the existing host scheduling engine.
const parser = createRequire(import.meta.resolve('node-schedule'))('cron-parser') as {
  parseExpression(expression: string, options: { tz: string; currentDate: Date }): { prev(): { toDate(): Date }; next(): { toDate(): Date } };
};
const type = 'qqbot.guild-mute-schedule';
const key = (enabled: boolean) => `guild-mute:${enabled ? 'on' : 'off'}`;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
interface Payload {
  readonly version: 1;
  readonly id: string;
  readonly cron: string;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly grant: QqBotGuildMuteGrant;
}
interface RecordState { readonly id: string; readonly cron: string; readonly enabled: boolean; readonly createdAt: number; readonly active: boolean; readonly lastClaimedAt?: number; readonly outcome?: string }
interface Document { readonly version: 1; readonly entries: Readonly<Record<string, RecordState>> }
interface Pending { readonly token: string; readonly at: number; readonly enabled: boolean; readonly cron?: string; readonly cancel?: true }
export interface QqBotGuildScheduleOptions {
  readonly profileScope: ScopedBusinessIdentity;
  readonly signal: AbortSignal;
  readonly lockFile: AcquireRoleArchiveLock;
  /** Verifies current actor and Bot guild administrator roles and the host operator allowlist. */
  readonly authorize: (message: ProtocolIncomingMessage, signal: AbortSignal) => Promise<boolean>;
  /** Only a confirmed current command may mint a grant for a fixed guild.mute-all operation. */
  readonly issueGrant: (message: ProtocolIncomingMessage, operation: QqBotGuildMuteOptions, signal: AbortSignal) => Promise<QqBotGuildMuteGrant | undefined>;
  /** Grant execution must re-read both guild memberships and current host configuration before writing. */
  readonly executeGrant: (grant: QqBotGuildMuteGrant, operation: QqBotGuildMuteOptions, signal: AbortSignal) => Promise<ProtocolScopeOperationResult>;
  readonly clock?: () => number;
  /** Original scheduler skips missed invocations; default permits only the normal one-minute worker interval. */
  readonly catchUpMs?: number;
}
export function normalizeQqBotGuildMuteCron(input: string): string | undefined {
  const clock = /^(\d{1,2})[:：](\d{1,2})$/u.exec(input.trim());
  let cron = input.trim().replace(/[ \t]+/gu, ' ');
  if (clock) { const hour=Number(clock[1]),minute=Number(clock[2]);if(hour>23||minute>59)return;cron=`0 ${minute} ${hour} * * *`; }
  if (cron.length>160 || /[^A-Za-z0-9*?,/#\- ]/u.test(cron)) return;
  const fields=cron.split(' ');if(fields.length!==6||!/^\d{1,2}$/u.test(fields[0]!)||Number(fields[0])>59)return;
  try { parser.parseExpression(cron,{tz:'Asia/Shanghai',currentDate:new Date()}).next();return cron; } catch { return; }
}
function decode(value: unknown): Document {
  if (value===null || value===undefined) return {version:1,entries:{}};
  if(!object(value)||value.version!==1||!object(value.entries))throw Error('guild-schedule-journal-invalid');
  for(const [mode,row] of Object.entries(value.entries)) {
    if(!['on','off'].includes(mode)||!object(row)||typeof row.id!=='string'||!/^[a-f0-9]{32}$/u.test(row.id)||
      typeof row.cron!=='string'||!normalizeQqBotGuildMuteCron(row.cron)||typeof row.enabled!=='boolean'||typeof row.active!=='boolean'||
      typeof row.createdAt!=='number'||!Number.isFinite(row.createdAt)||(row.lastClaimedAt!==undefined&&(typeof row.lastClaimedAt!=='number'||!Number.isFinite(row.lastClaimedAt))))throw Error('guild-schedule-journal-invalid');
  }
  return value as unknown as Document;
}
function payload(input: unknown): Payload | undefined {
  if(!object(input)||input.version!==1||typeof input.id!=='string'||!/^[a-f0-9]{32}$/u.test(input.id)||typeof input.cron!=='string'||
    normalizeQqBotGuildMuteCron(input.cron)!==input.cron||typeof input.enabled!=='boolean'||typeof input.createdAt!=='number'||!Number.isFinite(input.createdAt)||input.grant===undefined)return;
  return input as unknown as Payload;
}
export function qqBotGuildScheduleAuthority(scope: ScopedBusinessIdentity): string {
  return createHash('sha256').update(JSON.stringify(['lotus-qqbot-guild-authority-v1',scope.realmKey,scope.owner,scope.protocolActor,scope.conversationKey,scope.authRevision])).digest('hex');
}
export function createQqBotGuildSchedule(options: QqBotGuildScheduleOptions) {
  const scope=options.profileScope;
  if(!isScopedBusinessIdentity(scope)||!scope.current())throw new DOMException('guild-schedule-scope-invalid','AbortError');
  const closed=new AbortController(),signal=AbortSignal.any([options.signal,scope.signal,closed.signal]);
  const now=options.clock??Date.now,catchUp=options.catchUpMs??60_000;
  if(!Number.isSafeInteger(catchUp)||catchUp<60_000||catchUp>86_400_000)throw TypeError('guild-schedule-catch-up-invalid');
  const directory=join(scope.dataRoot,'guild-schedule',createHash('sha256').update(scope.conversationKey).digest('hex'));
  const archive=createRoleJsonArchive(directory,options.lockFile,{subject:$t("lib.qqbot-guild-schedule.subject"),lockSuffix:'guild-schedule',maxBytes:16_384,rejectNull:true,
    scopedOwner:{owner:scope.owner,current:()=>scope.current()&&!signal.aborted,signal}});
  let pending:Pending|undefined;
  const verify=async(active:AbortSignal=signal)=>{signal.throwIfAborted();active.throwIfAborted();await scope.verify();if(!scope.allows('host-maintenance'))throw new DOMException('guild-schedule-permission-revoked','AbortError');};
  const target={qq:scope.owner,uid:'1'};
  const authority=()=>qqBotGuildScheduleAuthority(scope);
  const grantMatches=(grant:QqBotGuildMuteGrant,enabled:boolean)=>{try{return object(grant)&&grant.actor===scope.protocolActor&&grant.authority===authority()&&grant.seconds===(enabled?86400:0)&&protocolConversationKey(grant)===scope.conversationKey;}catch{return false;}};
  const guild=(message:ProtocolIncomingMessage)=>message.conversation.kind==='channel'&&message.conversation.transportKind==='guild'&&!!message.conversation.parentId;
  const accepts=(context:MessageFallbackContext)=>!context.isDelegated&&!!context.protocolMessage&&guild(context.protocolMessage)&&
    context.profileOwner===scope&&matchesScopedBusinessIdentity(scope,context.protocolMessage)&&scope.allows('host-maintenance')&&!signal.aborted;
  async function update<T>(active:AbortSignal,apply:(document:Document)=>{document?:Document;result:T}) {
    return archive.update(target,()=>verify(active),value=>apply(decode(value)));
  }
  const worker:ProtocolBusinessTaskHandler=async context=>{
    const task=payload(context.payload);if(!task||!grantMatches(task.grant,task.enabled))return;await verify(context.signal);
    const at=now();if(at<task.createdAt)return;
    const occurrence=parser.parseExpression(task.cron,{tz:'Asia/Shanghai',currentDate:new Date(at+1)}).prev().toDate().getTime();
    if(occurrence<task.createdAt||at-occurrence>catchUp)return;
    const mode=task.enabled?'on':'off';
    const claimed=await update(context.signal,document=>{
      const previous=document.entries[mode];
      if(!previous?.active||previous.id!==task.id||previous.cron!==task.cron||previous.enabled!==task.enabled||
        (previous.lastClaimedAt??-1)>=occurrence)return {result:false};
      return {document:{version:1,entries:{...document.entries,[mode]:{...previous,lastClaimedAt:occurrence,outcome:'started'}}},result:true};
    });if(!claimed)return;
    // The durable claim intentionally survives unknown/throw: a restart never replays an uncertain write.
    let outcome:ProtocolScopeOperationResult;
    try {await verify(context.signal);outcome=await options.executeGrant(task.grant,{seconds:task.enabled?86400:0,authority:authority()},AbortSignal.any([signal,context.signal]));}
    catch {outcome={status:'unknown'};}
    await verify(context.signal);
    await update(context.signal,document=>{
      const row=document.entries[mode];if(!row||row.id!==task.id||row.lastClaimedAt!==occurrence)return {result:undefined};
      return {document:{version:1,entries:{...document.entries,[mode]:{...row,outcome:outcome.status}}},result:undefined};
    });
    if(outcome.status!=='ok')await context.notify(outcome.status==='unknown'?$t("lib.qqbot-guild-schedule.unknown"):$t("lib.qqbot-guild-schedule.failed"));
  };
  async function dispatch(message:string,context:MessageFallbackContext):Promise<string|undefined> {
    const text=message.trim(),make=/^#(?:设置)?定时(禁言|解禁)\s*(.*)$/u.exec(text),cancel=/^#取消定时(禁言|解禁)$/u.exec(text),confirm=/^#(确认|取消)频道定时\s+([a-f0-9]{12})$/u.exec(text);
    if(!make&&!cancel&&!confirm&&text!=='#定时禁言任务')return;
    if(!accepts(context))return $t("lib.qqbot-guild-schedule.scope-required");
    const incoming=context.protocolMessage!;await verify();
    if(!await options.authorize(incoming,signal))return $t("lib.qqbot-guild-schedule.permission-required");await verify();
    if(text==='#定时禁言任务'){
      const document=decode(await archive.read(scope.owner,'1'));
      if(!context.protocolDelivery?.describe)return $t("lib.qqbot-guild-schedule.status-unavailable");
      const rows:string[]=[];
      for(const enabled of [true,false]) {
        const current=await context.protocolDelivery.describe(key(enabled),'guild-singleton',type);await verify();
        if(!current)continue;
        const mode=$t(enabled?"lib.qqbot-guild-schedule.mode-on":"lib.qqbot-guild-schedule.mode-off"),row=document.entries[enabled?'on':'off'];
        if(current.owned===false){rows.push($t("lib.qqbot-guild-schedule.foreign-plan",{mode}));continue;}
        if(current.owned!==true){rows.push($t("lib.qqbot-guild-schedule.status-unavailable"));continue;}
        rows.push(row?.active?$t("lib.qqbot-guild-schedule.row",{mode,cron:row.cron}):$t("lib.qqbot-guild-schedule.missing-local-plan",{mode}));
      }
      return rows.length?rows.join('\n'):$t("lib.qqbot-guild-schedule.empty");
    }
    if(confirm){
      const request=pending;pending=undefined;
      if(!request||request.token!==confirm[2]||now()-request.at>120_000||now()<request.at)return $t("lib.qqbot-guild-schedule.expired");
      if(confirm[1]==='取消')return $t("lib.qqbot-guild-schedule.cancel-change");
      const delivery=context.protocolDelivery;if(!delivery?.available)return $t("lib.qqbot-guild-schedule.unavailable");
      const mode=request.enabled?'on':'off';
      if(request.cancel){
        const removed=await delivery.unsubscribe(key(request.enabled),'guild-singleton',type);await verify();
        if(!removed)return $t("lib.qqbot-guild-schedule.cancel-unknown");
        await update(signal,document=>({document:{version:1,entries:Object.fromEntries(Object.entries(document.entries).filter(([name])=>name!==mode))},result:undefined}));
        return $t("lib.qqbot-guild-schedule.cancelled");
      }
      const grant=await options.issueGrant(incoming,{seconds:request.enabled?86400:0,authority:authority()},signal);await verify();if(grant===undefined||!grantMatches(grant,request.enabled))return $t("lib.qqbot-guild-schedule.grant-failed");
      const task:Payload={version:1,id:randomBytes(16).toString('hex'),cron:request.cron!,enabled:request.enabled,createdAt:now(),grant};
      const subscribed=await delivery.subscribe({key:key(task.enabled),scope:'guild-singleton',type,intervalMs:60_000,payload:task});await verify();
      if(!subscribed)return $t("lib.qqbot-guild-schedule.save-failed");
      try {await update(signal,document=>({document:{version:1,entries:{...document.entries,[mode]:{id:task.id,cron:task.cron,enabled:task.enabled,createdAt:task.createdAt,active:true}}},result:undefined}));}
      catch(error){await delivery.unsubscribe(key(task.enabled),'guild-singleton',type).catch(()=>false);throw error;}
      return $t("lib.qqbot-guild-schedule.enabled", { mode: $t(task.enabled ? "lib.qqbot-guild-schedule.mode-on" : "lib.qqbot-guild-schedule.mode-off"), cron: task.cron });
    }
    const enabled=(make?.[1]??cancel?.[1])==='禁言',cron=make?normalizeQqBotGuildMuteCron(make[2]!):undefined;
    if(make&&!cron)return $t("lib.qqbot-guild-schedule.cron-invalid");
    const token=randomBytes(6).toString('hex');pending={token,at:now(),enabled,...(cancel?{cancel:true}:{cron})};
    return $t("lib.qqbot-guild-schedule.confirmation", { change: $t(cancel ? "lib.qqbot-guild-schedule.change-cancel" : "lib.qqbot-guild-schedule.change-set"), mode: $t(enabled ? "lib.qqbot-guild-schedule.mode-on" : "lib.qqbot-guild-schedule.mode-off"), cron: cron ? `：${cron}` : "", token });
  }
  const module:CommandModule={name:'@lotus-yunzai/qqbot-guild-schedule',commands:{},fallback:dispatch,protocolTasks:{[type]:worker}};
  return {module,dispatch,worker,close(){pending=undefined;closed.abort();}};
}
