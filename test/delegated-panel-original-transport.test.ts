import{expect,test}from'bun:test';
import{startOneBot}from'../lib/adapters/onebot.ts';import{OneBotGroups}from'../lib/adapters/onebot-groups.ts';
import{createCommandDelegation,delegationSession}from'../lib/command-delegation.ts';
import{CommandRegistry,sendCommandReply}from'../lib/commands.ts';
import{createAvatarPhotoLedger}from'../plugins/genshin/panel/avatar-card-original.ts';
import{normalizeGameCommand,normalizeOriginalPictureCommand}from'../lib/command-prefix.ts';import{panelOriginalModules}from'../lib/panel-original-routing.ts';
import type{MessageEvent}from'../lib/messages.ts';

test('real OneBot transport preserves delegated confirmed receipt and routes explicit ZZZ originals with an actual group session',async()=>{
 const lifecycle=new AbortController(),records=new Map<string,string>(),ledger=createAvatarPhotoLedger({async get(k){return records.get(k)},async set(k,v){records.set(k,v)}},lifecycle.signal);
 const registry=new CommandRegistry();const image={type:'image' as const,file:new Uint8Array([137,80,78,71])};let currentDone=Promise.withResolvers<void>(),sends=0;const routed:string[]=[];
 registry.registerModule({name:'@lotus-yunzai/genshin',commands:{},async fallback(_message,context){
  if(context.isDelegated)return{type:'delivery',message:image,onDelivered:id=>ledger.delivered(context,id,{root:'gallery',path:['胡桃','画.png'],sha256:'a'.repeat(64)},{profileId:1,uid:'100000043',region:'cn_gf01',gameBiz:'hk4e_cn',accountId:'43'})};
  return await ledger.find(context)?image:undefined;
 }});
 registry.registerModule({name:'@lotus-yunzai/zzz',commands:{},async fallback(_message,context){expect(context.groupOriginalSignal).toBeInstanceOf(AbortSignal);expect(context.groupOriginalSignal?.aborted).toBe(false);routed.push(context.normalizedMessage);return image}});
 const delegate=createCommandDelegation({signal:lifecycle.signal,mayDelegate:()=>true,isMaster:()=>false,async run(event){const reply=await registry.dispatchFallback(event,()=>true,()=>false,event.msg);if(reply)await sendCommandReply(event,reply)}});
 const server=startOneBot(async incoming=>{
  if(incoming.post_type!=='message')return;const event=incoming as MessageEvent;
  try{
   expect(event.adapter).toBeUndefined();
   if(event.msg.startsWith('#代')){
    const authorized=delegate.authorize(event)!;expect(authorized).toBeDefined();const request={group:'本群' as const,users:[43],gap:0,hold:false,command:'#胡桃面板',segments:[{type:'text' as const,text:'#胡桃面板'}]};const actor={...event,delegationSignal:authorized.event.delegationSignal};const target=(await delegate.execute.resolveTargets(actor,request,lifecycle.signal))[0]!;expect(await delegate.execute.dispatch(actor,target,request,lifecycle.signal)).toBe('handled');authorized.close();
   }else{
    const command=normalizeGameCommand({...event,msg:normalizeOriginalPictureCommand(event.msg)});const modules=panelOriginalModules(command.msg);expect(modules).toEqual(['@lotus-yunzai/zzz']);expect(event.lookupReply).toBeFunction();expect(event.listCurrentGroupMembers).toBeFunction();const session=event[delegationSession]!.signal;expect(session.aborted).toBe(false);const reply=await registry.dispatchFallback(event,names=>modules.includes(names[0]!),()=>false,command.msg,{groupOriginalSignal:session});expect(reply).toEqual(image);
   }
   currentDone.resolve();
  }catch(error){currentDone.reject(error)}
 },{hostname:'127.0.0.1',port:0,groups:new OneBotGroups(),prewarmGroupMembers:false,auth:new Headers({Authorization:'Bearer delegate-original-fixture'}),isMaster:()=>false,masterIds:()=>[]});
 const url=new URL('/OneBotv11',server.url);url.protocol='ws:';const Client=WebSocket as unknown as new(url:URL,options:Bun.WebSocketOptions)=>WebSocket;const socket=new Client(url,{headers:{Authorization:'Bearer delegate-original-fixture','X-Client-Role':'Universal','X-Self-ID':'99'}});
 socket.addEventListener('message',({data})=>{const frame=JSON.parse(String(data));let response:any={};if(frame.action==='send_msg'){sends++;response={message_id:11}}else if(frame.action==='get_group_member_info')response={user_id:frame.params.user_id,group_id:frame.params.group_id,role:'member',nickname:'Fixture'};else if(frame.action==='get_group_list')response=[{group_id:7,group_name:'Fixture'}];socket.send(JSON.stringify({echo:frame.echo,status:'ok',retcode:0,data:response}))});
 try{
  await new Promise<void>((resolve,reject)=>{socket.addEventListener('open',()=>resolve(),{once:true});socket.addEventListener('error',reject,{once:true})});
  const send=(msg:string,quote=false)=>socket.send(JSON.stringify({post_type:'message',message_type:'group',sub_type:'normal',self_id:99,user_id:42,group_id:7,message_id:8,message:quote?`[CQ:reply,id=11]${msg}`:msg}));
  send('#代');await currentDone.promise;expect(sends).toBe(1);expect(records.size).toBe(1);
  for(const input of ['%原图','#绝区零原图','％原图']){currentDone=Promise.withResolvers<void>();send(input,true);await currentDone.promise}
  expect(routed).toEqual(['#绝区零原图','#绝区零原图','#绝区零原图']);expect(sends).toBe(1);
 }finally{lifecycle.abort();socket.close();server.stop(true)}
},15000);

test('Milky delegation send preserves confirmed sequence zero and rejects unknown/aborted receipts without retry',async()=>{
 const {openMilkySession}=await import('../lib/adapters/milky-session.ts');const runtime=new AbortController(),incoming=Promise.withResolvers<MessageEvent>();let sends=0,mode:'ok'|'unknown'='ok';
 const api=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){const action=new URL(request.url).pathname.slice('/api/'.length);if(action==='send_group_message')sends++;return Response.json({status:'ok',retcode:0,data:action==='get_login_info'?{uin:99}:mode==='ok'?{message_seq:0}:{}})}});
 try{
  const session=await openMilkySession({apiBase:new URL('/api/',api.url),eventUrl:new URL('ws://127.0.0.1/event'),connection:'webhook',webhookPath:'/milky',accessToken:'delegated-original-fixture',timeoutMs:1000,reconnectMs:10000,heartbeatMs:30000},{signal:runtime.signal,async dispatch(e){if(e.post_type==='message')incoming.resolve(e)}});
  expect(session?.receive({self_id:99,event_type:'message_receive',data:{message_scene:'friend',peer_id:42,sender_id:42,message_seq:8,segments:[{type:'text',data:{text:'#代'}}]}})).toBe('accepted');const event=await incoming.promise,transport=event[delegationSession]!,ids:number[]=[];
  expect(await transport.send({userId:43,groupId:7},'fixture',id=>{ids.push(id)})).toBe('confirmed');expect(ids).toEqual([0]);mode='unknown';expect(await transport.send({userId:43,groupId:7},'fixture',id=>{ids.push(id)})).toBe('unknown');expect(ids).toEqual([0]);
  expect(await transport.send({userId:43,groupId:7},'fixture',id=>{ids.push(id)},AbortSignal.abort())).toBe('rejected');expect(sends).toBe(2);expect(ids).toEqual([0]);
 }finally{runtime.abort();api.stop(true)}
},10000);
