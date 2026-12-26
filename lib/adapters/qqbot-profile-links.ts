import { hasPublicMode, samePath } from "../private-path.ts";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
import { protocolConversationKey, type ProtocolIncomingMessage, type ProtocolScope, type ProtocolConversation } from "./optional-protocol.ts";
const text=createTranslator("core",catalog.messages);
const privateChat=(m:ProtocolIncomingMessage)=>m.conversation.kind==="private"&&["c2c","dm"].includes(m.conversation.transportKind??"");
const realm=(m:Pick<ProtocolIncomingMessage,"scope">)=>JSON.stringify([m.scope.adapter,m.scope.instance,m.scope.platform??null,m.scope.account]);
interface Pending {code:string;realm:string;owner:string;expires:number;candidate:string|null;group_id:string|null;viewed:number;context:string;epoch:string}
interface Link {alias:string;realm:string;owner:string;group_id:string;generation:string;context:string;epoch:string;owner_context:string;owner_epoch:string}
export async function createQqBotProfileLinks(directory:string,clock=Date.now){
 if(!samePath(await realpath(directory), directory))throw new Error("qqbot-links-path");
 const path=join(directory,"links.sqlite");
 const info=await lstat(path).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;});
 if(info&&(!info.isFile()||info.isSymbolicLink()||hasPublicMode(info)||info.nlink!==1))throw new Error("qqbot-links-path");
 const db=new Database(path);await chmod(path,0o600);
 db.exec("PRAGMA busy_timeout=2000;CREATE TABLE IF NOT EXISTS pending(code TEXT PRIMARY KEY,realm TEXT NOT NULL,owner TEXT NOT NULL,expires INTEGER NOT NULL,candidate TEXT,group_id TEXT,viewed INTEGER NOT NULL DEFAULT 0);CREATE TABLE IF NOT EXISTS links(alias TEXT PRIMARY KEY,realm TEXT NOT NULL,owner TEXT NOT NULL,group_id TEXT NOT NULL)");
 if(!(db.query("PRAGMA table_info(links)").all() as {name:string}[]).some(row=>row.name==="generation"))db.exec("ALTER TABLE links ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
 for(const row of db.query("SELECT alias FROM links WHERE generation=''").all() as {alias:string}[])db.query("UPDATE links SET generation=? WHERE alias=?").run(randomBytes(16).toString("hex"),row.alias);
 for(const table of ["links","pending"])for(const column of table==="links"?["context","epoch","owner_context","owner_epoch"]:["context","epoch"]){
  if(!(db.query(`PRAGMA table_info(${table})`).all() as {name:string}[]).some(row=>row.name===column))db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
 }
 db.exec("CREATE TABLE IF NOT EXISTS authorization_epochs(realm TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,actor TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(realm,kind,target,actor));CREATE TABLE IF NOT EXISTS principal_epochs(realm TEXT NOT NULL,principal TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(realm,principal));CREATE TABLE IF NOT EXISTS revoked_events(realm TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(realm,event))");
 const encode=(m:ProtocolIncomingMessage)=>JSON.stringify({scope:m.scope,conversation:m.conversation,actor:m.actor});
 const decode=(value:string):ProtocolIncomingMessage|undefined=>{try{const m=JSON.parse(value) as ProtocolIncomingMessage;return typeof m.actor==="string"&&m.actor.length&&typeof m.scope?.account==="string"&&typeof m.conversation?.id==="string"?m:undefined;}catch{return;}};
 function epoch(m:ProtocolIncomingMessage){
  const rows=db.query("SELECT kind,target,actor,generation FROM authorization_epochs WHERE realm=? AND ((kind='conversation' AND target=?) OR (kind='guild' AND target=?) OR (kind='channel' AND target=?)) AND (actor='' OR actor=?) ORDER BY kind,target,actor")
   .all(realm(m),protocolConversationKey(m),m.conversation.parentId??"",m.conversation.kind==="channel"&&m.conversation.parentId?JSON.stringify([m.conversation.parentId,m.conversation.id]):"",m.actor) as {kind:string;target:string;actor:string;generation:string}[];
  return rows.length?createHash("sha256").update(JSON.stringify(rows)).digest("hex"):"";
 }
 const principalEpoch=(r:string,principal:string)=>(db.query("SELECT generation FROM principal_epochs WHERE realm=? AND principal=?").get(r,principal) as {generation:string}|null)?.generation??"";
 const rotatePrincipal=(r:string,principal:string)=>db.query("INSERT INTO principal_epochs(realm,principal,generation) VALUES(?,?,?) ON CONFLICT(realm,principal) DO UPDATE SET generation=excluded.generation").run(r,principal,randomBytes(16).toString("hex"));
 function resolveLink(m:ProtocolIncomingMessage,principal:string):Link|undefined{
  if(privateChat(m))db.query("UPDATE links SET owner_context=?,owner_epoch=? WHERE realm=? AND owner=? AND owner_context=''").run(encode(m),epoch(m),realm(m),principal);
  const row=db.query("SELECT * FROM links WHERE alias=? AND realm=?").get(principal,realm(m)) as Link|null;if(!row)return;
  const bound=decode(row.context);if(row.context&&(!bound||bound.actor!==m.actor||protocolConversationKey(bound)!==protocolConversationKey(m)))return;
  const current=epoch(m),owner=decode(row.owner_context);
  if((!row.context&&current)||row.context&&row.epoch!==current||owner&&row.owner_epoch!==epoch(owner)){
   db.query("DELETE FROM links WHERE realm=? AND alias=?").run(realm(m),principal);return;
  }
  if(!row.context){db.query("UPDATE links SET context=?,epoch=? WHERE realm=? AND alias=?").run(encode(m),current,realm(m),principal);row.context=encode(m);row.epoch=current;}
  return row;
 }
 const transaction=<T>(fn:()=>T):T=>{db.exec("BEGIN IMMEDIATE");try{db.query("DELETE FROM pending WHERE expires<=?").run(clock());const result=fn();db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}};
 return {
  close(){db.close();},
  confirmedContexts(scope:ProtocolScope,owner:string,includePrivate=false){
   const r=realm({scope}),privateContexts:ReturnType<typeof decode>[]=[];const rows=(db.query("SELECT * FROM links WHERE realm=? AND owner=?").all(r,owner) as Link[]).flatMap(row=>{
    const context=decode(row.context);if(!context||realm(context)!==r||!["group","channel"].includes(context.conversation.kind))return[];
    const live=resolveLink(context,row.alias);if(live?.owner===owner&&includePrivate){const p=decode(row.owner_context);if(p&&privateChat(p)&&realm(p)===r)privateContexts.push(p);}return live?.owner===owner?[{context,alias:row.alias,generation:this.generation(context,row.alias)}]:[];
   });
   if(includePrivate)for(const context of privateContexts)if(context&&!rows.some(row=>protocolConversationKey(row.context)===protocolConversationKey(context)))rows.push({context,alias:owner,generation:this.generation(context,owner)});
   return rows;
  },
  wasRevoked(scope:ProtocolScope,eventId?:string){return !!eventId&&!!db.query("SELECT event FROM revoked_events WHERE realm=? AND event=?").get(realm({scope}),eventId);},
  generation(m:ProtocolIncomingMessage,principal:string){const base=resolveLink(m,principal)?.generation??"unlinked",revision=epoch(m),identity=principalEpoch(realm(m),principal);return revision||identity?createHash("sha256").update(JSON.stringify([base,revision,identity])).digest("hex"):base;},
  resolve(m:ProtocolIncomingMessage,principal:string){
   return resolveLink(m,principal)?.owner??principal;
  },
  revoke(target:{scope:ProtocolScope;conversation?:ProtocolConversation;guildId?:string;channelId?:string;actor?:string;principal?:string;privateOwner?:string;eventId?:string}){
   const r=realm({scope:target.scope}),kind=target.channelId?"channel":target.guildId?"guild":"conversation",key=target.channelId?JSON.stringify([target.guildId,target.channelId]):target.guildId??protocolConversationKey({scope:target.scope,conversation:target.conversation!});
   return transaction(()=>{
    if(target.eventId&&db.query("SELECT event FROM revoked_events WHERE realm=? AND event=?").get(r,target.eventId))return false;
    if(target.eventId)db.query("INSERT INTO revoked_events(realm,event) VALUES(?,?)").run(r,target.eventId);
    db.query("INSERT INTO authorization_epochs(realm,kind,target,actor,generation) VALUES(?,?,?,?,?) ON CONFLICT(realm,kind,target,actor) DO UPDATE SET generation=excluded.generation").run(r,kind,key,target.actor??"",randomBytes(16).toString("hex"));
    const matches=(m:ProtocolIncomingMessage|undefined)=>!!m&&(target.actor===undefined||m.actor===target.actor)&&(target.channelId?m.conversation.kind==="channel"&&m.conversation.parentId===target.guildId&&m.conversation.id===target.channelId:target.guildId?m.conversation.parentId===target.guildId:protocolConversationKey(m)===key);
    for(const row of db.query("SELECT * FROM links WHERE realm=?").all(r) as Link[]){if(row.alias===target.principal||row.owner===target.privateOwner||matches(decode(row.context))||matches(decode(row.owner_context)))db.query("DELETE FROM links WHERE realm=? AND alias=?").run(r,row.alias);}
    for(const row of db.query("SELECT * FROM pending WHERE realm=?").all(r) as Pending[]){if(row.candidate===target.principal||row.owner===target.privateOwner||matches(decode(row.context)))db.query("DELETE FROM pending WHERE code=? AND realm=?").run(row.code,r);}
    return true;
   });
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
     const existing=db.query("SELECT alias FROM links WHERE realm=? AND owner=? AND alias=?").get(r,principal,code);
     if(existing){rotatePrincipal(r,code);db.query("DELETE FROM links WHERE realm=? AND owner=? AND alias=?").run(r,principal,code);}return text("qqbot-links.removed");
    }
    if(!code||code.length!==32)return text("qqbot-links.invalid");
    const row=db.query("SELECT * FROM pending WHERE code=? AND realm=?").get(code,r) as Pending|null;
    if(!row)return text("qqbot-links.invalid");
    if(action==="关联档案"){
     if(isPrivate||!["group","channel"].includes(m.conversation.kind)||row.candidate)return text("qqbot-links.invalid");
     // Never overwrite an existing mapping based on possession of a new code alone.
     if(resolveLink(m,principal))return text("qqbot-links.already");
     db.query("UPDATE pending SET candidate=?,group_id=?,context=?,epoch=? WHERE code=?").run(principal,m.conversation.id,encode(m),epoch(m),code);return text("qqbot-links.requested",{group:m.conversation.id,actor:principal});
    }
    if(!isPrivate||row.owner!==principal)return text("qqbot-links.invalid");
    if(action==="取消关联"){db.query("DELETE FROM pending WHERE code=?").run(code);return text("qqbot-links.cancelled");}
    if(action==="确认关联"){
     if(!row.candidate)return text("qqbot-links.waiting");
     const candidate=decode(row.context);if(!candidate||realm(candidate)!==r||epoch(candidate)!==row.epoch){db.query("DELETE FROM pending WHERE code=?").run(code);return text("qqbot-links.invalid");}
     if(!row.viewed){db.query("UPDATE pending SET viewed=1 WHERE code=?").run(code);return text("qqbot-links.inspect",{group:row.group_id??"",actor:row.candidate,code});}
     if(resolveLink(candidate,row.candidate))return text("qqbot-links.already");
     rotatePrincipal(r,row.candidate);
     db.query("INSERT INTO links(alias,realm,owner,group_id,generation,context,epoch,owner_context,owner_epoch) VALUES(?,?,?,?,?,?,?,?,?)").run(row.candidate,r,principal,row.group_id!,randomBytes(16).toString("hex"),row.context,row.epoch,encode(m),epoch(m));
     db.query("DELETE FROM pending WHERE code=?").run(code);return text("qqbot-links.confirmed");
    }
    return text("qqbot-links.invalid");
   });
  },
 };
}
