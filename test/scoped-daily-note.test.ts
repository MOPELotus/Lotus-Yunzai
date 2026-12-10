import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProfileStore } from '../packages/account/index.ts';
import { issueScopedBusinessIdentity } from '../lib/scoped-business-identity.ts';
import { protocolConversationKey, type ProtocolIncomingMessage } from '../lib/adapters/optional-protocol.ts';
import { dailyNoteCommands } from '../lib/daily-note.ts';
import type { MessageFallbackContext } from '../lib/commands.ts';
import type { DailyNoteCardModel } from '../packages/skia/daily-note-card.ts';
const principal='a'.repeat(64),opaque=`qqbot_${principal}`;
async function fixture(run:(f:Awaited<ReturnType<typeof setup>>)=>Promise<void>,legacy=false){const f=await setup(legacy);try{await run(f);}finally{f.stop.abort();await rm(f.root,{recursive:true,force:true});}}
async function setup(legacy=false){
 const root=await mkdtemp(join(tmpdir(),'lotus-scoped-note-')),directory=join(root,'profiles');await mkdir(directory);
 const owner=legacy?'42':opaque,roles={gs:[{uid:'100000042',game_biz:'hk4e_cn',region:'cn_gf01',nickname:'Fixture'}],sr:[{uid:'500000042',game_biz:'hkrpg_cn',region:'prod_qd_cn'}],zzz:[{uid:'12345642',game_biz:'nap_cn',region:'prod_gf_cn'}]};
 await writeFile(join(directory,owner+'.yaml'),Bun.YAML.stringify({enabled:true,user:{qq:owner},profile:{id:1},device:{id:'fixture-device',fp:'fixture-fp'},
  account:{stuid:'1001',cookie:'account_id=1001;cookie_token=fixture;ltoken=fixture',stoken:'fixture',current_uid:{gs:'100000042',sr:'500000042',zzz:'12345642'},game_roles:roles},games:{cn:{enable:false},os:{enable:false}},mihoyobbs:{enable:false}}));
 const stop=new AbortController(),store=createProfileStore(directory,legacy?{}:{scopedOwner:owner});
 const incoming:ProtocolIncomingMessage={scope:{adapter:'qqbot',instance:'fixture',platform:'qq',account:'fixture'},conversation:{kind:'private',id:'fixture'},actor:'fixture',messageId:'fixture',parts:[]};
 const scope=issueScopedBusinessIdentity({realmKey:'b'.repeat(64),principal,protocolActor:'fixture',authRevision:'fixture',conversationKey:protocolConversationKey(incoming),dataRoot:root,storageOwnerKey:opaque,store:legacy?createProfileStore(join(root,'unused'),{scopedOwner:opaque}):store,current:()=>true,signal:stop.signal});
 const calls:string[]=[],replies:unknown[]=[],pages:DailyNoteCardModel[]=[];
 const transport:typeof fetch=Object.assign(async(input:URL|RequestInfo,init?:RequestInit)=>{
  const url=new URL(String(input));expect(init?.method??'GET').toBe('GET');calls.push(url.pathname);
  const ok=(data:unknown)=>Response.json({retcode:0,data});
  if(url.pathname==='/game_record/app/genshin/api/dailyNote')return ok({current_resin:80,max_resin:200});
  if(url.pathname==='/game_record/app/hkrpg/api/note')return ok({current_stamina:125,max_stamina:300});
  if(url.pathname==='/event/game_record_zzz/api/zzz/note')return ok({energy:{progress:{current:12,max:240}}});
  if(url.pathname==='/event/luna/hkrpg/info')return ok({is_sign:true});
  throw Error('unexpected endpoint: '+url.pathname);
 },{preconnect:fetch.preconnect});
 const renderPage=async(page:DailyNoteCardModel)=>{pages.push(page);return undefined;};
 const module=dailyNoteCommands(directory,stop.signal,transport,{...(!legacy&&{profileScope:scope}),renderPage});
 const context:MessageFallbackContext={...(!legacy&&{profileOwner:scope,protocolMessage:incoming}),...(legacy&&{user_id:42,privateCredentialSignal:stop.signal}),message_type:'private',isMaster:false,isBotMaster:()=>false,normalizedMessage:'#全部体力',reply:async reply=>{replies.push(reply);return true;}};
 return {root,directory,store,scope,stop,incoming,calls,replies,pages,transport,context,module,renderPage};
}
test('scoped daily note reuses real readonly protocol parsing and existing three-game replies without numeric QQ identity',()=>fixture(async f=>{
 const before=await readFile(join(f.directory,opaque+'.yaml'),'utf8');
 expect(await f.module.fallback!('#全部体力',f.context)).toEqual([]);
 expect(f.pages.flatMap(p=>p.groups.flatMap(g=>g.items.map(i=>i.game)))).toEqual(['gs','sr','zzz']);
 const reply=f.replies.map(String).join('\n');expect(reply).toContain('80/200');expect(reply).toContain('125/300');expect(reply).toContain('12/240');
 expect(reply).not.toContain('qqbot_');expect(f.calls).toHaveLength(4);
 expect(await readFile(join(f.directory,opaque+'.yaml'),'utf8')).toBe(before);
}));
test('scoped daily notes reject copied capabilities, actor/conversation substitution and delegated reads before any request',()=>fixture(async f=>{
 for(const context of [
  {...f.context,profileOwner:{...f.scope}},
  {...f.context,protocolMessage:{...f.incoming,actor:'other'}},
  {...f.context,protocolMessage:{...f.incoming,conversation:{kind:'private' as const,id:'other'}}},
  {...f.context,isDelegated:true},
 ])expect(await f.module.fallback!('#全部体力',context)).toBeUndefined();
 expect(f.calls).toHaveLength(0);expect(f.replies).toHaveLength(0);
 const numericFactory=dailyNoteCommands(f.directory,f.stop.signal,f.transport,{renderPage:f.renderPage});
 expect(await numericFactory.fallback!('#全部体力',{...f.context,user_id:42})).toBeUndefined();expect(f.calls).toHaveLength(0);
}));
test('revocation during rendering suppresses every late data reply',()=>fixture(async f=>{
 const module=dailyNoteCommands(undefined,f.stop.signal,f.transport,{profileScope:f.scope,renderPage:async page=>{f.pages.push(page);f.scope.abort();return undefined;}});
 expect(await module.fallback!('#全部体力',f.context)).toEqual([]);
 expect(f.pages).toHaveLength(1);expect(f.replies).toHaveLength(1);expect(String(f.replies[0])).not.toContain('80/200');
}));
test('legacy numeric QQ daily note path still reads its existing profile and renders the same results',()=>fixture(async f=>{
 expect(await f.module.fallback!('#全部体力',f.context)).toEqual([]);expect(f.calls).toHaveLength(4);
 expect(f.replies.map(String).join('\n')).toContain('80/200');expect(f.pages).toHaveLength(3);
},true));

test('QQBot common registry dispatch reaches the same native readonly daily-note module',()=>fixture(async f=>{
 const {createQqBotCommonBusiness}=await import('../lib/adapters/qqbot-common-business.ts');
 const {lockFile}=await import('../lib/file-lock.ts');
 const business=createQqBotCommonBusiness({profileScope:f.scope,signal:f.stop.signal,transport:f.transport,lockFile,dailyNote:{renderPage:f.renderPage}});
 try{
  expect(business.modules.some(module=>module.name==='@lotus-yunzai/daily-note')).toBe(true);
  expect(await business.dispatch('#全部体力',f.context)).toEqual([]);
  expect(f.calls).toHaveLength(4);expect(f.replies.map(String).join('\n')).toContain('125/300');
  expect(f.pages).toHaveLength(3);
 }finally{business.close();}
}));
