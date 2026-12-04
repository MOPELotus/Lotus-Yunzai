import {expect,test} from 'bun:test';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProfileStore} from '../packages/account/index.ts';
import {CommandRegistry} from '../lib/commands.ts';
import {redeemCodeCommands,isPreviewRedeemSetting} from '../lib/redeem-code-commands.ts';
import type {MessageEvent} from '../lib/messages.ts';
async function fixture(run:(directory:string,store:ReturnType<typeof createProfileStore>,dispatch:(text:string,patch?:Partial<MessageEvent>)=>Promise<unknown>)=>Promise<void>){
 const directory=await mkdtemp(join(tmpdir(),'redeem-individual-'));
 try{
 await writeFile(join(directory,'42.yaml'),'profile: {id: 1}\naccount: {cookie: old, stoken: token}\nauto_redeem: {enable: true, games: [gs, sr, zzz], planet: true, local_enrollment: true}\nschedule: {mode: fixed, fixed_time: "09:25"}\n');
 const store=createProfileStore(directory),registry=new CommandRegistry();registry.registerModule(redeemCodeCommands({},undefined,{profiles:store,signal:new AbortController().signal,hasHistory:async()=>false,canRegister:()=>true}));
 const dispatch=async(text:string,patch:Partial<MessageEvent>={})=>registry.dispatchFallback({msg:text,message:text,raw_message:text,post_type:'message',message_type:'group',isGroup:true,isPrivate:false,isMaster:false,self_id:99,user_id:42,group_id:77,reply:()=>true,privateCredentialSignal:new AbortController().signal,...patch} as MessageEvent,()=>true,()=>false);
 await run(directory,store,dispatch);
 }finally{await rm(directory,{recursive:true,force:true});}
}
test('explicit and prefixed commands toggle only their own game, preserve schedule, and keep Planet independent',()=>fixture(async(dir,store,send)=>{
 expect(await send('#关闭原神自动兑换')).toContain('已关闭');expect((await store.previewRedeemSettings('42',1)).games).toEqual(['sr','zzz']);
 expect(await send('*关闭自动兑换')).toContain('已关闭');expect((await store.previewRedeemSettings('42',1)).games).toEqual(['zzz']);
 expect(await send('%关闭自动兑换')).toContain('已关闭');let state=await store.previewRedeemSettings('42',1);expect(state.games).toEqual([]);expect(state.enabled).toBe(true);expect(state.planet).toBe(true);
 expect(await send('&关闭自动兑换')).toContain('已关闭');state=await store.previewRedeemSettings('42',1);expect(state.enabled).toBe(false);expect(state.planet).toBe(false);
 expect(await send('#星铁开启自动兑换')).toContain('已开启');state=await store.previewRedeemSettings('42',1);expect(state.games).toEqual(['sr']);expect(state.planet).toBe(false);expect(state.allowNewJournal).toBe(true);
 expect((Bun.YAML.parse(await readFile(join(dir,'42.yaml'),'utf8')) as any).schedule).toEqual({mode:'fixed',fixed_time:'09:25'});
}));
test('old total registration enables all supported games including Planet, total close still works',()=>fixture(async(_dir,store,send)=>{
 await send('#关闭原神自动兑换');await send('#关闭星布谷地自动兑换');
 expect(await send('#注册自动兑换前瞻')).toContain('已开启');let state=await store.previewRedeemSettings('42',1);expect(state.games).toEqual(['gs','sr','zzz']);expect(state.planet).toBe(true);
 expect(await send('#关闭自动兑换前瞻')).toContain('已关闭');state=await store.previewRedeemSettings('42',1);expect(state.enabled).toBe(false);
 await send('#开启星布谷地自动兑换');state=await store.previewRedeemSettings('42',1);expect(state.enabled).toBe(true);expect(state.games).toEqual([]);expect(state.planet).toBe(true);
}));
test('own trusted scope is required and enable permissions are checked again before writing',()=>fixture(async(dir,store,send)=>{
 await send('#关闭原神自动兑换');
 const before=await readFile(join(dir,'42.yaml'),'utf8');
 for(const patch of [{isDelegated:true},{message_type:'terminal' as const},{privateCredentialSignal:undefined},{user_id:0}])expect(await send('#关闭星布谷地自动兑换',patch)).toContain('自己的 QQ 会话');
 expect(await readFile(join(dir,'42.yaml'),'utf8')).toBe(before);
 const registry=new CommandRegistry();let checks=0;registry.registerModule(redeemCodeCommands({},undefined,{profiles:store,signal:new AbortController().signal,hasHistory:async()=>false,canRegister:()=>++checks===1}));
 const text='#开启原神自动兑换';const event={msg:text,message:text,raw_message:text,post_type:'message',message_type:'private',isPrivate:true,isGroup:false,isMaster:false,self_id:99,user_id:42,reply:()=>true,privateCredentialSignal:new AbortController().signal} as MessageEvent;
 expect(await registry.dispatchFallback(event,()=>true,()=>false)).toContain('无法保存');expect(await readFile(join(dir,'42.yaml'),'utf8')).toBe(before);
}));
test('setting classification recognizes aliases without swallowing query or manual redemption commands',()=>{
 for(const msg of ['#开启原神自动兑换','#星铁关闭自动兑换 档案2','*开启自动兑换2','%关闭自动兑换','＆开启自动兑换','#星布谷地禁用自动兑换','#关闭自动兑换前瞻'])expect(isPreviewRedeemSetting(msg)).toBe(true);
 for(const msg of ['#原神兑换码','#兑换码使用 CODE','&兑换 CODE','#开启自动兑换','*开启自动兑换0'])expect(isPreviewRedeemSetting(msg)).toBe(false);
});
test('explicit profile selection only updates that owned slot and stale revisions refuse the save',()=>fixture(async(dir,store,send)=>{
 await writeFile(join(dir,'42-2.yaml'),'profile: {id: 2}\naccount: {cookie: old, stoken: token}\nauto_redeem: {enable: true, games: [gs, sr], planet: true}\n');
 expect(await send('#关闭星铁自动兑换 档案2')).toContain('档案2');expect((await store.previewRedeemSettings('42',2)).games).toEqual(['gs']);expect((await store.previewRedeemSettings('42',1)).games).toEqual(['gs','sr','zzz']);
 const registry=new CommandRegistry();registry.registerModule(redeemCodeCommands({},undefined,{profiles:{previewRedeemSettings:store.previewRedeemSettings,async setPreviewRedeemSettings(...args){const file=join(dir,'42.yaml');const document=Bun.YAML.parse(await readFile(file,'utf8')) as any;document.marker='concurrent';await writeFile(file,Bun.YAML.stringify(document));return store.setPreviewRedeemSettings(...args);}},signal:new AbortController().signal,hasHistory:async()=>true,canRegister:()=>true}));
 const text='#关闭星铁自动兑换';const event={msg:text,message:text,raw_message:text,post_type:'message',message_type:'private',isPrivate:true,isGroup:false,isMaster:false,self_id:99,user_id:42,reply:()=>true,privateCredentialSignal:new AbortController().signal} as MessageEvent;
 expect(await registry.dispatchFallback(event,()=>true,()=>false)).toContain('设置已变化');expect((await store.previewRedeemSettings('42',1)).games).toEqual(['gs','sr','zzz']);
}));
test('enabling requires a stored login and cancellation stops before changing preferences',()=>fixture(async(dir,store,send)=>{
 const controller=new AbortController();controller.abort();const before=await readFile(join(dir,'42.yaml'),'utf8');
 expect(await send('#关闭原神自动兑换',{privateCredentialSignal:controller.signal})).toBeUndefined();expect(await readFile(join(dir,'42.yaml'),'utf8')).toBe(before);
 const file=join(dir,'42.yaml'),raw=Bun.YAML.parse(before) as any;raw.account={};await writeFile(file,Bun.YAML.stringify(raw));
 expect(await send('#开启原神自动兑换')).toContain('登录');expect((await store.previewRedeemSettings('42',1)).games).toEqual(['gs','sr','zzz']);
}));
