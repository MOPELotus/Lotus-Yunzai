import {test,expect} from 'bun:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createProfileStore} from '../packages/account/index.ts';
test('planet owned-role proof requires current consistent CN login and never treats selected manual UID as ownership',async()=>{
 const root=await mkdtemp(join(tmpdir(),'lotus-planet-owned-')),store=createProfileStore(root);try{
 const role={uid:'100000001',gameBiz:'hyg_cn',region:'prod_gf_cn',nickname:'fixture',chosen:true};
 await store.saveLogin(await store.openLoginSlot('42'),{stuid:'12345',stoken:'mock',mid:'mock',credentials:{cookie:'account_id=12345;cookie_token=mock;ltoken=mock',stokenCookie:'stuid=12345;stoken=mock',ltoken:'mock'},roles:{gs:[],sr:[],zzz:[],hyg:[role]}});
 expect((await store.planetRoleCatalog('42',1,{ownedOnly:true})).roles.map(r=>r.uid)).toEqual([role.uid]);
 const path=join(root,'42.yaml'),before=await readFile(path,'utf8');
 const document=Bun.YAML.parse(before) as {account:{cookie:string;current_uid:{hyg:string}}};document.account.current_uid.hyg='199999999';await writeFile(path,Bun.YAML.stringify(document));
 expect((await store.planetRoleCatalog('42',1,{ownedOnly:true})).roles.map(r=>r.uid)).toEqual([role.uid]);expect((await store.planetRoleCatalog('42',1,{ownedOnly:true})).roles.some(r=>r.uid==='199999999')).toBe(false);
 document.account.cookie='account_id=99999;cookie_token=mock';await writeFile(path,Bun.YAML.stringify(document));expect((await store.planetRoleCatalog('42',1,{ownedOnly:true})).roles).toEqual([]);
 await writeFile(path,before);await store.clearLogin('42');expect((await store.planetRoleCatalog('42',1)).roles).toHaveLength(1);expect((await store.planetRoleCatalog('42',1,{ownedOnly:true})).roles).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
