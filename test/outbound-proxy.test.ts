import {expect,test} from 'bun:test';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {configureOutboundProxy,getOutboundProxyAddress,isInternalEndpoint,proxyFetch} from '../packages/http/outbound-proxy.ts';
import {readLocalConfig} from '../lib/config.ts';
test('all external fetches obey configured proxy even when callers opt out; private services stay direct',async()=>{
 const calls:any[]=[];const request=Object.assign(async(input:any,init:any)=>{calls.push({input,init});return new Response('ok');},{preconnect:()=>{}}) as unknown as typeof fetch;
 const wrapped=proxyFetch(request,'http://127.0.0.1:17891/');
 for(const host of ['hk4e-api.mihoyo.com','api-takumi-record.mihoyo.com','github.com','hoyolab.com','169.254.169.254'])await wrapped(`https://${host}/`,{proxy:false,headers:{Accept:'test'}});
 for(const call of calls){expect(call.init.proxy).toEqual({url:'http://127.0.0.1:17891/',headers:{},respectNoProxy:false});expect(call.init.headers.Accept).toBe('test');}
 for(const host of ['127.0.0.1','localhost','10.0.0.1','192.168.1.4','172.16.0.1','[::1]','[fd12::1]','[::ffff:127.0.0.1]']){await wrapped(new Request(`http://${host}/`),{proxy:'http://unwanted:1234'});expect(calls.at(-1).init.proxy).toBe(false);}
 expect(isInternalEndpoint('https://172.32.0.1/')).toBe(false);expect(isInternalEndpoint('https://example.com/')).toBe(false);expect(wrapped.preconnect).toBe(request.preconnect);
});
test('global installation is reversible, avoids duplicate layers and respects injected fetch replacements',async()=>{
 const original=fetch,calls:any[]=[];
 const mock=(async(_input:any,init:any)=>{calls.push(init);return new Response('ok');}) as typeof fetch;
 try{globalThis.fetch=mock;configureOutboundProxy('http://127.0.0.1:17891');configureOutboundProxy('http://127.0.0.1:17892');await fetch('https://mihoyo.com',{proxy:false});expect(calls).toHaveLength(1);expect(calls[0].proxy.url).toBe('http://127.0.0.1:17892/');expect(getOutboundProxyAddress()).toBe('http://127.0.0.1:17892/');configureOutboundProxy(undefined);expect(fetch).toBe(mock);expect(getOutboundProxyAddress()).toBeUndefined();
 globalThis.fetch=mock;configureOutboundProxy('http://127.0.0.1:17891');let injected=0;globalThis.fetch=(async()=>{injected++;return new Response('test');}) as unknown as typeof fetch;configureOutboundProxy('http://127.0.0.1:17891');await fetch('https://mihoyo.com');expect(injected).toBe(1);
 }finally{configureOutboundProxy(undefined);globalThis.fetch=original;}
});
test('bot proxy uses modern config with legacy fallback and empty modern config disables legacy proxy',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bot-proxy-')),root=pathToFileURL(dir+'/');try{await mkdir(join(dir,'config/config'),{recursive:true});await writeFile(join(dir,'config/config/bot.yaml'),'proxyAddress: http://127.0.0.1:17891\n');expect((await readLocalConfig(root,'bot')).proxyAddress).toBe('http://127.0.0.1:17891');await writeFile(join(dir,'config/bot.yaml'),'{}');expect((await readLocalConfig(root,'bot')).proxyAddress).toBeUndefined();}finally{await rm(dir,{recursive:true,force:true});}
});

test('configured bot proxy propagates to child processes and restores all previous environment values',async()=>{
 const keys=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'] as const;
 const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]])),noProxy=process.env.NO_PROXY;
 try{process.env.HTTP_PROXY='http://old:1111';delete process.env.http_proxy;configureOutboundProxy('http://127.0.0.1:17891');
 for(const key of keys)expect(process.env[key]).toBe('http://127.0.0.1:17891/');expect(process.env.NO_PROXY).toBe(noProxy);
 const child=Bun.spawn([process.execPath,'-e','process.stdout.write(process.env.HTTPS_PROXY)'],{stdout:'pipe',stderr:'pipe'});expect(await new Response(child.stdout).text()).toBe('http://127.0.0.1:17891/');expect(await child.exited).toBe(0);
 configureOutboundProxy('http://127.0.0.1:17892');configureOutboundProxy(false);expect(process.env.HTTP_PROXY).toBe('http://old:1111');expect(process.env.http_proxy).toBeUndefined();expect(process.env.NO_PROXY).toBe(noProxy);
 }finally{configureOutboundProxy(undefined);for(const key of keys){if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}}
});
