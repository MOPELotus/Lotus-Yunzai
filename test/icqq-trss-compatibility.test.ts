import {expect,test} from 'bun:test';
import {createIcqqNativeBridge} from '../lib/adapters/icqq-native-bridge.ts';
function fixture(){
 const forwards:any[]=[],sent:any[]=[];
 const target={sendMsg:async(parts:unknown)=>{sent.push(parts);return{message_id:'sent'};},makeForwardMsg:async(nodes:any[])=>{forwards.push(nodes);return{type:'json',data:{nodes}};},getChatHistory:async(seq:number,count:number)=>[{user_id:6,group_id:5,message_type:'group',message_id:'real',seq:seq||4,time:123,message:[{type:'text',text:'history'}]}]};
 const sdk={uin:1,pickGroup:()=>target,pickFriend:()=>target,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),getForwardMsg:async(resid:string)=>[{user_id:6,nickname:'peer',time:123,message:[{type:'text',text:resid}]}]};
 return{sdk,target,forwards,sent,bridge:createIcqqNativeBridge(1,sdk,()=>true)};
}
const signal=new AbortController().signal;
test('normalized nested forwards use SDK builders from inside out; cycles/depth never send',async()=>{
 const f=fixture();const nested={type:'node',data:{user_id:6,content:[{type:'text',data:{text:'nested'}}]}};
 expect(await f.bridge.execute('send_group_forward_msg',{group_id:5,messages:[{type:'node',data:{user_id:6,content:[nested]}}]},signal)).toMatchObject({status:'ok'});
 expect(f.forwards).toHaveLength(2);expect(f.forwards[0][0].message).toEqual([{type:'text',text:'nested'}]);expect(f.sent).toHaveLength(1);
 const cycle:any={type:'node',data:{content:[]}};cycle.data.content.push(cycle);
 expect(await f.bridge.execute('send_group_forward_msg',{group_id:5,messages:[cycle]},signal)).toMatchObject({status:'failed'});expect(f.sent).toHaveLength(1);
});
test('group history validates conversation and real source; forward query uses genuine resid',async()=>{
 const f=fixture();expect(await f.bridge.execute('get_group_msg_history',{group_id:5,message_seq:4,count:1},signal)).toMatchObject({status:'ok',data:{messages:[{group_id:5,message:[{type:'text',data:{text:'history'}}]}]}});
 expect(await f.bridge.execute('get_forward_msg',{message_id:'real-resid'},signal)).toMatchObject({status:'ok',data:{messages:[{content:[{type:'text',data:{text:'real-resid'}}]}]}});
 f.target.getChatHistory=async()=>[{user_id:6,group_id:999,message_type:'group',message_id:'wrong',seq:4,time:123,message:[{type:'text',text:'wrong'}]}];
 expect(await f.bridge.execute('get_group_msg_history',{group_id:5,count:1},signal)).toMatchObject({status:'failed'});
});
test('runtime ordinary replies honor Markdown mode and native extension/events dispose on shutdown',async()=>{
 const {runIcqqNativeInstance}=await import('../lib/adapters/icqq-native-runtime.ts');const {OneBotGroups}=await import('../lib/adapters/onebot-groups.ts');
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const directory=await mkdtemp(join(tmpdir(),'icqq-compat-'));const lifecycle=new AbortController();const listeners=new Map<string,(data:any)=>void>();
 const f=fixture();const sdk={...f.sdk,on:(event:string,handler:(data:any)=>void)=>{listeners.set(event,handler);return()=>listeners.delete(event);}};
 let receive:((raw:any)=>void)|undefined,bot:any,disposed=false,handled=false;const events:any[]=[],failures:any[]=[];
 const lease={native:sdk,client:{uin:1,isOnline:()=>!lifecycle.signal.aborted,on:(_event:string,handler:(raw:any)=>void)=>{receive=handler;return()=>{receive=undefined;};}},offlineSignal:new AbortController().signal,close:async()=>{}};
 const done=runIcqqNativeInstance({account:'1',instance:'test',factory:async()=>lease} as any,async event=>{
  if(event.post_type==='message')try{expect(await event.reply('ordinary reply')).toBe(true);}catch(error){failures.push(error);}finally{handled=true;}
 },{signal:lifecycle.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],messageIdDirectory:directory,prewarmGroupMembers:false,
  importNativeModule:async()=>({Converter:class {text(){} markdown(){}}}),
  markdown:{mode:'mix'},onNativeExtension:context=>{bot=context.bot;return()=>{disposed=true;};},onNativeEvent:context=>{events.push(context);}});
 const wait=async(check:()=>boolean)=>{for(let i=0;i<100&&!check();i++)await Bun.sleep(5);expect(check()).toBe(true);};
 try{await wait(()=>listeners.has('sync')&&!!receive);expect(bot.uin).toBe(1);listeners.get('sync')!({foo:'bar',self_id:999});expect(events[0].data).toEqual({foo:'bar',self_id:1});
  listeners.get('internal.input')!({prompt:'value'});expect(events[1].event).toBe('internal.input');
  receive!({self_id:1,message_type:'private',sub_type:'friend',user_id:6,message_id:'incoming',sender:{user_id:6},message:[{type:'text',text:'trigger'}]});await wait(()=>handled);expect(failures).toEqual([]);expect(f.sent).toHaveLength(2);expect(f.forwards[0][0].message[0]).toEqual({type:'markdown',content:'ordinary reply'});
 }finally{lifecycle.abort();await done;expect(listeners.size).toBe(0);expect(disposed).toBe(true);expect(()=>bot.uin).toThrow('offline');await rm(directory,{recursive:true,force:true});}
});
