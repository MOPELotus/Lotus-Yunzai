import {expect,test} from 'bun:test';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProfileStore} from '../packages/account/index.ts';
test('planet opt-in preserves other redemption, schedule and community settings, honors master and revision',async()=>{
 const root=await mkdtemp(join(tmpdir(),'planet-redeem-settings-'));
 try{
 const file=join(root,'42.yaml');await writeFile(file,'profile: {id: 1}\naccount: {cookie: old, stoken: token}\nauto_redeem: {enable: true, games: [sr], local_enrollment: false}\nschedule: {mode: fixed, fixed_time: "08:01"}\nmihoyobbs: {enable: true}\n');
 const profiles=createProfileStore(root),before=Bun.YAML.parse(await readFile(file,'utf8')) as any;
 expect(await profiles.listPlanetRedeemProfiles()).toEqual([]);
 const settings=await profiles.planetRedeemSettings('42',1);
 await profiles.setPlanetRedeemEnabled('42',1,settings.revision,true);
 expect(await profiles.listPlanetRedeemProfiles()).toEqual([{qq:'42',profileId:1}]);
 const after=Bun.YAML.parse(await readFile(file,'utf8')) as any;
 expect(after).toEqual({...before,auto_redeem:{...before.auto_redeem,planet:true}});
 await expect(profiles.setPlanetRedeemEnabled('42',1,settings.revision,false)).rejects.toBeDefined();
 const preview=await profiles.previewRedeemSettings('42',1);
 await profiles.setPreviewRedeemSettings('42',1,preview.revision,false);
 expect((await profiles.planetRedeemSettings('42',1)).enabled).toBe(false);
 expect(await profiles.listPlanetRedeemProfiles()).toEqual([]);
 const disabled=await profiles.planetRedeemSettings('42',1);
 await expect(profiles.setPlanetRedeemEnabled('42',1,disabled.revision,true)).rejects.toBeDefined();
 }finally{await rm(root,{recursive:true,force:true});}
});
