import { expect, test } from "bun:test";
import { createQqBotAttachmentReader, isPublicQqBotAttachmentAddress, qqBotAttachmentUrl } from "../lib/adapters/qqbot-attachments.ts";
import type { ProtocolIncomingMessage } from "../lib/adapters/optional-protocol.ts";
const file={type:"file" as const,id:"https://grouptalk.c2c.qq.com/asn.com/qqdownloadftnv5?sign=fixture",name:"records.json"};
const message:ProtocolIncomingMessage={scope:{adapter:"qqbot",platform:"qq",instance:"test",account:"app"},conversation:{kind:"private",transportKind:"c2c",id:"actor"},actor:"actor",messageId:"incoming",parts:[file]};
const publicResolve=async()=>[{address:"1.1.1.1",family:4}];
test("QQBot reads only actual provider attachment parts on exact secure CDN hosts",async()=>{
 for(const url of ["http://multimedia.nt.qq.com.cn/download","https://multimedia.nt.qq.com.cn.evil.test/download","https://localhost/file","https://127.0.0.1/file","https://multimedia.nt.qq.com.cn:8443/file","https://user:pass@multimedia.nt.qq.com.cn/file","https://multimedia.nt.qq.com.cn/file#fragment","https://multimedia.nt.qq.com.cn/\\evil"] )expect(qqBotAttachmentUrl(url)).toBeUndefined();
 let calls=0;const read=createQqBotAttachmentReader({resolve:publicResolve,request:async(url,address,signal)=>{calls++;expect(url.hostname).toBe("grouptalk.c2c.qq.com");expect(address).toEqual({address:"1.1.1.1",family:4});expect(signal.aborted).toBe(false);return new Response("{\"records\":[]}");}});
 expect(new TextDecoder().decode(await read(message,file,new AbortController().signal))).toBe('{"records":[]}');
 expect(await read(message,{...file},new AbortController().signal)).toBeUndefined();
 expect(await read({...message,scope:{...message.scope,adapter:"onebot"}},file,new AbortController().signal)).toBeUndefined();expect(calls).toBe(1);
});
test("CDN DNS private, local, mapped and mixed public/private results fail before network",async()=>{
 for(const ip of ["0.0.0.0","10.1.2.3","100.64.0.1","127.0.0.1","169.254.1.1","172.16.0.1","192.168.1.1","198.18.1.1","224.0.0.1","255.255.255.255","::1","2::1","fe80::1","fc00::1","::ffff:127.0.0.1","2001:db8::1"] )expect(isPublicQqBotAttachmentAddress(ip)).toBe(false);
 expect(isPublicQqBotAttachmentAddress("1.1.1.1")).toBe(true);expect(isPublicQqBotAttachmentAddress("2606:4700:4700::1111")).toBe(true);
 let calls=0;const read=createQqBotAttachmentReader({resolve:async()=>[{address:"1.1.1.1",family:4},{address:"127.0.0.1",family:4}],request:async()=>{calls++;return new Response("bad");}});
 expect(await read(message,file,new AbortController().signal)).toBeUndefined();expect(calls).toBe(0);
});
test("redirects revalidate each CDN and DNS address and never forward credentials",async()=>{
 const visited:string[]=[];const read=createQqBotAttachmentReader({resolve:publicResolve,request:async url=>{visited.push(url.hostname);return visited.length===1?new Response(null,{status:302,headers:{location:"https://multimedia.nt.qq.com.cn/download?fixture=1"}}):new Response(Uint8Array.of(1,2,3));}});
 expect(await read(message,file,new AbortController().signal)).toEqual(Uint8Array.of(1,2,3));expect(visited).toEqual(["grouptalk.c2c.qq.com","multimedia.nt.qq.com.cn"]);
 let calls=0;const deny=createQqBotAttachmentReader({resolve:publicResolve,request:async()=>{calls++;return new Response(null,{status:302,headers:{location:"https://127.0.0.1/secret"}});}});
 expect(await deny(message,file,new AbortController().signal)).toBeUndefined();expect(calls).toBe(1);
 const loop=createQqBotAttachmentReader({resolve:publicResolve,request:async()=>{calls++;return new Response(null,{status:302,headers:{location:file.id}});}});
 expect(await loop(message,file,new AbortController().signal)).toBeUndefined();expect(calls).toBe(4);
});
test("attachment size, declared length, HTTP errors and aborts are bounded without URL errors",async()=>{
 for(const response of [new Response("x",{headers:{"content-length":"16777217"}}),new Response("x",{headers:{"content-length":"2"}}),new Response("x",{status:403}),new Response("x",{headers:{"content-encoding":"gzip"}}),new Response(new Uint8Array(16777217))]){
  const read=createQqBotAttachmentReader({resolve:publicResolve,request:async()=>response});expect(await read(message,file,new AbortController().signal)).toBeUndefined();
 }
 const c=new AbortController();const pending=createQqBotAttachmentReader({resolve:async()=>{c.abort();return new Promise(()=>{});}})(message,file,c.signal);expect(await pending).toBeUndefined();
 const streamController=new AbortController();const read=createQqBotAttachmentReader({resolve:publicResolve,request:async()=>new Response(new ReadableStream({start(){setTimeout(()=>streamController.abort(),5);}}))});
 expect(await read(message,file,streamController.signal)).toBeUndefined();
});
