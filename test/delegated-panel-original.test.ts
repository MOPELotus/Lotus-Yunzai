import {expect,test}from'bun:test';
import{delegatedPanelOriginal,delegatedPanelOriginalGrant,issueDelegatedPanelOriginal}from'../lib/delegated-panel-original.ts';
import{createCommandDelegation,delegationSession}from'../lib/command-delegation.ts';
import{createAvatarPhotoLedger}from'../plugins/genshin/panel/avatar-card-original.ts';
import{createZzzPanelOriginalLedger}from'../plugins/zzz/panel-original.ts';
import{createStarRailPanelOriginals}from'../plugins/starrail/panel-original.ts';
import{starRailTraceOwner}from'../plugins/starrail/panel-trace-refresh.ts';
import{CommandRegistry}from'../lib/commands.ts';
import type{MessageEvent}from'../lib/messages.ts';

test('host capability matches actual adapter-default target and cannot be forged, moved, cancelled or used in another private chat',()=>{
 const cancel=new AbortController();let active=true;
 const token=issueDelegatedPanelOriginal({actor:42,owner:43,bot:99,group:7,chat:'group',adapter:'onebot',signal:cancel.signal,current:()=>active})!;
 const context={isDelegated:true,self_id:99,user_id:43,group_id:7,message_type:'group',[delegatedPanelOriginal]:token};
 expect(delegatedPanelOriginalGrant(context)).toMatchObject({actor:42,owner:43});
 for(const patch of [{user_id:44},{self_id:100},{group_id:8},{adapter:'milky'},{message_type:'private'},{isDelegated:false},{[delegatedPanelOriginal]:{}},{[delegatedPanelOriginal]:{actor:42,owner:43}}])expect(delegatedPanelOriginalGrant({...context,...patch})).toBeUndefined();
 active=false;expect(delegatedPanelOriginalGrant(context)).toBeUndefined();active=true;cancel.abort();expect(delegatedPanelOriginalGrant(context)).toBeUndefined();
 expect(issueDelegatedPanelOriginal({actor:42,owner:43,bot:99,chat:'private',adapter:'onebot',signal:new AbortController().signal,current:()=>true})).toBeUndefined();
});

test('host sends once and registers only a confirmed receipt, preserving target identity and actor/room across native dispatch',async()=>{
 for(const mode of ['confirmed','unknown','hold','cancel','disconnect','callback-error']as const){
  const signal=new AbortController(),connection=new AbortController(),data=new Map<string,string>(),ledger=createAvatarPhotoLedger({async get(k){return data.get(k)},async set(k,v){data.set(k,v)}},signal.signal);let sends=0,callbacks=0,captured:MessageEvent|undefined;
  const registry=new CommandRegistry();registry.registerModule({name:'@lotus-yunzai/genshin',commands:{},async fallback(_m,ctx){
   expect(ctx.isDelegated).toBe(true);expect(ctx.privateCredentialSignal).toBeUndefined();expect(ctx.user_id).toBe(43);expect(delegatedPanelOriginalGrant(ctx)).toMatchObject({actor:42,owner:43});
   return{type:'delivery',message:{type:'image',file:new Uint8Array([1])},async onDelivered(id){callbacks++;if(mode==='callback-error')throw Error('synthetic callback failure');await ledger.delivered(ctx,id,{root:'gallery',path:['胡桃','画.png'],sha256:'a'.repeat(64)},{profileId:1,uid:'100000043',region:'cn_gf01',gameBiz:'hk4e_cn',accountId:'43'})}};
  }});
  const dispatch=createCommandDelegation({signal:signal.signal,mayDelegate:()=>true,isMaster:()=>false,async run(event){captured=event;const reply:any=await registry.dispatchFallback(event,()=>true,()=>false,event.msg);await event.reply(reply.message,false,{onDelivered:reply.onDelivered})}});
  const origin={post_type:'message',message_type:'group',isGroup:true,isPrivate:false,self_id:99,user_id:42,group_id:7,isMaster:true,msg:'#代',raw_message:'#代',message:'#代',reply:async()=>true,[delegationSession]:{signal:connection.signal,groups:async()=>[7],members:async()=>[43],isFriend:async()=>true,memberRole:async()=> 'member',botMute:async()=>undefined,async send(_target,_message,delivered){sends++;await delivered?.(11);await delivered?.(12);if(mode==='cancel')signal.abort();if(mode==='disconnect')connection.abort();return mode==='unknown'?'unknown':'confirmed'}}}as MessageEvent;
  const authorization=dispatch.authorize(origin)!;const actor={...origin,delegationSignal:authorization.event.delegationSignal};const request={command:'#胡桃面板',segments:[{type:'text' as const,text:'#胡桃面板'}],users:[43],group:'本群' as const,gap:0,hold:mode==='hold'};const target=(await dispatch.execute.resolveTargets(actor,request,signal.signal))[0]!;
  await dispatch.execute.dispatch(actor,target,request,signal.signal);
  expect(sends).toBe(mode==='hold'?0:1);expect(callbacks).toBe(mode==='confirmed'||mode==='callback-error'?1:0);expect(data.size).toBe(mode==='confirmed'?1:0);
  const quoted={message_type:'group',self_id:99,user_id:42,group_id:7,groupOriginalSignal:signal.signal,reply_id:11,message:[{type:'reply',id:11}],lookupReply:async()=>({user_id:99,message:[{type:'image' as const,file:'fixture'}]})};
  if(mode==='confirmed'){
   expect(await ledger.find(quoted)).toMatchObject({owner:{qq:'43'}});
   expect(await ledger.find({...quoted,user_id:43})).toBeUndefined();expect(await ledger.find({...quoted,group_id:8})).toBeUndefined();expect(await ledger.find({...quoted,self_id:100})).toBeUndefined();expect(await ledger.find({...quoted,lookupReply:async()=>({user_id:44,message:[{type:'image' as const,file:'fixture'}]})})).toBeUndefined();
  }
  expect(delegatedPanelOriginalGrant(captured!)).toBeUndefined();authorization.close();signal.abort();
 }
});

test('starrail and zzz delegated receipts are owned by the actor while binding the target role and account',async()=>{
 const cancel=new AbortController(),token=issueDelegatedPanelOriginal({actor:42,owner:43,bot:99,group:7,chat:'group',adapter:'milky',signal:cancel.signal,current:()=>true})!,context={adapter:'milky',self_id:99,user_id:43,group_id:7,message_type:'group',isDelegated:true,[delegatedPanelOriginal]:token};
 const stores=[new Map<string,string>(),new Map<string,string>()],storage=(i:number)=>({async get(k:string){return stores[i]!.get(k)},async set(k:string,v:string){stores[i]!.set(k,v)}});
 const zzz=createZzzPanelOriginalLedger(storage(0),cancel.signal);await zzz.delivered(context,0,{profileId:1,uid:'12345678',region:'prod_gf_cn',accountId:'43'},{path:'images/panel/琉音/本地图.png',sha256:'a'.repeat(64)});
 const reader={...context,isDelegated:false,user_id:42};expect(await zzz.find(reader,0)).toMatchObject({ownerQQ:'43',accountId:'43'});expect(await zzz.find({...reader,user_id:43},0)).toBeUndefined();expect(await zzz.find({...reader,group_id:8},0)).toBeUndefined();
 let account='43';const role={uid:'100000043',region:'prod_gf_cn',gameBiz:'hkrpg_cn',chosen:true,nickname:'Fixture'},request=()=>({qq:'43',profileId:1,revision:'fixture',game:'sr',role,account:{stuid:account,ltuid:account,stokenCookie:'',cookie:`account_id=${account};cookie_token=fixture`},device:{}}as any);
 const profiles={async savedRole(){return role},async requestContext(qq:string){expect(qq).toBe('43');return request()}};
 const sr=createStarRailPanelOriginals(profiles as any,cancel.signal,{storage:storage(1),readPicture:async()=>new Uint8Array([1])});const owner=starRailTraceOwner(request(),role)!;expect(owner).toBeDefined();await sr.delivered(context,0,{...owner,profileId:1},{root:'gallery',path:['希儿','画.png'],sha256:'b'.repeat(64)}as any);
 const quoted={...reader,groupOriginalSignal:cancel.signal,reply_id:0,message:[{type:'reply',id:0}],lookupReply:async()=>({user_id:99,message:[{type:'image' as const,file:'fixture'}]})};expect(await sr.reply(quoted)).toMatchObject({type:'recallable',message:{type:'image'}});expect(await sr.reply({...quoted,user_id:43})).toBeUndefined();account='44';expect(await sr.reply(quoted)).toBeUndefined();
 cancel.abort();
});

test('game-prefixed original commands normalize to the correct module without allowing UID or unrelated text',async()=>{
 const {normalizeGameCommand}=await import('../lib/command-prefix.ts'),{panelOriginalModules}=await import('../lib/panel-original-routing.ts');
 for(const input of ['%原图','#绝区零原图','％原图','#zzz原图'])expect(panelOriginalModules(normalizeGameCommand({msg:input}as any).msg)).toEqual(['@lotus-yunzai/zzz']);
 for(const input of ['*原图','#星铁原图'])expect(panelOriginalModules(normalizeGameCommand({msg:input}as any).msg)).toEqual(['@lotus-yunzai/starrail']);
 for(const input of ['%原图123','%更新面板','#状态'])expect(panelOriginalModules(normalizeGameCommand({msg:input}as any).msg)).toEqual([]);
});
