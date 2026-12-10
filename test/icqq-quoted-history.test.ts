import {expect,test} from 'bun:test';
import {createIcqqNativeBridge} from '../lib/adapters/icqq-native-bridge.ts';
import {createOneBotLocalSession} from '../lib/adapters/onebot.ts';import {OneBotGroups} from '../lib/adapters/onebot-groups.ts';
import type {QuotedMessage} from '../lib/messages.ts';
test('uncached SDK quote reads one same-conversation source and enters shared lookupReply/media/file contracts',async()=>{
 for(const kind of ['group','private']as const)for(const format of ['image','file']as const)for(const outgoing of kind==='private'?[false,true]:[false]){let reads=0;const c=new AbortController();let quote:QuotedMessage|undefined;
  const old={self_id:10001,message_type:kind,sub_type:kind==='group'?'normal':'friend',group_id:kind==='group'?20001:undefined,user_id:outgoing?10001:10002,from_id:outgoing?10001:10002,to_id:outgoing?10002:10001,
   message_id:'uncached-provider-message',seq:10,rand:20,time:30,message:[format==='image'?{type:'image',file:'protobuf://AQID',fid:'real-image'}:{type:'file',name:'old.bin',fid:'native-fid',size:3}]};
  const target={sendMsg:async()=>({message_id:'sent'}),getChatHistory:async(selector:number,count?:number)=>{reads++;expect(selector).toBe(kind==='group'?10:30);expect(count).toBe(1);return[old];},
   getPicUrl:async()=> 'https://multimedia.nt.qq.com.cn/download?real-image',getFileUrl:async()=> 'https://gzc-download.ftn.qq.com/ftn/native-fid'};
  const native={uin:10001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:(peer:number)=>{expect(peer).toBe(10002);return target;},pickGroup:()=>target};
  const bridge=createIcqqNativeBridge(10001,native,()=>true,undefined,{request:(async()=>new Response(Uint8Array.of(1,2,3)))as unknown as typeof fetch});
  const session=createOneBotLocalSession(10001,async event=>{if(event.post_type==='message')quote=await event.lookupMediaReply?.(c.signal);},
   {signal:c.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],execute:bridge.execute,resolveMedia:(peer,type,handle,active)=>bridge.resolveMedia('group_id'in peer?'group':'private','group_id'in peer?peer.group_id:peer.user_id,handle,active,type)});
  const current={...old,message_id:'current',user_id:10002,message:[{type:'text',text:'read old quote'}],seq:11,rand:21,time:31,source:{user_id:outgoing?10001:10002,seq:10,rand:20,time:30}};
  try{const frame=await bridge.normalizeIncoming(current,c.signal);expect(frame).toBeDefined();await session.receive(frame);expect(reads).toBe(1);expect(quote?.user_id).toBe(outgoing?10001:10002);
   if(format==='image'){const resolve=quote?.message[0]?.getDownloadUrl;expect(resolve).toBeFunction();if(typeof resolve==='function')expect(await resolve()).toContain('real-image');}else expect(await quote?.attachment?.read(c.signal)).toEqual(Uint8Array.of(1,2,3));
   await bridge.normalizeIncoming({...current,message_id:'second'},c.signal);expect(reads).toBe(1);
  }finally{c.abort();session.close();}
 }
});
test('invalid provider quote is not linked or dispatched; aborted lookup does not create another conversation reference',async()=>{
 const c=new AbortController();let reads=0;const target={sendMsg:async()=>({}),getChatHistory:async()=>{reads++;return[{message_type:'group',group_id:999,user_id:22,message_id:'wrong',seq:1,rand:2,time:3,message:[{type:'text',text:'secret'}]}];}};
 const native={uin:11,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:()=>target,pickGroup:()=>target};
 const bridge=createIcqqNativeBridge(11,native,()=>true),current={message_type:'group',group_id:44,user_id:33,message_id:'now',message:[{type:'text',text:'read'}],source:{user_id:22,seq:1,rand:2,time:3}};
 const frame=await bridge.normalizeIncoming(current,c.signal);expect(frame?.message).toEqual([{type:'text',data:{text:'read'}}]);expect(reads).toBe(1);c.abort();expect(await bridge.normalizeIncoming(current,c.signal)).toBeUndefined();expect(reads).toBe(1);
});
