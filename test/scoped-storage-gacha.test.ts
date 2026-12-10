import { test, expect } from "bun:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoleJsonArchive } from "../packages/storage/role-json-archive.ts";
import { createGachaFileImport, type GachaFileImportContext } from "../packages/gacha/file-import.ts";
const owner="qqbot_"+"a".repeat(64),other="qqbot_"+"b".repeat(64);
const lock=async()=>({close(){}});
test("scoped archives isolate exactly one owner while numeric archives remain unchanged",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"scope-archive-"));let live=true;
 try{
 const options={subject:"test",lockSuffix:"test"};
 const legacy=createRoleJsonArchive(dir,lock,options);
 await expect(legacy.read(owner,"123")).rejects.toThrow();
 const scoped=createRoleJsonArchive(dir,lock,{...options,scopedOwner:{owner,current:()=>live}});
 for(const key of [other,"1","../x"])await expect(scoped.read(key,"123")).rejects.toThrow();
 await scoped.update({qq:owner,uid:"123"},async()=>{},()=>({document:{n:1},result:true}));
 expect(await scoped.read(owner,"123")).toEqual({n:1});
 await legacy.update({qq:"1",uid:"123"},async()=>{},()=>({document:{n:2},result:true}));
 expect(await legacy.read("1","123")).toEqual({n:2});
 live=false;await expect(scoped.read(owner,"123")).rejects.toThrow();
 }finally{await rm(dir,{recursive:true,force:true});}
});
test("revocation during prepare prevents atomic publication",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"scope-archive-revoke-"));let live=true;
 try{const archive=createRoleJsonArchive(dir,lock,{subject:"test",lockSuffix:"test",scopedOwner:{owner,current:()=>live}});
 await expect(archive.update({qq:owner,uid:"123"},async()=>{},()=>{live=false;return{document:{private:true},result:true};})).rejects.toThrow();
 expect(await readdir(join(dir,owner))).not.toContain("123.json");
 }finally{await rm(dir,{recursive:true,force:true});}
});
test("opaque imports use injected authenticated scope, isolate conversations and never synthesize QQ IDs",async()=>{
 const c=new AbortController();let current=true,writes=0;const outputs:string[]=[];
 const role={uid:"123456",nickname:"test",region:"prod_gf_cn",gameBiz:"nap_cn",chosen:true};
 const valid=new WeakSet<object>(); const token={};valid.add(token);
 const importer=createGachaFileImport({prefix:"%",gameName:"zzz",signal:c.signal,savedRole:async qq=>{expect(qq).toBe(owner);return role;},
 resolveOwner:ctx=>valid.has(ctx.profileOwner as object)?{owner,scopeKey:(ctx as any).conversation,signal:c.signal,verify:async()=>{if(!current)throw Error("revoked");}}:undefined,
 importDocument:async(_input,request)=>{await request.verifyProfile();writes++;return "done";},failure:()=>"failed"});
 const ctx=(conversation:string):GachaFileImportContext=>({profileOwner:token,message_type:"private",canReadAttachments:true,conversation,
 attachment:{name:"file.json",read:async()=>new TextEncoder().encode("{}")},reply:m=>outputs.push(m)} as GachaFileImportContext);
 try{
 const command=/^(导入)(强制)?(\d+)?$/u.exec("导入");
 await importer(ctx("A"),command);await importer(ctx("B"),null);expect(writes).toBe(0);
 expect(await importer(ctx("A"),null)).toBe("done");expect(writes).toBe(1);
 await importer(ctx("A"),command);current=false;await importer(ctx("A"),null);expect(writes).toBe(1);
 await importer({...ctx("X"),profileOwner:{}},command);expect(writes).toBe(1);
 current=true;await importer(ctx("C"),command);
 await importer({...ctx("C"),attachment:{name:"late.json",read:async()=>{current=false;return new TextEncoder().encode("{}");}}},null);expect(writes).toBe(1);
 }finally{c.abort();}
});
