import {expect,test} from 'bun:test';
import {parseCnAvailableCodes,createCnAvailableCodeService} from '../packages/hoyo-client/cn-available-codes.ts';
const html=(rows:string)=>`<section data-panel="国际服"><div data-code-row="OS_ONLY"></div></section><section data-panel="国服">${rows}</section>`;
const row=(code:string,attrs='',body='')=>`<div data-code-row="${code}" ${attrs}>${body}</div>`;
test('domestic panel only, case-folded deduplication, expiry, and conservative unverified marking',()=>{
 const result=parseCnAvailableCodes(html(row('CN_CODE','data-expires="2027-01-01T00:00:00Z"')+row('cn_code')+row('OLD','data-expires="2025-01-01T00:00:00Z"')+row('REMOVED','class="is-expired"')+row('PERMANENT')+row('FLAGGED','data-expires="2027-01-01T00:00:00Z"','<span class="badge unverified">x</span>')),Date.parse('2026-12-05T00:00:00Z'));
 expect(parseCnAvailableCodes(html('暂无可用兑换码'),0)).toEqual({codes:[],unverified:[]});expect(()=>parseCnAvailableCodes(html('<article data-code-row="CHANGED">x</article>'),0)).toThrow('format');
 expect(()=>parseCnAvailableCodes(html(row('INVALID_DATE','data-expires="bad"')),0)).toThrow('expiry-format');
 expect(result).toEqual({codes:['CN_CODE','PERMANENT','FLAGGED'],unverified:['FLAGGED']});
 expect(()=>parseCnAvailableCodes('<section data-panel="国际服"></section>',0)).toThrow('panel');expect(()=>parseCnAvailableCodes(html(row('BAD CODE')),0)).toThrow('invalid');expect(()=>parseCnAvailableCodes(html(Array.from({length:257},(_,i)=>row('CODE_'+i)).join('')),0)).toThrow('limit');
});
test('single flight, five-minute cache, and rechecking expiry inside a cached page',async()=>{
 let clock=0,calls=0;const service=createCnAvailableCodeService({now:()=>clock,transport:async(url,init)=>{calls++;expect(url.hostname).toBe('gachage.win');expect(init.method).toBe('GET');expect(init.credentials).toBe('omit');expect(new Headers(init.headers).has('Cookie')).toBe(false);await Bun.sleep(5);return new Response(html(row('ENDING','data-expires="1970-01-01T00:00:01Z"')));}});
 const [a,b]=await Promise.all([service.query('gs'),service.query('gs')]);expect(a.codes).toEqual(['ENDING']);expect(b.codes).toEqual(a.codes);expect(calls).toBe(1);clock=1001;expect((await service.query('gs')).status).toBe('empty');expect(calls).toBe(1);clock=300000;await service.query('gs');expect(calls).toBe(2);
});
test('bounded transport/status retries, unavailable data never cached as an empty success',async()=>{
 let calls=0;const service=createCnAvailableCodeService({wait:async()=>{},transport:async()=>{calls++;if(calls<3)return new Response('',{status:403});return new Response(html(row('FINAL')));}});expect((await service.query('sr')).codes).toEqual(['FINAL']);expect(calls).toBe(3);
 let failures=0;const broken=createCnAvailableCodeService({wait:async()=>{},transport:async()=>{failures++;return new Response('',{status:503});}});await expect(broken.query('sr')).rejects.toThrow();expect(failures).toBe(3);await expect(broken.query('sr')).rejects.toThrow();expect(failures).toBe(6);
 let permanent=0;const missing=createCnAvailableCodeService({transport:async()=>{permanent++;return new Response('',{status:404});}});await expect(missing.query('sr')).rejects.toThrow();expect(permanent).toBe(1);
});
test('rejects redirects, oversize bodies and unsupported games',async()=>{
 const redirected=createCnAvailableCodeService({transport:async()=>{const r=Response.json({});Object.defineProperty(r,'redirected',{value:true});return r;}});await expect(redirected.query('zzz')).rejects.toThrow('redirect');
 const large=createCnAvailableCodeService({transport:async()=>new Response('x'.repeat(3*1024*1024+1))});await expect(large.query('gs')).rejects.toThrow('size');await expect(large.query('planet' as 'gs')).rejects.toThrow('unsupported');
});
test('one caller cancellation does not poison another reader of the shared public request',async()=>{
 const c=new AbortController();let done:((r:Response)=>void)|undefined,calls=0;const service=createCnAvailableCodeService({transport:async()=>{calls++;return new Promise<Response>(r=>{done=r;});}});const first=service.query('gs',c.signal),second=service.query('gs');c.abort();done!(new Response(html(row('SHARED'))));await expect(first).rejects.toThrow();expect((await second).codes).toEqual(['SHARED']);expect(calls).toBe(1);
});

test('domestic expiry rejects calendar rollover and 24-hour normalization',()=>{
 for(const expiry of ['2027-02-30T10:00:00Z','2027-01-03T24:00:00+08:00','2027-01-03T10:00:00+25:00'])
  expect(()=>parseCnAvailableCodes(html(row('INVALID_DATE',`data-expires="${expiry}"`)),0)).toThrow('expiry-format');
 expect(parseCnAvailableCodes(html(row('LEAP', 'data-expires="2028-02-29T10:00:00+08:00"')),0).codes).toEqual(['LEAP']);
});
