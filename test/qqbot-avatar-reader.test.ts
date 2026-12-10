import { expect,test } from "bun:test";
import { createQqBotAvatarReader,qqBotAvatarUrl } from "../lib/adapters/qqbot-avatar-reader.ts";
const url="https://thirdqq.qlogo.cn/qqapp/provider-avatar/100";
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=","base64");
const resolve=async()=>[{address:"1.1.1.1",family:4}];
const signal=()=>new AbortController().signal;
test("provider avatar bytes require exact HTTPS CDN, image MIME and matching raster signature",async()=>{
 const read=createQqBotAvatarReader({resolve,request:async(target,address)=>{expect(target.hostname).toBe("thirdqq.qlogo.cn");expect(address).toEqual({address:"1.1.1.1",family:4});return new Response(png,{headers:{"content-type":"image/png; charset=binary"}});}});
 expect(await read(url,signal())).toEqual(new Uint8Array(png));
 for(const unsafe of ["http://thirdqq.qlogo.cn/image","https://thirdqq.qlogo.cn.evil.test/x","https://127.0.0.1/a","https://localhost/a","https://thirdqq.qlogo.cn:8443/a","https://u:p@thirdqq.qlogo.cn/a","https://thirdqq.qlogo.cn/a#x","https://thirdqq.qlogo.cn/a\\x","https://other.file.myqcloud.com/x"] )expect(qqBotAvatarUrl(unsafe)).toBeUndefined();
 for(const hostname of ["q.qlogo.cn","q1.qlogo.cn","q2.qlogo.cn","q3.qlogo.cn","q4.qlogo.cn","qqchannel-profile-1251316161.file.myqcloud.com"])expect(qqBotAvatarUrl(`https://${hostname}/avatar`)).toBeDefined();
 for(const [content,type] of [[png,"image/jpeg"],[png,"text/html"],[Buffer.from("<svg/>"),"image/svg+xml"],[Buffer.from("<html>secret</html>"),"image/png"],[Buffer.from("{}"),"image/png"],[png.subarray(0,24),"image/png"]] as const){
  expect(await createQqBotAvatarReader({resolve,request:async()=>new Response(content,{headers:{"content-type":type}})})(url,signal())).toBeUndefined();
 }
});
test("avatar redirects remain under approved CDN/public DNS and at most two redirects",async()=>{
 let calls=0;const read=createQqBotAvatarReader({resolve,request:async()=>{calls++;return calls===1?new Response(null,{status:302,headers:{location:"https://q1.qlogo.cn/avatar"}}):new Response(png,{headers:{"content-type":"image/png"}});}});
 expect(await read(url,signal())).toEqual(new Uint8Array(png));expect(calls).toBe(2);
 let lookups=0;calls=0;const rebound=createQqBotAvatarReader({resolve:async()=>{lookups++;return[{address:lookups===1?"1.1.1.1":"10.0.0.1",family:4}];},request:async()=>{calls++;return new Response(null,{status:302,headers:{location:"https://q1.qlogo.cn/avatar"}});}});
 expect(await rebound(url,signal())).toBeUndefined();expect(calls).toBe(1);
 calls=0;expect(await createQqBotAvatarReader({resolve,request:async()=>{calls++;return new Response(null,{status:302,headers:{location:url}});}})(url,signal())).toBeUndefined();expect(calls).toBe(3);
 calls=0;expect(await createQqBotAvatarReader({resolve,request:async()=>{calls++;return new Response(null,{status:302,headers:{location:"https://127.0.0.1/secret"}});}})(url,signal())).toBeUndefined();expect(calls).toBe(1);
});
test("avatars enforce 2 MiB streaming and length bounds, reject private DNS, and cancel blocked reads",async()=>{
 let calls=0;expect(await createQqBotAvatarReader({resolve:async()=>[{address:"::1",family:6}],request:async()=>{calls++;return new Response(png,{headers:{"content-type":"image/png"}});}})(url,signal())).toBeUndefined();expect(calls).toBe(0);
 for(const response of [new Response(png,{headers:{"content-type":"image/png","content-length":"2097153"}}),new Response(new Uint8Array(2097153),{headers:{"content-type":"image/png"}}),new Response(png,{headers:{"content-type":"image/png","content-encoding":"gzip"}})])expect(await createQqBotAvatarReader({resolve,request:async()=>response})(url,signal())).toBeUndefined();
 const dnsAbort=new AbortController();const pending=createQqBotAvatarReader({resolve:async()=>{dnsAbort.abort();return new Promise(()=>{});}})(url,dnsAbort.signal);expect(await pending).toBeUndefined();
 const bodyAbort=new AbortController();const body=new ReadableStream({start(){setTimeout(()=>bodyAbort.abort(),5);}});
 expect(await createQqBotAvatarReader({resolve,request:async()=>new Response(body,{headers:{"content-type":"image/png"}})})(url,bodyAbort.signal)).toBeUndefined();
});
