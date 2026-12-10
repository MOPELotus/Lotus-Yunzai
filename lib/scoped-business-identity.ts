import { protocolConversationKey, type ProtocolIncomingMessage } from "./adapters/optional-protocol.ts";
import { isAbsolute } from "node:path";
import type { createProfileStore } from "../packages/account/index.ts";

type Store=ReturnType<typeof createProfileStore>;
export type ScopedBusinessPermission="game-settings"|"host-maintenance";
export interface GameCommandIdentity {
  readonly kind:"qq"|"qqbot";
  readonly owner:string;
  readonly storageOwnerKey:string;
  readonly realmKey:string;
  readonly dataRoot?:string;
  readonly store:Store;
  readonly signal:AbortSignal;
  current():boolean;
  allows(permission:ScopedBusinessPermission):boolean;
  verify():Promise<void>;
  abort():void;
}
/** Runtime authority lives in the private WeakSet, never in serializable event fields. */
export interface ScopedBusinessIdentity extends GameCommandIdentity {
  readonly kind:"qqbot";
  readonly principal:string;
  readonly conversationKey:string;
  readonly authRevision:string;
  readonly protocolActor:string;
  readonly dataRoot:string;
}
const issued=new WeakSet<object>();
const invalid=()=>new DOMException("scoped-business-identity-invalid","AbortError");
export function issueScopedBusinessIdentity(options:{
  readonly realmKey:string;readonly principal:string;readonly conversationKey:string;readonly authRevision:string;readonly protocolActor:string;readonly store:Store;
  readonly dataRoot:string;readonly storageOwnerKey:string;
  readonly current:()=>boolean;readonly signal:AbortSignal;
  readonly permissions?:readonly ScopedBusinessPermission[];
  readonly verify?:()=>Promise<void>;
}):ScopedBusinessIdentity {
  if(!/^[a-f0-9]{64}$/u.test(options.realmKey)||!/^[a-f0-9]{64}$/u.test(options.principal)||
    options.storageOwnerKey!==`qqbot_${options.principal}`||!isAbsolute(options.dataRoot)||typeof options.conversationKey!=="string"||!options.conversationKey.length||options.conversationKey.length>16384||typeof options.authRevision!=="string"||!options.authRevision.length||options.authRevision.length>256||/[\p{Cc}\p{Cf}]/u.test(options.authRevision)||typeof options.protocolActor!=="string"||!options.protocolActor.length||options.protocolActor.length>512||/[\p{Cc}\p{Cf}]/u.test(options.protocolActor))throw invalid();
  const permissions=new Set(options.permissions?.filter(permission=>permission==="game-settings"||permission==="host-maintenance"));
  const cancelled=new AbortController(),signal=AbortSignal.any([options.signal,cancelled.signal]);
  const current=()=>{
    let valid=false;try{valid=!signal.aborted&&options.current();}catch{}
    if(!valid&&!cancelled.signal.aborted)cancelled.abort(invalid());return valid;
  };
  const verify=async()=>{if(!current())throw invalid();await options.verify?.();if(!current())throw invalid();};
  const store=Object.freeze(Object.fromEntries(Object.entries(options.store).map(([key,original])=>[key,
    typeof original!=="function"?original:async(...args:unknown[])=>{
      await verify();const value=await Reflect.apply(original,options.store,args);await verify();return value;
    },
  ]))) as Store;
  const scope:ScopedBusinessIdentity=Object.freeze({kind:"qqbot",owner:options.storageOwnerKey,
    storageOwnerKey:options.storageOwnerKey,realmKey:options.realmKey,principal:options.principal,conversationKey:options.conversationKey,authRevision:options.authRevision,protocolActor:options.protocolActor,
    dataRoot:options.dataRoot,store,signal,current,allows:(permission:ScopedBusinessPermission)=>current()&&permissions.has(permission),verify,abort:()=>cancelled.abort(invalid())});
  issued.add(scope);return scope;
}
export function isScopedBusinessIdentity(value:unknown):value is ScopedBusinessIdentity {
  return value!==null&&typeof value==="object"&&issued.has(value);
}
/** The conversation key includes the complete adapter/instance/platform/account and conversation realm. */
export function matchesScopedBusinessIdentity(value:unknown,message:ProtocolIncomingMessage):value is ScopedBusinessIdentity {
  try{return isScopedBusinessIdentity(value)&&value.current()&&value.protocolActor===message.actor&&value.conversationKey===protocolConversationKey(message);}catch{return false;}
}
export const matchesScopedProtocolIdentity=matchesScopedBusinessIdentity;
/** No opaque authority is inferred from numeric QQ privileges or an untrusted object shape. */
export function resolveGameCommandIdentity(context:{readonly profileOwner?:ScopedBusinessIdentity;readonly user_id?:number;readonly protocolMessage?:ProtocolIncomingMessage},
 defaultStore:Store,options:{readonly signal?:AbortSignal;readonly dataRoot?:string}={}):GameCommandIdentity|undefined {
  if(context.profileOwner!==undefined){
    if(!isScopedBusinessIdentity(context.profileOwner)||!context.profileOwner.current()||(context.protocolMessage!==undefined&&!matchesScopedBusinessIdentity(context.profileOwner,context.protocolMessage)))throw invalid();
    return context.profileOwner;
  }
  const user=context.user_id;if(!Number.isSafeInteger(user)||!user||user<1)return;
  const cancel=new AbortController(),signal=options.signal?AbortSignal.any([cancel.signal,options.signal]):cancel.signal;
  const owner=String(user);return Object.freeze({kind:"qq",owner,storageOwnerKey:owner,realmKey:"numeric-qq",
    ...(options.dataRoot?{dataRoot:options.dataRoot}:{}),store:defaultStore,signal,current:()=>!signal.aborted,allows:(_permission:ScopedBusinessPermission)=>false,
    verify:async()=>{signal.throwIfAborted();},abort:()=>cancel.abort(invalid())});
}
