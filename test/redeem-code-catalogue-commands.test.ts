import {expect,test} from 'bun:test';
import {CommandRegistry,sendCommandReply} from '../lib/commands.ts';
import {redeemCodeCommands} from '../lib/redeem-code-commands.ts';
import type {RedeemCodeService,RedeemPreviewResult} from '../packages/hoyo-client/redeem-preview/index.ts';
import type {Game} from '../packages/account/index.ts';
import type {MessageEvent,MessageReply} from '../lib/messages.ts';
import type {CnAvailableCodeResult} from '../packages/hoyo-client/cn-available-codes.ts';
function setup(preview:(g:string)=>Promise<RedeemPreviewResult>=async game=>({game:game as Game,gameName:game,checkedAt:1,status:'available',codes:[{code:'LIVE_CODE',reward:'reward'}]}),catalogue:(g:Game,s?:AbortSignal)=>Promise<CnAvailableCodeResult>=async game=>({game,status:'available',source:'https://fixture.invalid/',checkedAt:1,codes:['KNOWN_CODE','CHECK_CODE'],unverified:['CHECK_CODE']})){
 const queried:string[]=[],permanent:string[]=[];const registry=new CommandRegistry();
 registry.registerModule(redeemCodeCommands({}, {query:async(g:string)=>{queried.push(g);return preview(g)}} as RedeemCodeService,undefined,undefined,{query:async(g,s)=>{permanent.push(g);return catalogue(g,s)}}));
 async function run(msg:string,{signal,failForward=false,noForward=false,onForward}:{signal?:AbortSignal;failForward?:boolean;noForward?:boolean;onForward?:()=>void}={}){
  const sent:unknown[]=[],event:MessageEvent={msg,message:msg,raw_message:msg,post_type:'message',message_type:'group',isGroup:true,isPrivate:false,isMaster:false,self_id:99,user_id:42,group_id:77,privateCredentialSignal:signal,reply(reply){sent.push(reply);return true},...(noForward?{}:{async forward(nodes:readonly MessageReply[]){sent.push([...nodes]);onForward?.();if(failForward)throw Error('delivery');return true}})};
  const reply=await registry.dispatchFallback(event,()=>true,()=>false);if(reply!==undefined)await sendCommandReply(event,reply);return sent;
 }
 return{run,queried,permanent};
}
test("sends both livestream and CN permanent code messages for generic tri-game redeem command",async()=>{
 const f=setup();for(const [command,game]of [['#兑换码','gs'],['*兑换码','sr'],['%兑换码','zzz'],['％兑换码','zzz'],['#原神兑换码','gs'],['#星铁兑换码','sr'],['#绝区零兑换码','zzz'],['/兑换码','gs']]){
  const sent=await f.run(command!);expect(sent).toHaveLength(2);expect(sent[0]).toContain('LIVE_CODE');expect(sent[1]).toContain('KNOWN_CODE');expect(sent[1]).toContain('CHECK_CODE');expect(String(sent[1]).match(/CHECK_CODE/gu)).toHaveLength(1);expect(f.queried.at(-1)).toBe(game);expect(f.permanent.at(-1)).toBe(game);
 }
 const plain=await f.run('#兑换码',{noForward:true});expect(plain).toHaveLength(2);expect(plain[0]).toContain('LIVE_CODE');
});
test("queries only CN permanent codes for standalone command and only livestream codes for explicit livestream command",async()=>{
 const f=setup();for(const command of ['#国服可用兑换码','*国服可用兑换码','%国服可用兑换码','％国服可用兑换码','#原神国服可用兑换码','#崩铁国服可用兑换码','#绝区零国服可用兑换码']){const sent=await f.run(command);expect(sent).toHaveLength(1);expect(sent[0]).toContain('KNOWN_CODE');}expect(f.queried).toHaveLength(0);
 const before=f.permanent.length;for(const command of ['#前瞻兑换码','*直播兑换码','%前瞻兑换码','#zzzcode']){const sent=await f.run(command);expect(sent).toHaveLength(1);}expect(f.permanent).toHaveLength(before);
 for(const command of ['#兑换码使用 A','#注册自动兑换前瞻兑换码','#未知国服可用兑换码','#星布谷地公测兑换码'])expect(await f.run(command)).toHaveLength(0);
});
test("does not suppress the available result when either livestream or CN permanent source fails",async()=>{
 const unavailable=setup(async game=>({game:game as Game,gameName:game,checkedAt:1,codes:[],status:'unavailable'}));const sent=await unavailable.run('#兑换码');expect(sent).toHaveLength(2);expect(sent[1]).toContain('KNOWN_CODE');
 const failing=setup(undefined,async()=>{throw Error('secret URL payload')});const failed=await failing.run('*兑换码');expect(failed).toHaveLength(2);expect(failed[0]).toContain('LIVE_CODE');expect(failed[1]).not.toContain('secret');expect(failed[1]).not.toContain('KNOWN_CODE');
 const delivery=setup();expect(await delivery.run('%兑换码',{failForward:true})).toHaveLength(2);
 const empty=setup(undefined,async game=>({game,status:'empty',source:'https://fixture.invalid/',checkedAt:1,codes:[],unverified:[]}));expect(await empty.run('#兑换码')).toHaveLength(2);
});
test("stops sending subsequent messages when the session is cancelled",async()=>{
 const pre=new AbortController();pre.abort();const f=setup();expect(await f.run('#兑换码',{signal:pre.signal})).toHaveLength(0);expect(f.queried).toHaveLength(0);expect(f.permanent).toHaveLength(0);
 const midway=new AbortController();const active=setup();expect(await active.run('#兑换码',{signal:midway.signal,onForward:()=>midway.abort()})).toHaveLength(1);
 const stop=new AbortController();const after=setup(async game=>{stop.abort();return{game:game as Game,gameName:game,checkedAt:1,codes:[],status:'unavailable'}});expect(await after.run('#兑换码',{signal:stop.signal})).toHaveLength(0);
});
