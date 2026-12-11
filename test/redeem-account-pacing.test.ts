import {test,expect} from 'bun:test';
import {createRedeemAccountPacing,createRedeemServiceCooldown} from '../lib/redeem-account-pacing.ts';
test('automatic sources share a per-game HTTP 429 cooldown without delaying other games',()=>{
 let now=100;const shared=createRedeemServiceCooldown(()=>now);
 expect(shared.isCooling('sr')).toBe(false);
 shared.observe('sr',{serviceRateLimited:true});expect(shared.isCooling('sr')).toBe(true);expect(shared.isCooling('gs')).toBe(false);
 now+=30*60_000;expect(shared.isCooling('sr')).toBe(false);
 shared.observe('sr',{});expect(shared.isCooling('sr')).toBe(false);
});
test('overlapping runners for the same account and post-renewal retry share actual submission intervals',async()=>{
 let clock=0;const writes:number[]=[];const p=createRedeemAccountPacing({now:()=>clock,wait:async ms=>{clock+=ms;}});
 const submit=async()=>{writes.push(clock);return clock;};await Promise.all([p.run('a',undefined,submit),p.run('a',undefined,submit),p.run('a',undefined,submit)]);expect(writes).toEqual([0,6000,12000]);
});
test('aborted queued or delayed requests do not submit or block later sessions',async()=>{
 let clock=0,calls=0;const c=new AbortController();const p=createRedeemAccountPacing({now:()=>clock,wait:async(ms,signal)=>{clock+=ms;signal?.throwIfAborted();}});
 const first=p.run('a',undefined,async()=>{calls++;c.abort();});const second=p.run('a',c.signal,async()=>{calls++;});await first;await expect(second).rejects.toThrow();await p.run('a',undefined,async()=>{calls++;});expect(calls).toBe(2);expect(clock).toBe(6000);
});
test('independent accounts are not serialized behind a pending account write',async()=>{
 const hold=Promise.withResolvers<void>(),p=createRedeemAccountPacing();const first=p.run('a',undefined,()=>hold.promise);expect(await p.run('b',undefined,async()=>42)).toBe(42);hold.resolve();await first;
});
test('queued transport revalidates a binding revoked during the pacing wait before the actual write',async()=>{
 let clock=0,allowed=true,sent=0;
 const p=createRedeemAccountPacing({now:()=>clock,wait:async ms=>{clock+=ms;allowed=false;}});
 const verify=async()=>{if(!allowed)throw Error('binding-revoked');};
 const submit=async()=>{await verify();sent++;};
 // The command/session check has already passed before entering the account queue.
 await verify();await p.run('a',undefined,submit);
 await verify();await expect(p.run('a',undefined,submit)).rejects.toThrow('binding-revoked');
 expect(sent).toBe(1);expect(clock).toBe(6000);
});
