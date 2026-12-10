import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmod, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
import type { ProtocolIncomingMessage } from "./optional-protocol.ts";
const text=createTranslator("core",catalog.messages);
const privateChat=(m:ProtocolIncomingMessage)=>m.conversation.kind==="private"&&["c2c","dm"].includes(m.conversation.transportKind??"");
const realm=(m:ProtocolIncomingMessage)=>JSON.stringify([m.scope.adapter,m.scope.instance,m.scope.platform??null,m.scope.account]);
interface Pending {code:string;realm:string;owner:string;expires:number;candidate:string|null;group_id:string|null;viewed:number}
interface Link {alias:string;realm:string;owner:string;group_id:string}
export async function createQqBotProfileLinks(directory:string,clock=Date.now){
 if(await realpath(directory)!==directory)throw new Error("qqbot-links-path");
 const path=join(directory,"links.sqlite");
 const info=await lstat(path).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;});
 if(info&&(!info.isFile()||info.isSymbolicLink()||(info.mode&0o077)||info.nlink!==1))throw new Error("qqbot-links-path");
 const db=new Database(path);await chmod(path,0o600);
 db.exec("PRAGMA busy_timeout=2000;CREATE TABLE IF NOT EXISTS pending(code TEXT PRIMARY KEY,realm TEXT NOT NULL,owner TEXT NOT NULL,expires INTEGER NOT NULL,candidate TEXT,group_id TEXT,viewed INTEGER NOT NULL DEFAULT 0);CREATE TABLE IF NOT EXISTS links(alias TEXT PRIMARY KEY,realm TEXT NOT NULL,owner TEXT NOT NULL,group_id TEXT NOT NULL)");
 if(!(db.query("PRAGMA table_info(links)").all() as {name:string}[]).some(row=>row.name==="generation"))db.exec("ALTER TABLE links ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
 for(const row of db.query("SELECT alias FROM links WHERE generation=''").all() as {alias:string}[])db.query("UPDATE links SET generation=? WHERE alias=?").run(randomBytes(16).toString("hex"),row.alias);
 const transaction=<T>(fn:()=>T):T=>{db.exec("BEGIN IMMEDIATE");try{db.query("DELETE FROM pending WHERE expires<=?").run(clock());const result=fn();db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}};
 return {
  close(){db.close();},
  generation(m:ProtocolIncomingMessage,principal:string){return (db.query("SELECT generation FROM links WHERE alias=? AND realm=?").get(principal,realm(m)) as {generation:string}|null)?.generation??"unlinked";},
  resolve(m:ProtocolIncomingMessage,principal:string){
   const row=db.query("SELECT * FROM links WHERE alias=? AND realm=?").get(principal,realm(m)) as Link|null;
   return row?.owner??principal;
  },
  handle(m:ProtocolIncomingMessage,input:string,principal:string):string|undefined{
   const match=/^#(关联档案|确认关联|取消关联|关联列表|解除关联)(?:\s+([a-f0-9]{32}|[a-f0-9]{64}))?$/u.exec(input.trim());if(!match)return;
   const action=match[1]!,code=match[2],r=realm(m),isPrivate=privateChat(m);
   return transaction(()=>{
    if(action==="关联档案"&&!code){
     if(!isPrivate)return text("qqbot-links.private");
     db.query("DELETE FROM pending WHERE realm=? AND owner=?").run(r,principal);
     const generated=randomBytes(16).toString("hex");db.query("INSERT INTO pending(code,realm,owner,expires) VALUES(?,?,?,?)").run(generated,r,principal,clock()+300000);
     return text("qqbot-links.created",{code:generated});
    }
    if(action==="关联列表"){
     if(!isPrivate)return text("qqbot-links.private");
     const rows=db.query("SELECT * FROM links WHERE realm=? AND owner=?").all(r,principal) as Link[];
     return rows.length?rows.map(x=>`${x.group_id} · ${x.alias}`).join("\n"):text("qqbot-links.empty");
    }
    if(action==="解除关联"){
     if(!isPrivate||!code||code.length!==64)return text("qqbot-links.private");
     db.query("DELETE FROM links WHERE realm=? AND owner=? AND alias=?").run(r,principal,code);return text("qqbot-links.removed");
    }
    if(!code||code.length!==32)return text("qqbot-links.invalid");
    const row=db.query("SELECT * FROM pending WHERE code=? AND realm=?").get(code,r) as Pending|null;
    if(!row)return text("qqbot-links.invalid");
    if(action==="关联档案"){
     if(isPrivate||!["group","channel"].includes(m.conversation.kind)||row.candidate)return text("qqbot-links.invalid");
     // Never overwrite an existing mapping based on possession of a new code alone.
     if(db.query("SELECT alias FROM links WHERE alias=?").get(principal))return text("qqbot-links.already");
     db.query("UPDATE pending SET candidate=?,group_id=? WHERE code=?").run(principal,m.conversation.id,code);return text("qqbot-links.requested",{group:m.conversation.id,actor:principal});
    }
    if(!isPrivate||row.owner!==principal)return text("qqbot-links.invalid");
    if(action==="取消关联"){db.query("DELETE FROM pending WHERE code=?").run(code);return text("qqbot-links.cancelled");}
    if(action==="确认关联"){
     if(!row.candidate)return text("qqbot-links.waiting");
     if(!row.viewed){db.query("UPDATE pending SET viewed=1 WHERE code=?").run(code);return text("qqbot-links.inspect",{group:row.group_id??"",actor:row.candidate,code});}
     if(db.query("SELECT alias FROM links WHERE alias=?").get(row.candidate))return text("qqbot-links.already");
     db.query("INSERT INTO links(alias,realm,owner,group_id,generation) VALUES(?,?,?,?,?)").run(row.candidate,r,principal,row.group_id!,randomBytes(16).toString("hex"));
     db.query("DELETE FROM pending WHERE code=?").run(code);return text("qqbot-links.confirmed");
    }
    return text("qqbot-links.invalid");
   });
  },
 };
}
