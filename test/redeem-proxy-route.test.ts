import {expect,test} from 'bun:test';
import {createServer} from 'node:http';
import {configureOutboundProxy} from '../packages/http/outbound-proxy.ts';
import {requestOfficialJson} from '../packages/hoyo-client/redeem-preview/http.ts';
test('native official TLS fallback uses the configured CONNECT proxy and never falls back to a direct socket',async()=>{
 let seen='';const server=createServer();server.on('connect',(req,socket)=>{seen=req.url??'';socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();if(!address||typeof address==='string')throw Error('fixture listener missing');
 try{configureOutboundProxy(`http://127.0.0.1:${address.port}`);await expect(requestOfficialJson('https://api-takumi.mihoyo.com/event/miyolive/index',{timeoutMs:2000})).rejects.toThrow('403');expect(seen).toBe('api-takumi.mihoyo.com:443');}
 finally{configureOutboundProxy(undefined);await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
});
