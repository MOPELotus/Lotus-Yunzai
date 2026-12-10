import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {createQqBotProfileCommands,qqBotProfilePrincipal} from '../lib/adapters/qqbot-profiles.ts';
import {createQqBotExecute,matchesQqBotExecuteSession,matchesQqBotDelegatedExecution} from '../lib/adapters/qqbot-execute.ts';
import {createQqBotBusinessRuntime} from '../lib/adapters/qqbot-business-runtime.ts';
import {createQqBotCommonBusiness} from '../lib/adapters/qqbot-common-business.ts';
import {CommandRegistry} from '../lib/commands.ts';
import type {MessageEvent} from '../lib/messages.ts';
import type {ProtocolIncomingMessage,ProtocolReplyPart} from '../lib/adapters/optional-protocol.ts';
import {qqBotExecuteQuery} from '../lib/adapters/qqbot-execute-query.ts';
const message=(actor:string,group=true):ProtocolIncomingMessage=>({scope:{adapter:'qqbot',instance:'main',account:'app'},actor,conversation:{kind:group?'group':'private',transportKind:group?'group':'c2c',id:group?'group':actor},messageId:'event',parts:[]});
const login=(uid:string)=>({stuid:'12345',stoken:'mock-stoken',mid:'mock-mid',credentials:{cookie:'account_id=12345;cookie_token=mock;ltoken=mock',stokenCookie:'stuid=12345;stoken=mock-stoken',ltoken:'mock'},roles:{gs:[{uid,region:'cn_gf01',gameBiz:'hk4e_cn',nickname:'fixture',chosen:true}],sr:[],zzz:[]}});
async function fixture(realCommon=false){const root=await mkdtemp(join(tmpdir(),'lotus-opaque-execute-')),stop=new AbortController(),signal=stop.signal;
 const profile=createQqBotProfileCommands({directory:join(root,'profiles'),permissions:m=>m.actor==='a'?['host-maintenance']:[]}),out:string[]=[];
 const send=async(parts:readonly ProtocolReplyPart[])=>{out.push(JSON.stringify(parts));return{status:'accepted' as const};};
 for(const actor of ['a','b']){const p=message(actor,false),g=message(actor);const cap=(await profile.resolveProfileScope(p,signal))!;await cap.store.saveLogin(await cap.store.openLoginSlot(cap.owner),login(actor==='a'?'100000001':'100000002'));
 const file=join(cap.dataRoot,cap.owner+'.yaml');const document=Bun.YAML.parse(await readFile(file,'utf8')) as {device:{fp?:string}};document.device.fp='fixture-fp';await writeFile(file,Bun.YAML.stringify(document));
 await profile(p,'#关联档案',signal,send);const code=out.at(-1)!.match(/[a-f0-9]{32}/u)![0];await profile(g,`#关联档案 ${code}`,signal,send);await profile(p,`#确认关联 ${code}`,signal,send);await profile(p,`#确认关联 ${code}`,signal,send);}
 const replies:string[]=[];let count=0;let renderHook:()=>Promise<void>=async()=>{};const event=(actor:string,cmd:string,target?:string):MessageEvent=>{const source={...message(actor),messageId:String(++count),parts:target?[{type:'text' as const,text:cmd.slice(0,cmd.indexOf('--'))},{type:'mention' as const,id:target},{type:'text' as const,text:cmd.slice(cmd.indexOf('--'))}]:[{type:'text' as const,text:cmd}]};return{msg:cmd,raw_message:cmd,message:cmd,post_type:'message',message_type:'group',isGroup:true,isPrivate:false,isMaster:false,protocolMessage:source,reply:async reply=>{replies.push(String(reply));return true;}};};
 let runtime:ReturnType<typeof createQqBotBusinessRuntime>;const controller=createQqBotExecute({signal,lockFile:async()=>({close(){}}),resolveScope:profile.resolveProfileScope,readMembers:async()=>({members:[{actor:'a'},{actor:'b'}],complete:true}),dispatch:(cmd,event,lease,bind)=>runtime.handleDelegated(cmd,event,lease,bind)});
 const seen:MessageEvent[]=[];
 runtime=createQqBotBusinessRuntime({signal,resolveScope:profile.resolveProfileScope,transport:async(url)=>{const pathname=new URL(String(url)).pathname;if(pathname==='/game_record/app/genshin/api/dailyNote')return Response.json({retcode:0,data:{current_resin:88,max_resin:200}});throw Error('no live network: '+pathname);},common:{dailyNote:{renderPage:async()=>{await renderHook();return undefined;}}},lockFile:async()=>({close(){}}),execute:controller,enabled:{common:realCommon,genshin:!realCommon,starrail:false,zzz:false,planet:false},moduleFactories:{execute:()=>controller.createModule()},factories:{genshin:args=>({name:'@lotus-yunzai/genshin',commands:{'#树脂':async (_args,context)=>{seen.push(context as unknown as MessageEvent);expect(context.isDelegated).toBe(true);expect(context.protocolMessage!.actor).toBe('a');expect(context.profileOwner!.allows('host-maintenance')).toBe(false);const rows=await args.profileScope.store.requestContextsForRead(args.profileScope.owner,1,['gs']);return rows.sources.map(r=>r.role.uid).join(',');}}})}});
 return{root,profile,signal,stop,event,replies,runtime,controller,seen,setRenderHook(fn:()=>Promise<void>){renderHook=fn;},async close(){controller.close();await runtime.close();await profile.close();stop.abort();await rm(root,{recursive:true,force:true});}};
}
test('query grammar rejects writes, nested execution and malformed/ambiguous commands',()=>{
 for(const cmd of ['#更新抽卡记录','#兑换码 abc','#登录','#导出面板','#代 本人 -- #体力','#天气\n#签到','#开启签到','#原神设置','#统计','#原图'])expect(qqBotExecuteQuery(cmd)).toBeUndefined();
 expect(qqBotExecuteQuery('#树脂')?.games).toEqual(['gs']);expect(qqBotExecuteQuery('*体力2')?.profileId).toBe(2);expect(qqBotExecuteQuery('%体力')?.games).toEqual(['zzz']);
});
test('exact target consent dispatches a native registry query with original actor and isolated approved target store',async()=>{const f=await fixture();try{
 const request='#代  间隔=0 -- #树脂';expect(await f.runtime.handle(request,f.event('a',request,'b'))).toBe(true);expect(f.seen).toHaveLength(0);
 const code=f.replies.join('\n').match(/#确认代操作 ([a-f0-9]{32})/u)![1]!;
 expect(await f.runtime.handle(`#确认代操作 ${code}`,f.event('a',`#确认代操作 ${code}`))).toBe(true);expect(f.replies.at(-1)).toContain('无效');
 expect(await f.runtime.handle(`#确认代操作 ${code}`,f.event('b',`#确认代操作 ${code}`))).toBe(true);
 expect(await f.runtime.handle(request,f.event('a',request,'b'))).toBe(true);expect(f.seen).toHaveLength(1);expect(f.replies).toContain('100000002');
 const delegated=f.seen[0]!;expect(matchesQqBotDelegatedExecution({...delegated,normalizedMessage:'#树脂'})).toBe(true);
 expect(matchesQqBotDelegatedExecution({...delegated,normalizedMessage:'#树脂',protocolMessage:{...delegated.protocolMessage!,actor:'b'}})).toBe(false);
 expect(matchesQqBotDelegatedExecution({...delegated,normalizedMessage:'#签到'})).toBe(false);
 await expect(delegated.profileOwner!.store.requestContextsForRead(delegated.profileOwner!.owner,2,['gs'])).rejects.toThrow();
 await expect(delegated.profileOwner!.store.clearLogin(delegated.profileOwner!.owner,1)).rejects.toThrow();
 expect(await f.runtime.handleDelegated('#树脂',delegated,delegated.protocolDelegation!)).toBe(false);
 await f.runtime.handle(`#撤销代操作 ${code}`,f.event('b',`#撤销代操作 ${code}`));expect(delegated.profileOwner!.current()).toBe(false);
 }finally{await f.close();}});
test('self batch requires explicit host policy; all skips non-consenting target and changed link revokes pending authorization',async()=>{const f=await fixture();try{
 await f.runtime.handle('#执行 本人 间隔=0 -- #树脂',f.event('b','#执行 本人 间隔=0 -- #树脂'));expect(f.seen).toHaveLength(0);
 await f.runtime.handle('#执行 全员 间隔=0 -- #树脂',f.event('a','#执行 全员 间隔=0 -- #树脂'));expect(f.seen).toHaveLength(1);expect(f.replies).toContain('100000001');
 const req='#代 -- #树脂';await f.runtime.handle(req,f.event('a',req,'b'));const code=f.replies.join('\n').match(/#确认代操作 ([a-f0-9]{32})/u)![1]!;
 await f.profile(message('b',false),`#解除关联 ${qqBotProfilePrincipal(message('b'))}`,f.signal,async()=>({status:'accepted'}));
 await f.runtime.handle(`#确认代操作 ${code}`,f.event('b',`#确认代操作 ${code}`));expect(f.replies.at(-1)).toContain('无效');
 }finally{await f.close();}});

test('confirmed delegation reaches actual common daily-note factory, shared hoyo parser and target-owned role',async()=>{const f=await fixture(true);try{
 const req='#代 间隔=0 -- #树脂';await f.runtime.handle(req,f.event('a',req,'b'));const code=f.replies.join('\n').match(/#确认代操作 ([a-f0-9]{32})/u)![1]!;await f.runtime.handle(`#确认代操作 ${code}`,f.event('b',`#确认代操作 ${code}`));
 await f.runtime.handle(req,f.event('a',req,'b'));expect(f.replies.join('\n')).toContain('100000002');expect(f.replies.join('\n')).toContain('88/200');expect(f.replies.at(-1)).toContain('已处理 1 人');
 }finally{await f.close();}});

test('native daily-note revocation while rendering invalidates delegated continuation and suppresses late private body',async()=>{const f=await fixture(true);try{
 const req='#代 间隔=0 -- #树脂';await f.runtime.handle(req,f.event('a',req,'b'));const code=f.replies.join('\n').match(/#确认代操作 ([a-f0-9]{32})/u)![1]!;await f.runtime.handle(`#确认代操作 ${code}`,f.event('b',`#确认代操作 ${code}`));
 let continuation:import('../lib/scoped-business-identity.ts').ScopedBusinessIdentity|undefined;f.setRenderHook(async()=>{await f.profile(message('b',false),`#解除关联 ${qqBotProfilePrincipal(message('b'))}`,f.signal,async()=>({status:'accepted'}));});
 await expect(f.runtime.handle(req,f.event('a',req,'b'),cap=>{continuation=cap;})).resolves.toBe(true);expect(continuation).toBeDefined();expect(continuation!.current()).toBe(false);expect(f.replies.join('\n')).not.toContain('88/200');
 }finally{await f.close();}});
