import { expect, test } from 'bun:test';
import { runUpdateFetch, retryableGitFetchFailure } from '../lib/update-fetch-retry.ts';
import { runUpdateProcess } from '../lib/update-build.ts';

test('Git fetch retries only transient network failures; permanent errors take precedence',()=>{
 for(const error of ['ECONNRESET','gnutls_handshake() failed: TLS connection was non-properly terminated','Connection reset by peer','curl 92 HTTP/2 INTERNAL_ERROR','early EOF','The requested URL returned error: 503','HTTP/2 429'])expect(retryableGitFetchFailure(error)).toBe(true);
 for(const error of ['Authentication failed','repository not found','invalid refspec','Permission denied; ECONNRESET',"couldn't find remote ref main",'bad object; early EOF','unknown fatal error'])expect(retryableGitFetchFailure(error)).toBe(false);
 expect(retryableGitFetchFailure('',true)).toBe(true);
});
test('fetch recovery retries in place, bounds attempts and stops on success/permanent errors',async()=>{
 const pauses:number[]=[];let calls=0;
 const options={pause:async(ms:number)=>{pauses.push(ms)},run:async(...args:Parameters<typeof runUpdateProcess>)=>{calls++;args[5]?.({code:calls===3?0:128,timedOut:false,stderr:'connection reset by peer'});return calls===3}};
 expect(await runUpdateFetch('.',{},['git','fetch'],undefined,options)).toBe(true);expect(calls).toBe(3);expect(pauses).toEqual([400,1000]);
 calls=0;expect(await runUpdateFetch('.',{},['git','fetch'],undefined,{pause:options.pause,run:async(...args)=>{calls++;args[5]?.({code:128,timedOut:false,stderr:'Authentication failed'});return false}})).toBe(false);expect(calls).toBe(1);
 calls=0;expect(await runUpdateFetch('.',{},['git','fetch'],undefined,{pause:async()=>{},run:async(...args)=>{calls++;args[5]?.({code:128,timedOut:false,stderr:'early EOF'});return false}})).toBe(false);expect(calls).toBe(3);
});
test('fetch cancellation during backoff starts no further attempt',async()=>{
 const controller=new AbortController();let calls=0;
 await expect(runUpdateFetch('.',{},['git','fetch'],controller.signal,{run:async(...args)=>{calls++;args[5]?.({code:128,timedOut:false,stderr:'early EOF'});return false},pause:async()=>{controller.abort()}})).rejects.toThrow();expect(calls).toBe(1);
});
test('process diagnostics retain bounded stderr without publishing it; timeout is explicit',async()=>{
 let captured='';const ok=await runUpdateProcess(process.cwd(),{PATH:process.env.PATH},[process.execPath,'-e','process.stderr.write("x".repeat(200000));process.exit(1)'],2000,undefined,result=>{captured=result.stderr;expect(result.code).toBe(1);expect(result.timedOut).toBe(false)});
 expect(ok).toBe(false);expect(captured.length).toBe(64*1024);
 let timedOut=false;expect(await runUpdateProcess(process.cwd(),{},[process.execPath,'-e','setInterval(()=>{},1000)'],100,undefined,result=>{timedOut=result.timedOut})).toBe(false);expect(timedOut).toBe(true);
});

test('scheduled Git fetch uses the configured outbound proxy without inheriting unrelated process secrets', async () => {
 const { configureOutboundProxy } = await import('../packages/http/outbound-proxy.ts');
 configureOutboundProxy('http://127.0.0.1:17891');
 const before = { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' };
 try {
  let attempts = 0;
  expect(await runUpdateFetch('.', before, ['git', 'fetch'], undefined, {
   pause: async () => {},
   run: async (_directory, env, _command, _timeout, _signal, diagnostic) => {
    attempts++;
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:17891/');
    expect(env.http_proxy).toBe(env.HTTPS_PROXY);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(Object.keys(env).sort()).toEqual(['HTTPS_PROXY', 'HTTP_PROXY', 'PATH', 'GIT_TERMINAL_PROMPT', 'https_proxy', 'http_proxy'].sort());
    diagnostic?.({ code: attempts === 1 ? 128 : 0, timedOut: false, stderr: 'Connection reset by peer' });
    return attempts === 2;
   },
  })).toBe(true);
  expect(attempts).toBe(2);
  expect(before).not.toHaveProperty('HTTPS_PROXY');
 } finally { configureOutboundProxy(undefined); }
});

test('fetch failure diagnostics classify errors and never copy URLs or credential stderr', async()=>{
 const {updateFetchDiagnostic}=await import('../lib/update-fetch-retry.ts');
 const secret='https://private-user:private-token@example.invalid/repo';
 const row=updateFetchDiagnostic(`fatal: unable to access '${secret}': gnutls_handshake() failed`,2,128,false);
 expect(row).toMatchObject({stage:'fetch',attempt:2,exitCode:128,timedOut:false,retryable:true,failureKind:'tls'});
 expect(JSON.stringify(row)).not.toContain('private');expect(JSON.stringify(row)).not.toContain('example');
 expect(updateFetchDiagnostic('HTTP/2 429',1,22,false)).toMatchObject({failureKind:'http',httpStatus:429});
 expect(updateFetchDiagnostic('Authentication failed; TLS connection closed',1,128,false)).toMatchObject({failureKind:'auth',retryable:false});
 const seen:unknown[]=[];
 expect(await runUpdateFetch('/unused',{},['git'],undefined,{diagnostic:r=>{seen.push(r)},run:async()=>{throw Error(secret)}})).toBe(false);
 expect(seen).toEqual([{stage:'fetch',attempt:1,exitCode:null,timedOut:false,retryable:false,failureKind:'process'}]);
 expect(JSON.stringify(seen)).not.toContain('private-token');
});

test('TLS and HTTP/2 fetch failures retry over HTTP/1.1 without changing proxy or TLS verification', async () => {
 const { configureOutboundProxy } = await import('../packages/http/outbound-proxy.ts');
 for (const reason of ['gnutls_handshake() failed: TLS connection was non-properly terminated', 'error: RPC failed; curl 92 HTTP/2 stream was not closed cleanly', 'curl: (92) Error in the HTTP2 framing layer']) {
  configureOutboundProxy('http://127.0.0.1:18080');
  try {
   const original = ['git', '--no-pager', '-c', 'credential.helper=', 'fetch', '--atomic', '--', 'origin', 'main'];
   const commands: string[][] = [], environments: NodeJS.ProcessEnv[] = [];
   expect(await runUpdateFetch('.', { PATH: process.env.PATH }, original, undefined, {
    pause: async () => {},
    run: async (_directory, env, command, _timeout, _signal, diagnostic) => {
     commands.push([...command]); environments.push({...env});
     const compatible = command.includes('http.version=HTTP/1.1');
     diagnostic?.({code:compatible ? 0 : 128,timedOut:false,stderr:compatible ? '' : reason});
     return compatible;
    },
   })).toBe(true);
   expect(commands).toHaveLength(2);
   expect(commands[0]).toEqual(original);
   expect(commands[1]).toEqual(['git','-c','http.version=HTTP/1.1',...original.slice(1)]);
   expect(original).not.toContain('http.version=HTTP/1.1');
   expect(environments[1]).toEqual(environments[0]);
   expect(environments[1]?.HTTPS_PROXY).toBe('http://127.0.0.1:18080/');
   expect(commands.flat().join(' ')).not.toMatch(/sslVerify=false|--insecure/);
  } finally { configureOutboundProxy(undefined); }
 }
});

test('ordinary HTTP failures preserve protocol choice and permanent TLS errors do not retry', async () => {
 for (const reason of ['HTTP/2 503', 'SSL certificate problem: certificate has expired']) {
  const commands: string[][] = [];
  expect(await runUpdateFetch('.',{},['git','fetch'],undefined,{
   pause: async()=>{},
   run: async(_directory,_env,command,_timeout,_signal,diagnostic)=>{commands.push([...command]);diagnostic?.({code:128,timedOut:false,stderr:reason});return false},
  })).toBe(false);
  expect(commands).toHaveLength(reason.includes('503') ? 3 : 1);
  expect(commands.every(command=>!command.includes('http.version=HTTP/1.1'))).toBe(true);
 }
});

test('HTTP/1.1 compatibility remains bounded to the existing retry budget and is diagnosed', async () => {
 const commands: string[][] = [], diagnostics: unknown[] = [];
 expect(await runUpdateFetch('.',{},['git','fetch'],undefined,{
  pause:async()=>{},diagnostic:row=>{diagnostics.push(row)},
  run:async(_directory,_env,command,_timeout,_signal,diagnostic)=>{commands.push([...command]);diagnostic?.({code:128,timedOut:false,stderr:'gnutls_handshake() failed: TLS connection was non-properly terminated'});return false},
 })).toBe(false);
 expect(commands).toEqual([['git','fetch'],['git','-c','http.version=HTTP/1.1','fetch'],['git','-c','http.version=HTTP/1.1','fetch']]);
 expect(diagnostics).toHaveLength(3);
 expect(diagnostics[0]).not.toHaveProperty('httpVersion');
 expect(diagnostics[1]).toMatchObject({attempt:2,httpVersion:'HTTP/1.1'});
 expect(diagnostics[2]).toMatchObject({attempt:3,httpVersion:'HTTP/1.1'});
});
