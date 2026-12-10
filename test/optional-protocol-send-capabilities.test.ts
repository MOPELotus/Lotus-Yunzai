import {expect,test} from 'bun:test';
import {sign} from 'node:crypto';
import {createQqBotGateway,parseQqBotConfig} from '../adapters/qqbot/index.ts';
import {webhookKeys} from '../adapters/qqbot/webhook.ts';
import {startOptionalProtocols} from '../lib/adapters/optional-protocol-runtime.ts';
import type {ProtocolGateway,ProtocolIncomingMessage,ProtocolSend,ProtocolProactiveTarget} from '../lib/adapters/optional-protocol.ts';

test('runtime batch and signed proactive reach child REST; abort revokes captured sends',async()=>{
 const c=new AbortController();const calls:Record<string,unknown>[]=[];let sender:ProtocolSend|undefined;
 const config=parseQqBotConfig({instance:'notify',appId:'123',appSecret:'synthetic-capabilities',transport:'webhook',proactive:['group']});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  if(String(input).includes('getAppAccessToken'))return Response.json({access_token:'synthetic-access',expires_in:7200});
  calls.push(JSON.parse(String(init?.body)));return Response.json({id:`real-mock-${calls.length}`});
 }) as typeof fetch;
 const gateway=createQqBotGateway(config,{request});const receipts:string[]=[];
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'notify',gateway}],{signal:c.signal,dispatch:async(_m,_s,send)=>{sender=send;return undefined;},onReceipt:(_s,r)=>receipts.push(r.status)});
 try{
  const raw=JSON.stringify({op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id:'origin',timestamp:new Date().toISOString(),group_openid:'opaque-group',author:{member_openid:'opaque-user'},content:'#subscribe'}});
  const ts=String(Math.floor(Date.now()/1000));
  await runtime.handleWebhook(new Request('http://localhost/adapters/qqbot/notify/webhook',{method:'POST',body:raw,headers:{'x-bot-appid':'123','x-signature-timestamp':ts,'x-signature-ed25519':sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString('hex')}}));
  for(let i=0;i<100&&!sender;i++)await Bun.sleep(2);
  expect(sender).toBeDefined();
  expect(await sender!.many!([[{type:'text',text:'one'}],[{type:'text',text:'two'}]])).toMatchObject({status:'complete',completed:2,remaining:0,receipts:[{messageId:'real-mock-1'},{messageId:'real-mock-2'}]});
  expect(calls.map(x=>x.msg_id)).toEqual(['origin','origin']);
  const target=sender!.createProactiveTarget!()!;expect(target.token).toBeTruthy();
  expect(await sender!.proactive!(target,[{type:'text',text:'scheduled'}])).toEqual({status:'accepted',messageId:'real-mock-3'});
  expect(calls[2]!.msg_id).toBeUndefined();expect(calls[2]!.event_id).toBeUndefined();
  expect((await sender!.proactive!({...target,conversation:{...target.conversation,id:'foreign'}},[{type:'text',text:'no'}])).status).toBe('rejected');
  expect((await runtime.proactive(JSON.parse(JSON.stringify(target)),[{type:'text',text:'durable'}])).status).toBe('accepted');
  expect(receipts).toEqual(['accepted','accepted','accepted','accepted']);
  c.abort();await runtime.done;
  expect(sender!.createProactiveTarget!()).toBeUndefined();
  expect((await sender!.sendProactive!(target,[{type:'text',text:'late'}])).status).toBe('rejected');
  expect((await runtime.proactive(target,[{type:'text',text:'late'}])).status).toBe('rejected');
  expect(await sender!.many!([[{type:'text',text:'late'}]])).toEqual({status:'rejected',receipts:[],completed:0,remaining:1});
  expect(calls).toHaveLength(4);
 }finally{c.abort();await runtime.done;}
});

test('batch transport uncertainty is returned once without fabricated receipts or replay',async()=>{
 const c=new AbortController();let receive!:(m:ProtocolIncomingMessage)=>Promise<void>;let send:ProtocolSend|undefined;let attempts=0;
 const gateway:ProtocolGateway={start:async(fn,signal)=>{receive=fn;await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));},send:async()=>({status:'unsupported'}),sendMany:async()=>{attempts++;throw Error('uncertain');}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'uncertain',gateway}],{signal:c.signal,dispatch:async(_m,_s,s)=>{send=s;return undefined;}});
 try{
  await receive({scope:{adapter:'qqbot',instance:'uncertain',account:'123'},conversation:{kind:'group',id:'opaque'},actor:'actor',messageId:'msg',parts:[]});
  expect(send!.createProactiveTarget).toBeUndefined();
  expect(await runtime.listJoinedGuilds({scope:{adapter:'qqbot',instance:'uncertain',account:'123'},conversation:{kind:'group',id:'opaque'},replyTo:'msg'})).toEqual({status:'unsupported',guilds:[],pages:0});
  expect(await send!.many!([[{type:'text',text:'one'}],[{type:'text',text:'two'}]])).toEqual({status:'unknown',receipts:[],completed:0,remaining:0});
  expect(attempts).toBe(1);
 }finally{c.abort();await runtime.done;}
});

test('members and management bind observed scope, preserve provider domain and never replay unknown writes',async()=>{
 const c=new AbortController();const calls:string[]=[];let sender:ProtocolSend|undefined;let route:ProtocolIncomingMessage|undefined;
 const config=parseQqBotConfig({instance:'manage',appId:'123',appSecret:'synthetic-manage',transport:'webhook',members:true,proactive:['group'],scopeOperations:['group.info','group.member','group.bot-state','group.remove-members']});
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const path=new URL(String(input)).pathname;
  if(path.includes('getAppAccessToken'))return Response.json({access_token:'synthetic-access',expires_in:7200});calls.push(path);
  if(path.endsWith('/members'))return Response.json({members:[{member_openid:'opaque-user',member_role:'member'}],next_cursor:''});
  if(path.endsWith('/bot_state'))return Response.json({member_openid:'bot',member_role:'admin',allow_proactive_msg:false});
  if(path.endsWith('/members/opaque-user'))return Response.json({member_openid:'opaque-user',member_role:'admin',username:'synthetic'});
  if(path.endsWith('/info'))return Response.json({group_openid:'opaque-group',group_name:'synthetic',group_member_num:1});
  if(path.endsWith('/batch_remove_members'))return Response.json({},{status:503});
  throw Error('unexpected path');
 }) as typeof fetch;
 const gateway=createQqBotGateway(config,{request});const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'manage',gateway}],{signal:c.signal,dispatch:async(m,_s,s)=>{sender=s;route={...m,replyTo:m.messageId};return undefined;}});
 try{
  const raw=JSON.stringify({op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id:'origin',timestamp:new Date().toISOString(),group_openid:'opaque-group',author:{member_openid:'opaque-user'},content:'#manage'}}),ts=String(Math.floor(Date.now()/1000));
  await runtime.handleWebhook(new Request('http://localhost/adapters/qqbot/manage/webhook',{method:'POST',body:raw,headers:{'x-bot-appid':'123','x-signature-timestamp':ts,'x-signature-ed25519':sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString('hex')}}));
  for(let i=0;i<100&&!sender;i++)await Bun.sleep(2);
  expect(await sender!.listMembers!()).toMatchObject({status:'complete',pages:1,membership:{kind:'group',id:'opaque-group'},members:[{id:'opaque-user',role:'member'}],scope:route!.scope,conversation:route!.conversation});
  expect(await sender!.scopeOperation!({type:'group.info'})).toEqual({status:'ok',data:{group_openid:'opaque-group',group_name:'synthetic',group_member_num:1}});
  const foreign={...route!,conversation:{...route!.conversation,id:'foreign'}};
  expect((await runtime.scopeOperation(foreign,{type:'group.info'})).status).toBe('rejected');
  expect((await runtime.listMembers(foreign)).status).toBe('rejected');
  expect((await runtime.scopeOperation(route!,{type:'group.remove-members',members:['opaque-user']})).status).toBe('unknown');
  expect(calls.filter(x=>x.endsWith('/batch_remove_members'))).toHaveLength(1);
  const target=sender!.createProactiveTarget!()!;
  expect(await sender!.readMemberFromTarget!(target,'opaque-user')).toEqual({status:'ok',data:{member_openid:'opaque-user',member_role:'admin',username:'synthetic'}});
  expect((await sender!.readTargetScope!(target,{type:'group.bot-state'})).status).toBe('ok');
  expect((await sender!.listMembersFromTarget!(target)).status).toBe('complete');
  expect((await runtime.readTargetScope(target,{type:'group.remove-members',members:['opaque-user']} as any)).status).toBe('unsupported');
  expect((await runtime.readMemberFromTarget({...target,conversation:{...target.conversation,id:'foreign'}},'opaque-user')).status).toBe('rejected');
  const c2=new AbortController();const restored=startOptionalProtocols([{adapter:'qqbot',instance:'manage',gateway:createQqBotGateway(config,{request})}],{signal:c2.signal,dispatch:async()=>undefined});
  try{expect((await restored.readMemberFromTarget(JSON.parse(JSON.stringify(target)),'opaque-user')).status).toBe('ok');expect((await restored.readTargetScope(target,{type:'group.bot-state'})).status).toBe('ok');expect((await restored.listMembersFromTarget(target)).membership).toEqual({kind:'group',id:'opaque-group'});}finally{c2.abort();await restored.done;}

  const cancelled=new AbortController();cancelled.abort();expect((await runtime.scopeOperation(route!,{type:'group.info'},cancelled.signal)).status).toBe('rejected');
  c.abort();await runtime.done;expect((await sender!.listMembers!()).status).toBe('rejected');expect((await sender!.scopeOperation!({type:'group.info'})).status).toBe('rejected');expect(calls).toHaveLength(9);
 }finally{c.abort();await runtime.done;}
});

test('guild mute grant binds observed actor and survives restart with no write replay',async()=>{
 const config=parseQqBotConfig({instance:'schedule',appId:'123',appSecret:'synthetic-host-grant',transport:'webhook',guild:'public',guildDiscovery:true,scopeOperations:['guild.self','guild.member','guild.mute-all']});
 let writes=0;const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const path=new URL(String(input)).pathname;if(path.includes('getAppAccessToken'))return Response.json({access_token:'synthetic',expires_in:7200});
  if(path==='/users/@me/guilds')return Response.json(new URL(String(input)).searchParams.has('after')?[]:[{id:'bot-other-guild',name:'synthetic guild'}]);
  if(path==='/users/@me')return Response.json({id:'bot',bot:true});
  if(path.includes('/members/'))return Response.json({user:{id:path.endsWith('/bot')?'bot':'operator'},roles:['2']});
  if(init?.method==='PATCH'){writes++;return Response.json({},{status:503});}throw Error('unexpected mock route');
 }) as typeof fetch;
 const c=new AbortController();let sender:ProtocolSend|undefined;let message:ProtocolIncomingMessage|undefined;
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'schedule',gateway:createQqBotGateway(config,{request})}],{signal:c.signal,dispatch:async(m,_s,s)=>{message=m;sender=s;return undefined;}});
 let grant:Awaited<ReturnType<NonNullable<ProtocolSend['issueGuildMuteGrant']>>>;const options={seconds:86400 as const,authority:'host-scope-revision'};
 try{
  const raw=JSON.stringify({op:0,t:'AT_MESSAGE_CREATE',d:{id:'trigger',timestamp:new Date().toISOString(),guild_id:'guild',channel_id:'channel',author:{id:'operator'},content:'schedule'}}),ts=String(Math.floor(Date.now()/1000));
  await runtime.handleWebhook(new Request('http://localhost/adapters/qqbot/schedule/webhook',{method:'POST',body:raw,headers:{'x-bot-appid':'123','x-signature-timestamp':ts,'x-signature-ed25519':sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString('hex')}}));for(let i=0;i<100&&!sender;i++)await Bun.sleep(2);
  expect(await runtime.issueGuildMuteGrant({...message!,replyTo:'unobserved'},options)).toBeUndefined();
  expect(await sender!.listJoinedGuilds!()).toEqual({status:'complete',guilds:[{id:'bot-other-guild',name:'synthetic guild'}],pages:2});
  expect((await runtime.listJoinedGuilds({...message!,scope:{...message!.scope,account:'foreign'},replyTo:message!.messageId})).status).toBe('rejected');
  const cancelledDiscovery=new AbortController();cancelledDiscovery.abort();expect((await runtime.listJoinedGuilds({...message!,replyTo:message!.messageId},cancelledDiscovery.signal)).status).toBe('rejected');
  grant=await sender!.issueGuildMuteGrant!(options);expect(grant?.actor).toBe('operator');expect(writes).toBe(0);
  expect((await sender!.executeGuildMuteGrant!({...grant!,actor:'other'},options)).status).toBe('rejected');expect(writes).toBe(0);
 }finally{c.abort();await runtime.done;}
 expect((await sender!.listJoinedGuilds!()).status).toBe('rejected');
 const c2=new AbortController();const restored=startOptionalProtocols([{adapter:'qqbot',instance:'schedule',gateway:createQqBotGateway(config,{request})}],{signal:c2.signal,dispatch:async()=>undefined});
 try{
  expect((await restored.executeGuildMuteGrant({...grant!,conversation:{...grant!.conversation,parentId:'bot-other-guild'}},options)).status).toBe('rejected');
  expect((await restored.executeGuildMuteGrant(JSON.parse(JSON.stringify(grant)),{...options,authority:'changed'})).status).toBe('rejected');
  expect((await restored.executeGuildMuteGrant(JSON.parse(JSON.stringify(grant)),options)).status).toBe('unknown');expect(writes).toBe(1);
  const cancelled=new AbortController();cancelled.abort();expect((await restored.executeGuildMuteGrant(grant!,options,cancelled.signal)).status).toBe('rejected');expect(writes).toBe(1);
  c2.abort();await restored.done;expect((await restored.executeGuildMuteGrant(grant!,options)).status).toBe('rejected');expect(await runtime.issueGuildMuteGrant({...message!,replyTo:'trigger'},options)).toBeUndefined();expect(writes).toBe(1);
 }finally{c2.abort();await restored.done;}
});

test('moderation policy derives from durable consent at due time and never replays an uncertain action',async()=>{
 const config=parseQqBotConfig({instance:'moderation',appId:'123',appSecret:'synthetic-host-moderation',transport:'webhook',scopeOperations:['group.bot-state','group.member','group.remove-members','group.mute-status','group.mute-members']});let writes=0;
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const path=new URL(String(input)).pathname;if(path.includes('getAppAccessToken'))return Response.json({access_token:'synthetic',expires_in:7200});
  if(path.endsWith('/bot_state'))return Response.json({member_openid:'bot',member_role:'admin',allow_proactive_msg:false});
  if(path.endsWith('/restrict_chat_setting'))return Response.json({global_rule:{mode:'none'},members:[]});
  if(path.includes('/members/')){const id=decodeURIComponent(path.split('/').at(-1)!);return Response.json({member_openid:id,member_role:id==='operator'?'admin':'member',username:'synthetic'});}
  if(init?.method==='POST'){writes++;return Response.json({},{status:503});}throw Error('unexpected mock route');
 }) as typeof fetch;
 const c=new AbortController();let sender:ProtocolSend|undefined;let message:ProtocolIncomingMessage|undefined;const policyOptions={actions:[{type:'remove' as const},{type:'unmute' as const}],authority:'owner-revision',expiresAt:Date.now()+600000};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'moderation',gateway:createQqBotGateway(config,{request})}],{signal:c.signal,dispatch:async(m,_s,s)=>{message=m;sender=s;return undefined;}});
 let policy:Awaited<ReturnType<NonNullable<ProtocolSend['issueModerationPolicy']>>>;
 try{
  const raw=JSON.stringify({op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id:'trigger',timestamp:new Date().toISOString(),group_openid:'group',author:{member_openid:'operator'},content:'enable policy'}}),ts=String(Math.floor(Date.now()/1000));
  await runtime.handleWebhook(new Request('http://localhost/adapters/qqbot/moderation/webhook',{method:'POST',body:raw,headers:{'x-bot-appid':'123','x-signature-timestamp':ts,'x-signature-ed25519':sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString('hex')}}));for(let i=0;i<100&&!sender;i++)await Bun.sleep(2);
  expect(await runtime.issueModerationPolicy({...message!,replyTo:'unobserved'},policyOptions)).toBeUndefined();policy=await sender!.issueModerationPolicy!(policyOptions);expect(policy?.issuer).toBe('operator');expect(writes).toBe(0);expect((await sender!.readModerationPolicy!(policy!,{type:'group.mute-status',authority:policyOptions.authority})).status).toBe('ok');
 }finally{c.abort();await runtime.done;}
 const c2=new AbortController();const restored=startOptionalProtocols([{adapter:'qqbot',instance:'moderation',gateway:createQqBotGateway(config,{request})}],{signal:c2.signal,dispatch:async()=>undefined});
 const options={subject:'subject',deadline:Date.now(),requestKey:'claimed-host-request',action:{type:'remove' as const},authority:policyOptions.authority};
 try{
  expect((await restored.readModerationPolicy(policy!,{type:'group.mute-status',authority:policyOptions.authority})).status).toBe('ok');
  expect((await restored.readModerationPolicy(policy!,{type:'group.mute-status',authority:'wrong'})).status).toBe('rejected');
  expect((await restored.readModerationPolicy(policy!,{type:'group.remove-members',authority:policyOptions.authority} as any)).status).toBe('rejected');
  expect(await restored.deriveModerationGrant({...policy!,scope:{...policy!.scope,account:'foreign'}},options)).toBeUndefined();
  expect(await restored.deriveModerationGrant(policy!,{...options,deadline:Date.now()+60000})).toBeUndefined();
  const grant=await restored.deriveModerationGrant(JSON.parse(JSON.stringify(policy)),options);expect(grant).toBeDefined();
  expect((await restored.executeModerationGrant({...grant!,subject:'changed'},options)).status).toBe('rejected');
  expect((await restored.executeModerationGrant(grant!,options)).status).toBe('unknown');expect(writes).toBe(1);
  expect((await restored.executeModerationGrant(grant!,options)).status).toBe('rejected');expect(writes).toBe(1);
  const cancelled=new AbortController();cancelled.abort();expect(await restored.deriveModerationGrant(policy!,{...options,requestKey:'cancelled'},cancelled.signal)).toBeUndefined();
  c2.abort();await restored.done;expect(await restored.deriveModerationGrant(policy!,options)).toBeUndefined();expect((await restored.executeModerationGrant(grant!,options)).status).toBe('rejected');
 }finally{c2.abort();await restored.done;}
});

test('moderated recall uses current observed incoming ID and keeps unknown DELETE one-shot',async()=>{
 const config=parseQqBotConfig({instance:'recall',appId:'123',appSecret:'synthetic-moderated-recall',transport:'webhook',moderationRecall:true,scopeOperations:['group.bot-state','group.member']});const deletes:string[]=[];
 const request=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const path=new URL(String(input)).pathname;if(path.includes('getAppAccessToken'))return Response.json({access_token:'synthetic',expires_in:7200});
  if(path.endsWith('/bot_state'))return Response.json({member_openid:'bot',member_role:'admin',allow_proactive_msg:false});
  if(path.includes('/members/')){const id=path.split('/').at(-1)!;return Response.json({member_openid:id,member_role:id==='operator'?'admin':'member',username:'synthetic'});}
  if(init?.method==='DELETE'){deletes.push(path);return Response.json({},{status:503});}throw Error('unexpected route');
 }) as typeof fetch;
 const c=new AbortController();const senders=new Map<string,ProtocolSend>();const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'recall',gateway:createQqBotGateway(config,{request})}],{signal:c.signal,dispatch:async(m,_s,s)=>{senders.set(m.messageId,s);return undefined;}});
 async function deliver(id:string,actor:string){const raw=JSON.stringify({op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id,timestamp:new Date().toISOString(),group_openid:'group',author:{member_openid:actor},content:'synthetic'}}),ts=String(Math.floor(Date.now()/1000));await runtime.handleWebhook(new Request('http://localhost/adapters/qqbot/recall/webhook',{method:'POST',body:raw,headers:{'x-bot-appid':'123','x-signature-timestamp':ts,'x-signature-ed25519':sign(null,Buffer.from(ts+raw),webhookKeys(config.appSecret).privateKey).toString('hex')}}));for(let i=0;i<100&&!senders.has(id);i++)await Bun.sleep(2);}
 try{
  await deliver('policy-trigger','operator');const policy=await senders.get('policy-trigger')!.issueModerationPolicy!({actions:[{type:'recall'}],authority:'current-authority',expiresAt:Date.now()+60000});expect(policy).toBeDefined();
  await deliver('actual-incoming','subject');const sender=senders.get('actual-incoming')!;
  expect((await sender.recallModeratedMessage!({...policy!,conversation:{...policy!.conversation,id:'foreign'}},{authority:'current-authority'})).status).toBe('rejected');
  expect((await runtime.recallModeratedMessage(policy!,{scope:policy!.scope,conversation:policy!.conversation,replyTo:'not-observed'},{authority:'current-authority'})).status).toBe('rejected');
  expect((await sender.recallModeratedMessage!(policy!,{authority:'wrong'})).status).toBe('rejected');expect(deletes).toEqual([]);
  expect((await sender.recallModeratedMessage!(policy!,{authority:'current-authority'})).status).toBe('unknown');expect((await sender.recallModeratedMessage!(policy!,{authority:'current-authority'})).status).toBe('unknown');expect(deletes).toEqual(['/v2/groups/group/messages/actual-incoming']);
  c.abort();await runtime.done;expect((await sender.recallModeratedMessage!(policy!,{authority:'current-authority'})).status).toBe('rejected');expect(deletes).toHaveLength(1);
 }finally{c.abort();await runtime.done;}
});
