import { claimQqBotDelegatedExecution, type QqBotDelegatedLease, type QqBotExecuteSession } from "./qqbot-execute.ts";
import { createQqBotDelegatedOriginalRegistry } from "./qqbot-delegated-original.ts";
import { createHash } from "node:crypto";
import type { QqBotGroupProfileProvider } from "./qqbot-group-profiles.ts";
import { join } from "node:path";
import { withGameCommandProfiles, type GameCommandProfiles } from "../../packages/account/index.ts";
import type { HoyoTransport } from "../../packages/hoyo-client/credentials.ts";
import type { AcquireRoleArchiveLock } from "../../packages/storage/index.ts";
import { CommandRegistry, sendCommandReply, type CommandContext, type CommandModule, type CommandReply, type MessageFallbackContext } from "../commands.ts";
import { createGameProfileDefaults } from "../game-profile-defaults.ts";
import type { MessageEvent } from "../messages.ts";
import { isScopedBusinessIdentity, matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../scoped-business-identity.ts";
import type { ProtocolBusinessTaskHandler } from "../protocol-business-tasks.ts";
import type { ProtocolIncomingMessage } from "./optional-protocol.ts";
import type { QqBotCommonBusinessOptions } from "./qqbot-common-business.ts";

type BusinessEvent=MessageEvent&Pick<MessageFallbackContext,"characterGallerySignal"|"readCharacterGalleryImages">&Partial<Pick<MessageFallbackContext,"normalizedMessage">>;
type RuntimeContext=MessageFallbackContext|BusinessEvent;
type GameName="genshin"|"starrail"|"zzz"|"planet";
interface PrivateModule extends CommandModule {
  readonly protocolTasks?:Readonly<Record<string,ProtocolBusinessTaskHandler>>;
  dispose?():void|Promise<void>;
}
export interface QqBotBusinessModuleOptions {
  readonly signal:AbortSignal;readonly lockFile:AcquireRoleArchiveLock;
  readonly profileScope:ScopedBusinessIdentity;readonly hoyoTransport:HoyoTransport;
  readonly runtimeVersion?:{readonly version?:string;readonly revision?:string};readonly roleQFace:false;
  readonly groupProfiles?:QqBotGroupProfileProvider;
  readonly groupBusinessDirectory?:string;
}
interface CommonModule {
  readonly modules:readonly PrivateModule[];
  readonly defaults:{read(owner:string):Promise<GameCommandProfiles>};
  close():void|Promise<void>;
}
export interface QqBotBusinessRuntimeOptions {
  readonly signal:AbortSignal;
  readonly originals?: ReturnType<typeof createQqBotDelegatedOriginalRegistry>;
  readonly execute?:{authorize(event:MessageEvent,scope:ScopedBusinessIdentity,bind?:(scope:ScopedBusinessIdentity)=>void):QqBotExecuteSession|undefined};
  readonly resolveScope:(message:ProtocolIncomingMessage,signal:AbortSignal)=>Promise<ScopedBusinessIdentity|undefined>;
  readonly transport:HoyoTransport;readonly lockFile:AcquireRoleArchiveLock;
  readonly enabled?:Readonly<Record<string,boolean|undefined>>;
  readonly runtimeVersion?:QqBotBusinessModuleOptions["runtimeVersion"];
  readonly groupBusinessDirectory?:string;
  readonly groupProfiles?:(origin:ProtocolIncomingMessage,scope:ScopedBusinessIdentity)=>QqBotGroupProfileProvider|undefined|Promise<QqBotGroupProfileProvider|undefined>;
  readonly moduleFactories?:Readonly<Record<string,(options:QqBotBusinessModuleOptions)=>PrivateModule|Promise<PrivateModule>>>;
  readonly allowed?:(names:readonly string[],context:MessageEvent)=>boolean;
  readonly common?:Omit<QqBotCommonBusinessOptions,"profileScope"|"signal"|"transport"|"lockFile">;
  /** Trusted construction seams; default factories are the actual native game modules. */
  readonly factories?:Partial<Record<GameName,(options:QqBotBusinessModuleOptions)=>PrivateModule|Promise<PrivateModule>>> & {
    readonly common?:(options:QqBotCommonBusinessOptions)=>CommonModule|Promise<CommonModule>;
  };
}
const games:readonly GameName[]=["genshin","starrail","zzz","planet"];
async function gameModule(game:GameName,options:QqBotBusinessModuleOptions):Promise<PrivateModule>{
  const module=game==="genshin"?(await import("../../plugins/genshin/index.ts")).createModule(options)
    :game==="starrail"?(await import("../../plugins/starrail/index.ts")).createModule(options)
    :game==="zzz"?(await import("../../plugins/zzz/index.ts")).createModule(options)
    :(await import("../../plugins/planet/index.ts")).createModule(options);
  return {...module,name:`@lotus-yunzai/${game}`} as PrivateModule;
}
interface Entry {
  readonly scope:ScopedBusinessIdentity;readonly registry:CommandRegistry;
  readonly defaults:CommonModule["defaults"];readonly tasks:Map<string,ProtocolBusinessTaskHandler>;
  readonly originalFeatures:(game:import('../../packages/account/index.ts').Game,message:string,event:BusinessEvent)=>Promise<readonly string[]|undefined>;
  current():boolean;dispose():Promise<void>;
}
/** A private registry per authenticated conversation capability, never a QQ identity alias. */
export function createQqBotBusinessRuntime(options:QqBotBusinessRuntimeOptions){
  const entries=new Map<ScopedBusinessIdentity,Promise<Entry>>(),hooks=new Map<ScopedBusinessIdentity,()=>void>();
  const origins=new WeakMap<ScopedBusinessIdentity,ProtocolIncomingMessage>();
  const retiring=new Set<Promise<void>>(),lifetime=new AbortController();let closed=false;
  const originals=options.originals??createQqBotDelegatedOriginalRegistry({signal:AbortSignal.any([options.signal,lifetime.signal])});
  const retire=(pending:Promise<Entry>)=>{const closing=pending.then(entry=>entry.dispose(),()=>{});retiring.add(closing);void closing.finally(()=>retiring.delete(closing));return closing;};
  const active=(scope:ScopedBusinessIdentity)=>!closed&&!options.signal.aborted&&isScopedBusinessIdentity(scope)&&scope.current();
  function groupProvider(scope:ScopedBusinessIdentity):QqBotGroupProfileProvider|undefined{
    if(!options.groupProfiles)return;
    let ready:QqBotGroupProfileProvider|undefined,source:ProtocolIncomingMessage|undefined,pending:Promise<QqBotGroupProfileProvider|undefined>|undefined;
    const get=async()=>{
      const origin=origins.get(scope);if(!origin||!["group","channel"].includes(origin.conversation.kind)||!active(scope))return;
      if(origin!==source){source=origin;ready=undefined;const candidate=Promise.resolve(options.groupProfiles!(origin,scope));pending=candidate;
        try{const provider=await candidate;if(pending===candidate)ready=provider;return provider;}catch(error){if(pending===candidate)pending=undefined;throw error;}
      }
      return ready??pending;
    };
    const proxy:QqBotGroupProfileProvider={conversationKey:scope.conversationKey,stateKey:createHash("sha256").update(JSON.stringify([scope.realmKey,scope.conversationKey])).digest("hex"),
      get membership(){return ready?.membership;},get complete(){return ready?.complete??false;},current:()=>active(scope)&&!!origins.get(scope)&&(!ready||ready.current()),
      verify:async()=>{const provider=await get();if(!provider)throw new DOMException("qqbot-group-unavailable","AbortError");await provider.verify();},
      list:async(game,query)=>{const provider=await get();return provider?.list(game,query);},
      isVisible:async(game,owner)=>{const provider=await get();return provider?provider.isVisible(game,owner):false;},
      setVisibility:async(game,enabled)=>{const provider=await get();return provider?provider.setVisibility(game,enabled):false;},
      groupEnabled:async(game,feature)=>{const provider=await get();return provider?provider.groupEnabled(game,feature):false;},
      setGroupEnabled:async(game,enabled,feature)=>{const provider=await get();return provider?provider.setGroupEnabled(game,enabled,feature):false;},
    };return Object.freeze(proxy);
  }
  async function createEntry(scope:ScopedBusinessIdentity):Promise<Entry>{
    const controller=new AbortController(),signal=AbortSignal.any([options.signal,scope.signal,controller.signal,lifetime.signal]);
    const modules:PrivateModule[]=[];let common:CommonModule|undefined,disposed=false;
    const dispose=async()=>{if(disposed)return;disposed=true;controller.abort();await Promise.allSettled([...modules.map(module=>Promise.resolve().then(()=>module.dispose?.())),Promise.resolve().then(()=>common?.close())]);};
    try{
      await scope.verify();signal.throwIfAborted();
      const transport:HoyoTransport=async(url,init)=>{await scope.verify();signal.throwIfAborted();return options.transport(url,{...init,signal:AbortSignal.any([signal,...(init?.signal?[init.signal]:[])])});};
      if(options.enabled?.common!==false){
        const factory=options.factories?.common??(async (args:QqBotCommonBusinessOptions)=>(await import("./qqbot-common-business.ts")).createQqBotCommonBusiness(args));
        common=await factory({...options.common,profileScope:scope,signal,transport,lockFile:options.lockFile});modules.push(...common.modules);
      }
      for(const game of games){
        signal.throwIfAborted();if(options.enabled?.[game]===false)continue;
        const args:QqBotBusinessModuleOptions={signal,lockFile:options.lockFile,profileScope:scope,hoyoTransport:transport,runtimeVersion:options.runtimeVersion,roleQFace:false,groupProfiles:groupProvider(scope),groupBusinessDirectory:options.groupBusinessDirectory};
        modules.push(await (options.factories?.[game]??((args:QqBotBusinessModuleOptions)=>gameModule(game,args)))(args));
        await scope.verify();signal.throwIfAborted();
      }
      for(const [name,factory]of Object.entries(options.moduleFactories??{})){
        signal.throwIfAborted();if(options.enabled?.[name]===false)continue;
        modules.push(await factory({signal,lockFile:options.lockFile,profileScope:scope,hoyoTransport:transport,runtimeVersion:options.runtimeVersion,roleQFace:false,groupProfiles:groupProvider(scope),groupBusinessDirectory:options.groupBusinessDirectory}));
      }
      const registry=new CommandRegistry(),tasks=new Map<string,ProtocolBusinessTaskHandler>();
      for(const module of modules){registry.registerModule(module);for(const [type,worker]of Object.entries(module.protocolTasks??{})){
        if(tasks.has(type))throw Error("qqbot-business-duplicate-task");tasks.set(type,worker);
      }}
      const defaults=common?.defaults??createGameProfileDefaults(join(scope.dataRoot,"game-profile-defaults"),scope.store,options.lockFile,{profileScope:scope});
      return {scope,registry,defaults,tasks,originalFeatures:async(game,message,event)=>{
        const name=game==='gs'?'genshin':game==='sr'?'starrail':'zzz',module=modules.find(item=>item.name===`@lotus-yunzai/${name}`);
        if(!module)return;
        const context={...event,normalizedMessage:message,isBotMaster:()=>false} as MessageFallbackContext;
        return [module.name,module.name,...(await module.fallbackFeatures?.(context)??[])];
      },current:()=>active(scope)&&!signal.aborted,dispose};
    }catch(error){await dispose();throw error;}
  }
  async function entryFor(scope:ScopedBusinessIdentity){
    if(!active(scope))return;
    let pending=entries.get(scope);
    if(!pending){
      pending=createEntry(scope);entries.set(scope,pending);const created=pending;
      const remove=()=>{if(entries.get(scope)===created)entries.delete(scope);hooks.delete(scope);void retire(created);};
      hooks.set(scope,remove);scope.signal.addEventListener("abort",remove,{once:true});
      void created.catch(()=>{scope.signal.removeEventListener("abort",remove);hooks.delete(scope);if(entries.get(scope)===created)entries.delete(scope);});
    }
    const entry=await pending;return entry.current()?entry:undefined;
  }
  async function prepare(message:string,context:RuntimeContext,bind?:(scope:ScopedBusinessIdentity)=>void,lease?:QqBotDelegatedLease){
    if(closed||options.signal.aborted||!context.protocolMessage)return;
    const scope=lease?.identity??await options.resolveScope(context.protocolMessage,options.signal);if(!scope||!active(scope)||!matchesScopedBusinessIdentity(scope,context.protocolMessage))return;
    if(context.profileOwner!==undefined&&context.profileOwner!==scope)return;
    origins.set(scope,context.protocolMessage);
    const entry=await entryFor(scope);if(!entry)return;
    const verify=async()=>{await scope.verify();if(!entry.current())throw new DOMException("qqbot-business-stopped","AbortError");};
    const guarded:BusinessEvent={...context,msg:message,normalizedMessage:message,profileOwner:scope,
      user_id:undefined,self_id:undefined,group_id:undefined,message_id:undefined,isMaster:false,member:undefined,
      canDelegate:false,isDelegated:!!lease,protocolExecute:lease?undefined:options.execute?.authorize({...context,msg:message,raw_message:context.raw_message??message,message:context.message??message,post_type:"message",isGroup:context.message_type!=="private",isPrivate:context.message_type==="private"},scope,bind),protocolDelegation:lease,protocolOriginals:originals.registrar,protocolOriginalPurpose:undefined,privateCredentialSignal:AbortSignal.any([scope.signal,options.signal,...(context.privateCredentialSignal?[context.privateCredentialSignal]:[])]),
      post_type:"message",message_type:context.protocolMessage.conversation.kind==="private"?"private":"group",isGroup:context.protocolMessage.conversation.kind!=="private",isPrivate:context.protocolMessage.conversation.kind==="private",
      raw_message:context.raw_message??message,message:context.message??message,
      reply:async(body,quote,replyOptions)=>{await verify();const callback=replyOptions?.onProtocolDelivered;
        const parts=Array.isArray(body)?body:[body],image=parts.some(part=>typeof part==='object'&&part!==null&&'type'in part&&part.type==='image'&&'file'in part&&part.file instanceof Uint8Array);
        const wrapped=lease&&callback?{...replyOptions,onProtocolDelivered:async(receipt:import('../messages.ts').ProtocolDeliveredReceipt)=>{await verify();if(image)originals.delivered(guarded,receipt);await callback(receipt);await verify();}}:replyOptions;
        const sent=context.reply?await context.reply(body,quote,wrapped):false;if(lease&&!sent)throw new DOMException("qqbot-delegated-delivery-unconfirmed","AbortError");await verify();return sent;},
      forward:context.forward?async(...args)=>{await verify();const sent=await context.forward!(...args);if(lease&&!sent)throw new DOMException("qqbot-delegated-delivery-unconfirmed","AbortError");await verify();return sent;}:undefined,
    };
    const profiles=await entry.defaults.read(scope.owner);await verify();
    return {entry,scope,event:guarded,verify,profiles};
  }
  async function run(message:string,context:RuntimeContext,mode:"dispatch"|"fallback"|"handle",bind?:(scope:ScopedBusinessIdentity)=>void,lease?:QqBotDelegatedLease){
    if(lease&&!claimQqBotDelegatedExecution(lease,message,{...context,msg:message,raw_message:context.raw_message??message,message:context.message??message,post_type:"message",isGroup:context.message_type!=="private",isPrivate:context.message_type==="private"}))return;
    const prepared=await prepare(message,context,bind,lease);if(!prepared)return;
    const {entry,scope,event,verify,profiles}=prepared;
    const allowed=(names:readonly string[])=>entry.current()&&(options.allowed?.(names,event)??true);
    if(!lease&&mode==='handle'&&await originals.handle(event,scope,async game=>{const names=await entry.originalFeatures(game,message,event);return !!names&&allowed(names);},bind))return true;
    return withGameCommandProfiles({user:scope.owner,profiles,isCurrent:entry.current},async()=>{
      const direct=mode!=="fallback"?await entry.registry.dispatch(message,event,allowed):undefined;
      const reply=direct??(mode!=="dispatch"?await entry.registry.dispatchFallback(event,allowed,()=>false,message,{characterGallerySignal:event.characterGallerySignal,readCharacterGalleryImages:event.readCharacterGalleryImages}):undefined);
      await verify();if(mode!=="handle")return reply;
      if(reply===undefined)return false;
      await sendCommandReply(event,reply);await verify();return true;
    });
  }
  const close=async()=>{if(closed){await Promise.allSettled([...retiring]);return;}closed=true;lifetime.abort();originals.close();options.signal.removeEventListener("abort",onAbort);
    for(const [scope,hook]of hooks)scope.signal.removeEventListener("abort",hook);hooks.clear();
    const pending=[...entries.values()];entries.clear();await Promise.allSettled([...pending.map(retire),...retiring]);
  };
  const onAbort=()=>{void close();};options.signal.addEventListener("abort",onAbort,{once:true});if(options.signal.aborted)void close();
  return {
    dispatch:(message:string,context:RuntimeContext)=>run(message,context,"dispatch") as Promise<CommandReply|undefined>,
    fallback:(message:string,context:RuntimeContext)=>run(message,context,"fallback") as Promise<CommandReply|undefined>,
    handle:async(message:string,context:RuntimeContext,bind?:(scope:ScopedBusinessIdentity)=>void)=>(await run(message,context,"handle",bind))===true,
    handleDelegated:async(message:string,context:RuntimeContext,lease:QqBotDelegatedLease,bind?:(scope:ScopedBusinessIdentity)=>void)=>(await run(message,context,"handle",bind,lease))===true,
    async worker(scope:ScopedBusinessIdentity,type:string):Promise<ProtocolBusinessTaskHandler|undefined>{
      const entry=await entryFor(scope),handler=entry?.tasks.get(type);if(!entry||!handler)return;
      return async context=>{context.signal.throwIfAborted();await scope.verify();if(!entry.current())throw new DOMException("qqbot-business-stopped","AbortError");
        const profiles=await entry.defaults.read(scope.owner);await scope.verify();
        await withGameCommandProfiles({user:scope.owner,profiles,isCurrent:entry.current},()=>handler({...context,notify:async reply=>{context.signal.throwIfAborted();await scope.verify();return context.notify(reply);}}));
        context.signal.throwIfAborted();await scope.verify();
      };
    },
    close,
  };
}
