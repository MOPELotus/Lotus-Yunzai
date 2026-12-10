import {expect,test} from "bun:test";
import {CommandRegistry} from "../lib/commands.ts";
import {weatherCommands} from "../lib/weather-command.ts";
import {generalToolCommands} from "../lib/general-tools.ts";
import {createOptionalProtocolDispatcher} from "../lib/adapters/optional-protocol-dispatch.ts";
import type {ProtocolIncomingMessage,ProtocolReplyPart,ProtocolSend} from "../lib/adapters/optional-protocol.ts";
function incoming(text:string):ProtocolIncomingMessage{return{scope:{adapter:"qqbot",instance:"public-fixture",account:"fixture"},conversation:{kind:"group",id:"opaque-room"},actor:"opaque-user",messageId:text,parts:[{type:"text",text}]};}
test("native public weather and general-tools reach QQBot dispatch without numeric identity or private profiles",async()=>{
 const life=new AbortController(),registry=new CommandRegistry();let queries=0,reads=0;
 registry.registerModule(weatherCommands(life.signal,async(city)=>{queries++;expect(city).toBe("北京");return{message:"fixture weather unavailable"};}));
 registry.registerModule(generalToolCommands(life.signal,async(url,init)=>{reads++;expect(init.credentials).toBe("omit");expect(url.hostname).toBe("www.ghxi.com");return Response.json({code:200,data:{list:[{title:"fixture app",url:"https://www.ghxi.com/fixture"}]}});}));
 const output:ProtocolReplyPart[][]=[];const send:ProtocolSend=async(parts)=>{output.push([...parts]);return{status:"accepted",messageId:"sent"};};
 send.many=async(messages)=>{output.push(...messages.map(parts=>[...parts]));return{status:"complete",completed:messages.length,remaining:0,receipts:messages.map(()=>({status:"accepted",messageId:"sent"}))};};
 const dispatch=createOptionalProtocolDispatcher(registry,()=>true);
 await dispatch(incoming("#北京天气"),life.signal,send);
 expect(queries).toBe(1);expect(JSON.stringify(output)).toContain("fixture weather unavailable");
 output.length=0;await dispatch(incoming("#推荐软件"),life.signal,send);
 expect(reads).toBe(2);expect(JSON.stringify(output)).toContain("fixture app");
 expect(JSON.stringify(output)).not.toContain("unsupported-identity");life.abort();
});
