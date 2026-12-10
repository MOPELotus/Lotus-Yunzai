import {expect,test} from 'bun:test';
import {startOptionalProtocols} from '../lib/adapters/optional-protocol-runtime.ts';
import type {ProtocolGateway,ProtocolIncomingMessage,ProtocolSend} from '../lib/adapters/optional-protocol.ts';
const scope={adapter:'qqbot',instance:'fixture',account:'app'};
const conversation={kind:'channel' as const,id:'channel',parentId:'guild',transportKind:'guild'};
const origin=(overrides:Partial<ProtocolIncomingMessage>={}):ProtocolIncomingMessage=>({scope,conversation,actor:'alice',messageId:'incoming',parts:[{type:'mention',id:'bob'}],actorProfile:{avatar:'https://thirdqq.qlogo.cn/a.png'},replyTo:'quoted',...overrides});
async function fixture(run:(send:ProtocolSend,emit:(message:ProtocolIncomingMessage)=>Promise<void>,stop:AbortController)=>Promise<void>,options:{wrongQuote?:boolean}={}){
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let ready!:()=>void;const started=new Promise<void>(r=>ready=r);
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;ready();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return {status:'accepted',messageId:'out'};},async readMessage(){return {status:'ok',message:origin({messageId:'quoted',actor:'carol',conversation:options.wrongQuote?{...conversation,id:'other'}:conversation,actorProfile:{avatar:'https://thirdqq.qlogo.cn/c.png'},parts:[]})};},async scopeOperation(_route,op){return {status:'ok',data:{user:{id:'memberId' in op?op.memberId:undefined,avatar:'https://thirdqq.qlogo.cn/b.png'}}};}};
 let action:((send:ProtocolSend)=>Promise<void>)|undefined;
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_message,_signal,send)=>{await action?.(send);return undefined;}});
 await started; const emit=async(message:ProtocolIncomingMessage)=>callback(message);
 try{action=send=>run(send,emit,stop);await emit(origin());}finally{stop.abort();await runtime.done;}
}
test('provider author, actual mentions and validated quoted author are the only avatar targets',async()=>{
 await fixture(async(send)=>{
  expect((await send.readActorProfile?.())?.avatar).toEndWith('/a.png');
  expect((await send.readActorProfile?.('bob'))?.avatar).toEndWith('/b.png');
  expect(await send.readActorProfile?.('stranger')).toBeUndefined();
  expect(await send.readActorProfile?.('carol')).toBeUndefined();
  expect((await send.readMessage?.())?.status).toBe('ok');
  expect((await send.readActorProfile?.('carol'))?.avatar).toEndWith('/c.png');
  const cancelled=AbortSignal.abort();expect(await send.readActorProfile?.('alice',cancelled)).toBeUndefined();
  expect((await send.readMessage?.(cancelled))?.status).toBe('rejected');
 });
});
test('quote reader rejects other conversation and never grants quoted actor',async()=>{
 await fixture(async(send)=>{expect((await send.readMessage?.())?.status).toBe('rejected');expect(await send.readActorProfile?.('carol')).toBeUndefined();},{wrongQuote:true});
});
test('unknown group mentions are not looked up through unsupported avatar fields',async()=>{
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let release!:()=>void;const ready=new Promise<void>(r=>release=r);let operations=0;
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;release();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return{status:'accepted'};},async scopeOperation(){operations++;return{status:'ok',data:{avatar:'https://thirdqq.qlogo.cn/wrong.png'}};}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_m,_s,send)=>{expect(await send.readActorProfile?.('bob')).toBeUndefined();return undefined;}});
 try{await ready;await callback(origin({conversation:{kind:'group',id:'group',transportKind:'group'}}));expect(operations).toBe(0);}finally{stop.abort();await runtime.done;}
});

test('guild or guild-DM author without event avatar can use documented member user avatar',async()=>{
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let release!:()=>void;const ready=new Promise<void>(r=>release=r);
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;release();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return{status:'accepted'};},async scopeOperation(){return{status:'ok',data:{user:{id:'alice',avatar:'https://thirdqq.qlogo.cn/member.png'}}};}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_m,_s,send)=>{expect((await send.readActorProfile?.())?.avatar).toEndWith('/member.png');return undefined;}});
 try{await ready;await callback(origin({actorProfile:{username:'Alice'}}));await callback(origin({messageId:'dm-message',actorProfile:undefined,conversation:{kind:'private',id:'dm-room',parentId:'guild',transportKind:'dm'}}));}finally{stop.abort();await runtime.done;}
});
test('cached provider profiles do not cross conversation or endpoint namespace',async()=>{
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let release!:()=>void;const ready=new Promise<void>(r=>release=r);const seen:Array<string|undefined>=[];
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;release();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return{status:'accepted'};}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_m,_s,send)=>{seen.push((await send.readActorProfile?.())?.avatar);return undefined;}});
 try{await ready;await callback(origin({conversation:{kind:'group',id:'one',transportKind:'group'}}));await callback(origin({messageId:'second',actorProfile:undefined,conversation:{kind:'group',id:'two',transportKind:'group'}}));await callback(origin({messageId:'third',actorProfile:undefined,scope:{...scope,account:'another-app'},conversation:{kind:'group',id:'one',transportKind:'group'}}));expect(seen).toEqual(['https://thirdqq.qlogo.cn/a.png',undefined,undefined]);}finally{stop.abort();await runtime.done;}
});
test('C2C user-info fallback uses only observed authorized actors, caches safe projection and never exposes union identity',async()=>{
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let release!:()=>void;const ready=new Promise<void>(r=>release=r);let reads=0;
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;release();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return{status:'accepted'};},async readActorProfile(route,actor,signal){expect(route.conversation.transportKind).toBe('c2c');expect(actor).toBe('alice');expect(signal.aborted).toBe(false);reads++;return{status:'ok',actorProfile:{avatar:'https://thirdqq.qlogo.cn/info.png',username:'Alice',union_openid:'never-expose'} as never};}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_m,_s,send)=>{
  expect(await send.readActorProfile?.('unobserved')).toBeUndefined();
  const profile=await send.readActorProfile?.();expect(profile).toEqual({avatar:'https://thirdqq.qlogo.cn/info.png',username:'Alice',bot:undefined});expect(profile).not.toHaveProperty('union_openid');
  expect((await send.readActorProfile?.())?.avatar).toEndWith('/info.png');return undefined;
 }});
 try{await ready;await callback(origin({actorProfile:undefined,parts:[],conversation:{kind:'private',id:'alice',transportKind:'c2c'}}));expect(reads).toBe(1);}finally{stop.abort();await runtime.done;}
});
test('group identifiers never enter C2C user-info and a revoked request cannot return a fetched profile',async()=>{
 const stop=new AbortController();let callback!:Parameters<ProtocolGateway['start']>[0];let release!:()=>void;const ready=new Promise<void>(r=>release=r);let reads=0;
 const gateway:ProtocolGateway={async start(cb,signal){callback=cb;release();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));},async send(){return{status:'accepted'};},async readActorProfile(){reads++;stop.abort();return{status:'ok',actorProfile:{avatar:'https://thirdqq.qlogo.cn/late.png'}};}};
 const runtime=startOptionalProtocols([{adapter:'qqbot',instance:'fixture',gateway}],{signal:stop.signal,dispatch:async(_m,_s,send)=>{expect(await send.readActorProfile?.()).toBeUndefined();return undefined;}});
 try{await ready;await callback(origin({actorProfile:undefined,parts:[],conversation:{kind:'group',id:'group',transportKind:'group'}}));expect(reads).toBe(0);await callback(origin({messageId:'second',actorProfile:undefined,parts:[],conversation:{kind:'private',id:'alice',transportKind:'c2c'}}));expect(reads).toBe(1);}finally{stop.abort();await runtime.done;}
});
