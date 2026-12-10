import {expect,test} from 'bun:test';
import {createQqBotGuildNotify} from '../lib/adapters/qqbot-guild-notify.ts';
import {issueScopedBusinessIdentity} from '../lib/scoped-business-identity.ts';
import {protocolConversationKey,type ProtocolIncomingMessage,type ProtocolReplyPart,type ProtocolReceipt} from '../lib/adapters/optional-protocol.ts';
import {qqBotProfilePrincipal} from '../lib/adapters/qqbot-profiles.ts';
function fixture(){
 const life=new AbortController();let valid=true,role=true,botRole=true,count=0,clock=1000;let outcome:ProtocolReceipt={status:'accepted',messageId:'genuine'};
 const source:ProtocolIncomingMessage={scope:{adapter:'qqbot',instance:'test',account:'app',platform:'qq'},conversation:{kind:'channel',transportKind:'guild',id:'123',parentId:'456'},actor:'789',messageId:'original',parts:[{type:'text',text:'#发通知 hello'}]};
 const owner=issueScopedBusinessIdentity({realmKey:'a'.repeat(64),principal:qqBotProfilePrincipal(source),conversationKey:protocolConversationKey(source),protocolActor:source.actor,authRevision:'test',storageOwnerKey:'qqbot_'+qqBotProfilePrincipal(source),dataRoot:'/var/tmp/qqbot-guild-notify-test',store:{} as never,current:()=>valid,signal:life.signal,permissions:['host-maintenance']});
 const sends:{source:ProtocolIncomingMessage;parts:readonly ProtocolReplyPart[]}[]=[];
 const bridge=createQqBotGuildNotify({signal:life.signal,clock:()=>clock,operation:async(_source,op)=>op.type==='guild.self'?{status:'ok',data:{id:'bot'}}:{status:'ok',data:{roles:(op.type==='guild.member'&&op.memberId==='bot'?botRole:role)?['2']:['1']}},send:async(source,parts)=>{sends.push({source,parts});return outcome;}});
 const dispatch=(input:string,patch:Partial<ProtocolIncomingMessage>={})=>bridge.dispatch(input,{protocolMessage:{...source,messageId:String(++count),...patch},profileOwner:owner});
 const token=(s:string|undefined)=>/#确认频道通知 ([a-f0-9]{12})/u.exec(s??'')![1]!;
 return {bridge,source,owner,sends,dispatch,token,role:(v:boolean)=>{role=v;},bot:(v:boolean)=>{botRole=v;},revoke:()=>{valid=false;},advance:()=>{clock+=120001;},outcome:(v:ProtocolReceipt)=>{outcome=v;},close:()=>{bridge.close();life.abort();}};
}
test('guild notification confirms in same channel and sends actual @everyone through current confirmation origin once',async()=>{
 const f=fixture();try{const token=f.token(await f.dispatch('#发通知 hello'));expect(f.sends).toHaveLength(0);
 const replies=await Promise.all([f.dispatch('#确认频道通知 '+token),f.dispatch('#确认频道通知 '+token)]);expect(replies.some(s=>s?.includes('平台已确认'))).toBe(true);expect(f.sends).toHaveLength(1);
 expect(f.sends[0]!.parts).toEqual([{type:'mention',id:'all'},{type:'text',text:'hello'}]);expect(f.sends[0]!.source.messageId).not.toBe('original');expect(f.sends[0]!.source.scope).toEqual(f.source.scope);
 }finally{f.close();}});
test('guild notification rechecks actor and Bot roles and consumes unknown writes without replay',async()=>{
 const f=fixture();try{let token=f.token(await f.dispatch('#发通知 hello'));f.bot(false);expect(await f.dispatch('#确认频道通知 '+token)).toContain('未发送');expect(f.sends).toHaveLength(0);f.bot(true);
 token=f.token(await f.dispatch('#发通知 hello'));f.outcome({status:'unknown'});expect(await f.dispatch('#确认频道通知 '+token)).toContain('不会自动重发');expect(await f.dispatch('#确认频道通知 '+token)).toContain('失效');expect(f.sends).toHaveLength(1);
 f.role(false);expect(await f.dispatch('#发通知 hello')).toContain('未发送');
 }finally{f.close();}});
test('expired, cross-conversation, revoked and native QQ group cannot reuse notification confirmation',async()=>{
 const f=fixture();try{let token=f.token(await f.dispatch('#发通知 hello'));expect(await f.dispatch('#确认频道通知 '+token,{conversation:{kind:'channel',transportKind:'guild',id:'other',parentId:'456'}})).toBeUndefined();f.advance();expect(await f.dispatch('#确认频道通知 '+token)).toContain('失效');
 expect(await f.dispatch('#发通知 hello',{conversation:{kind:'group',transportKind:'group',id:'group'}})).toBeUndefined();token=f.token(await f.dispatch('#发通知 hello'));f.revoke();expect(await f.dispatch('#确认频道通知 '+token)).toBeUndefined();expect(f.sends).toHaveLength(0);
 }finally{f.close();}});
test('existing official encoder emits guild @everyone and rejects native QQ group all-mention',async()=>{
 const {makeReply}=await import('../adapters/qqbot/api.ts');
 expect(makeReply({kind:'channel',transportKind:'guild',id:'123',parentId:'456'},[{type:'mention',id:'all'},{type:'text',text:' notice'}])?.text).toBe('@everyone notice');
 expect(makeReply({kind:'group',transportKind:'group',id:'group'},[{type:'mention',id:'all'}])).toBeUndefined();
});

test('a replacement capability cannot confirm the previous identity notification',async()=>{
 const f=fixture(),life=new AbortController();try{const token=f.token(await f.dispatch('#发通知 hello'));f.owner.abort();
 const replacement=issueScopedBusinessIdentity({...f.owner,signal:life.signal,current:()=>true,permissions:['host-maintenance']});
 expect(await f.bridge.dispatch('#确认频道通知 '+token,{profileOwner:replacement,protocolMessage:{...f.source,messageId:'after-revocation'}})).toContain('失效');expect(f.sends).toHaveLength(0);
 }finally{life.abort();f.close();}
});
