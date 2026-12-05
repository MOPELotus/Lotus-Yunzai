import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createProfileStore,type GameRole} from '../packages/account/index.ts';
const role:GameRole={uid:'100000001',gameBiz:'hyg_cn',region:'prod_gf_cn',nickname:'Fixture',chosen:true};
async function fixture(run:(store:ReturnType<typeof createProfileStore>,path:string)=>Promise<void>,planet?:boolean){
 const dir=await mkdtemp(join(tmpdir(),'lotus-planet-profile-')); const path=join(dir,'42.yaml');
 await Bun.write(path,Bun.YAML.stringify({user:{qq:'42'},enabled:true,account:{stuid:'123',ltuid:'123',stoken:'test',cookie:'ltuid=123;cookie_token=test',game_roles:{gs:[]},current_uid:{gs:'100000002'}},games:{cn:{genshin:{checkin:true},...(planet===undefined?{}:{planet:{checkin:planet}})},os:{enable:true,private_fixture:'preserve'}},mihoyobbs:{enable:true,tasks:{checkin:true},checkin_list:[2,6]},schedule:{mode:'fixed',fixed_time:'13:17'}}));
 try{await run(createProfileStore(dir),path)}finally{await rm(dir,{recursive:true,force:true})}
}
test('planet defaults require a valid bound role and preserve schedule, credentials and overseas settings',()=>fixture(async(store,path)=>{
 const initial=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[]);
 let current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);
 expect(current.games.cn.planet).toBeUndefined();expect(current.mihoyobbs.checkin_list).toEqual(['2','6','10']);
 revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.games.cn.planet.checkin).toBe(true);
 expect(current.schedule).toEqual(initial.schedule);expect(current.games.os).toEqual(initial.games.os);
 expect(current.account.cookie).toBe(initial.account.cookie);expect(current.account.current_uid).toEqual(initial.account.current_uid);
 expect(current.account.game_roles.hyg[0].game_biz).toBe('hyg_cn');
 const web=await store.webCheckinSettings('42',1);expect(web.games.planet).toBe(true);
}));
test('explicit planet opt-out survives discovery; community migration runs once',()=>fixture(async(store,path)=>{
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 let current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.games.cn.planet.checkin).toBe(false);
 current.mihoyobbs.checkin_list=[2];await Bun.write(path,Bun.YAML.stringify(current));
 revision=(await store.accountContext('42',1)).revision;await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.mihoyobbs.checkin_list).toEqual([2]);
},false));
test('foreign or mismatched planet roles do not enable game checkin and stale writes fail',()=>fixture(async(store,path)=>{
 const revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[{...role,gameBiz:'hyg_global'}, {...role,region:'unexpected'}]);
 const current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.games.cn.planet).toBeUndefined();expect(current.account.game_roles.hyg).toEqual([]);
 await expect(store.syncPlanetCheckinDefaults('42',1,revision,[role])).rejects.toMatchObject({code:'changed'});
}));
test('saveRoles preserves explicit hyg catalog and applies game default without selecting a new UID',()=>fixture(async(store,path)=>{
 const revision=(await store.accountContext('42',1)).revision;
 await store.saveRoles('42',1,revision,{gs:[],sr:[],zzz:[],hyg:[role]});
 const current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.games.cn.planet.checkin).toBe(true);expect(current.account.current_uid.hyg).toBeUndefined();
}));
test('disabled game and community services remain disabled after discovery',()=>fixture(async(store,path)=>{
 const initial=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);
 initial.games.cn={enable:false,genshin:{checkin:true}};initial.mihoyobbs.enable=false;
 await Bun.write(path,Bun.YAML.stringify(initial));
 const revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 const current=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(current.games.cn.planet).toBeUndefined();
 expect(current.mihoyobbs).toEqual(initial.mihoyobbs);expect(current.profile).toBeUndefined();
}));
test('a partial main-game role refresh retains stored planet roles and user choices',()=>fixture(async(store,path)=>{
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 const before=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);
 revision=(await store.accountContext('42',1)).revision;
 await store.saveRoles('42',1,revision,{gs:[],sr:[],zzz:[]});
 const after=(Bun.YAML.parse(await Bun.file(path).text()) as Record<string, any>);expect(after.account.game_roles.hyg).toEqual(before.account.game_roles.hyg);
 expect(after.games.cn.planet).toEqual(before.games.cn.planet);
}));
test('test_unregistered_discovery_keeps_checkin_disabled_and_first_command_enables_all_cn_communities',()=>fixture(async(store,path)=>{
 const original=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 original.enabled=false;await Bun.write(path,Bun.YAML.stringify(original));
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 let current=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 expect(current.games.cn.planet).toBeUndefined();expect(current.mihoyobbs.checkin_list).toEqual([2,6]);
 expect(current.profile).toBeUndefined();expect(current.account.game_roles.hyg).toHaveLength(1);
 revision=(await store.accountContext('42',1)).revision;
 await store.setCheckinEnabled('42',1,revision,true,undefined,undefined,undefined,900);
 current=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 expect(current.games.cn.planet.checkin).toBe(true);expect(current.mihoyobbs.checkin_list).toEqual(['1','2','3','4','5','6','8','9','10']);
 expect(current.schedule).toEqual(original.schedule);
}));
test('group registration inherits a single enabled game with stored planet UID',()=>fixture(async(store,path)=>{
 const original=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 original.enabled=false;await Bun.write(path,Bun.YAML.stringify(original));
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 revision=(await store.accountContext('42',1)).revision;await store.registerGroupCheckin('42',1,revision,900);
 const current=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 expect(current.games.cn.planet.checkin).toBe(true);expect(current.mihoyobbs.checkin_list).toContain('10');
}));
test('test_web_first_enable_preserves_explicit_valley_off_and_community_selection',()=>fixture(async(store,path)=>{
 const original=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 original.enabled=false;await Bun.write(path,Bun.YAML.stringify(original));
 let revision=(await store.accountContext('42',1)).revision;
 await store.syncPlanetCheckinDefaults('42',1,revision,[role]);
 const settings=await store.webCheckinSettings('42',1);
 await store.setWebCheckinSettings('42',1,settings.revision,{...settings,enabled:true});
 const current=Bun.YAML.parse(await Bun.file(path).text()) as Record<string,any>;
 expect(current.games.cn.planet.checkin).toBe(false);expect(current.mihoyobbs.checkin_list).toEqual(original.mihoyobbs.checkin_list);
 expect(current.schedule).toEqual(original.schedule);expect(current.account.cookie).toBe(original.account.cookie);expect(current.games.os).toEqual(original.games.os);
}));
