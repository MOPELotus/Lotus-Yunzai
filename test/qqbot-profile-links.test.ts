import {expect,test} from "bun:test";
import {mkdtemp,rm,mkdir} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createQqBotProfileLinks} from "../lib/adapters/qqbot-profile-links.ts";
import {qqBotProfilePrincipal} from "../lib/adapters/qqbot-profiles.ts";
import type {ProtocolIncomingMessage} from "../lib/adapters/optional-protocol.ts";
const m=(actor:string,kind:"private"|"group",account="app"):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"main",platform:"qq",account},actor,conversation:{kind,transportKind:kind==="private"?"c2c":"group",id:kind==="private"?actor:"group1"},messageId:"m",parts:[]});
test("pairing requires group claim and same private owner twice-confirm, persistent replay-safe mapping and explicit detach",async()=>{
 const root=await mkdtemp(join(tmpdir(),"qqbot-links-"));let now=1000;const a=m("owner","private"),g=m("groupactor","group");const ap=qqBotProfilePrincipal(a),gp=qqBotProfilePrincipal(g);
 const links=await createQqBotProfileLinks(root,()=>now);
 try{
  const code=links.handle(a,"#关联档案",ap)!.match(/[a-f0-9]{32}/u)![0];
  expect(links.handle(m("other","private"),`#确认关联 ${code}`,qqBotProfilePrincipal(m("other","private")))).toContain("无效");
  expect(links.handle(m("groupactor","group","otherapp"),`#关联档案 ${code}`,gp)).toContain("无效");
  expect(links.handle(g,`#关联档案 ${code}`,gp)).toContain("申请");expect(links.resolve(g,gp)).toBe(gp);
  expect(links.handle(a,`#确认关联 ${code}`,ap)).toContain("group1");expect(links.resolve(g,gp)).toBe(gp);
  expect(links.handle(a,`#确认关联 ${code}`,ap)).toContain("关联完成");expect(links.resolve(g,gp)).toBe(ap);
  expect(links.handle(a,`#确认关联 ${code}`,ap)).toContain("无效");
  const reopened=await createQqBotProfileLinks(root,()=>now);expect(reopened.resolve(g,gp)).toBe(ap);reopened.close();
  links.handle(a,`#解除关联 ${gp}`,ap);expect(links.resolve(g,gp)).toBe(gp);
  const old=links.handle(a,"#关联档案",ap)!.match(/[a-f0-9]{32}/u)![0];now+=300001;expect(links.handle(g,`#关联档案 ${old}`,gp)).toContain("无效");
 }finally{links.close();await rm(root,{recursive:true,force:true});}
});
