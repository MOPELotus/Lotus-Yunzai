import {expect,test} from 'bun:test';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProfileStore} from '../packages/account/index.ts';
import {checkinProfileCommands} from '../lib/checkin-profile-commands.ts';
test('individual community and normalized game-prefix toggles preserve other scopes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'checkin-command-scopes-'));try{
 await writeFile(join(root,'42.yaml'),Bun.YAML.stringify({enabled:true,user:{qq:'42'},profile:{id:1},account:{cookie:'fixture',stoken:'fixture'},mihoyobbs:{enable:true,tasks:{checkin:true},checkin_list:['2','6','10']},games:{cn:{genshin:{checkin:true},honkai_sr:{checkin:true},planet:{checkin:true}}}}));
 const store=createProfileStore(root),module=checkinProfileCommands(root,new AbortController().signal,{reconcilePlans:async()=>{},viewProfile:async()=> 'saved'});
 const send=(text:string)=>module.fallback!(text,{normalizedMessage:text,user_id:42,message_type:'private'} as never);
 expect(await send('#关闭原神社区签到')).toBe('saved');expect((await store.checkinSettings('42',1)).communityForums).toEqual(['6','10']);
 expect((await store.checkinSettings('42',1)).games.genshin!.enabled).toBe(true);
 expect(await send('#星布谷地关闭社区签到')).toBe('saved');expect((await store.checkinSettings('42',1)).communityForums).toEqual(['6']);
 expect(await send('#开启原神社区签到')).toBe('saved');expect((await store.checkinSettings('42',1)).communityForums).toEqual(['6','2']);
 expect(await send('#星铁关闭游戏签到')).toBe('saved');expect((await store.checkinSettings('42',1)).games.honkai_sr!.enabled).toBe(false);expect((await store.checkinSettings('42',1)).games.genshin!.enabled).toBe(true);
 }finally{await rm(root,{recursive:true,force:true});}
});
