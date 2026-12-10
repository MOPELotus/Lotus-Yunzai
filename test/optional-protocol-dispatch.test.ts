import {expect,test} from "bun:test";
import {CommandRegistry} from "../lib/commands.ts";
import {createOptionalProtocolDispatcher} from "../lib/adapters/optional-protocol-dispatch.ts";
import {protocolConversationKey,type ProtocolIncomingMessage,type ProtocolSend,type ProtocolReplyPart,type ProtocolReceipt} from "../lib/adapters/optional-protocol.ts";
import type {MessageEvent,ProtocolDeliveredReceipt} from "../lib/messages.ts";
import {maxChatFileBytes} from "../lib/chat-files.ts";
const incoming=(input="#fixture",id="in:one"):ProtocolIncomingMessage=>({scope:{adapter:"qqbot",instance:"test",account:"opaque-app"},conversation:{kind:"private",transportKind:"c2c",id:"opaque-conversation"},actor:"opaque-actor",messageId:id,replyTo:"opaque-original",parts:[{type:"text",text:input}]});
const image=(id:number)=>({type:"image" as const,file:Uint8Array.of(id)});
test("business sees actual provider IDs and accepted string receipts, never manufactured numeric identities",async()=>{
 const receipts:ProtocolDeliveredReceipt[]=[];const c=new AbortController();let event!:MessageEvent;
 const message=incoming();const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{business:async(_message,e)=>{
  event=e;await e.reply(image(1),false,{onProtocolDelivered:receipt=>{receipts.push(receipt);}});return true;
 }});
 const send:ProtocolSend=async()=>({status:"accepted",messageId:"provider:non-numeric:receipt"});
 await dispatch(message,c.signal,send);
 expect(event.protocolMessage).toBe(message);expect(event.reply_id).toBe("opaque-original");
 expect(event.self_id).toBeUndefined();expect(event.user_id).toBeUndefined();expect(event.group_id).toBeUndefined();expect(event.message_id).toBeUndefined();expect(event.isMaster).toBe(false);
 expect(receipts).toEqual([{id:"provider:non-numeric:receipt",conversationKey:protocolConversationKey(message),scope:message.scope,conversation:message.conversation,actor:message.actor}]);
 for(const result of [{status:"accepted"},{status:"unknown"},{status:"rejected"}] as const)await dispatch(message,c.signal,async()=>result);
 expect(receipts).toHaveLength(1);c.abort();
});
test("partial forward keeps exact unsent suffix and resumes only for a fresh trigger by the same actor and conversation",async()=>{
 const batches:readonly ProtocolReplyPart[][][]=[] as unknown as ProtocolReplyPart[][][];let index=0;
 const c=new AbortController();const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{business:async(_message,event)=>{
  if(event.msg!=="#fixture")return false;await event.forward!([image(1),image(2),image(3),image(4),image(5)]);return true;
 }});
 const send:ProtocolSend=async()=>({status:"accepted",messageId:"notice"});
 send.many=async(messages)=>{
  (batches as ProtocolReplyPart[][][]).push(messages.map(parts=>[...parts]));index++;
  return index===1?{status:"partial",completed:2,remaining:3,receipts:[{status:"accepted",messageId:"1"},{status:"accepted",messageId:"2"}]}:
   {status:"complete",completed:messages.length,remaining:0,receipts:messages.map((_,i)=>({status:"accepted",messageId:`new:${i}`}))};
 };
 await dispatch(incoming(),c.signal,send);expect(batches).toHaveLength(1);
 await dispatch({...incoming("#继续","next-other"),actor:"different"},c.signal,send);
 await dispatch({...incoming("#继续","next-group"),conversation:{kind:"private",id:"different-conversation"}},c.signal,send);
 await dispatch(incoming("#继续","in:one"),c.signal,send);expect(batches).toHaveLength(1);
 await dispatch(incoming("#继续","in:two"),c.signal,send);expect(batches).toHaveLength(2);
 expect(batches[1]!.map(parts=>(parts[0] as {bytes:Uint8Array}).bytes[0])).toEqual([3,4,5]);
 await dispatch(incoming("#继续","in:three"),c.signal,send);expect(batches).toHaveLength(2);c.abort();
});
test("unknown batch has no retries, individual fallback or resumable ambiguous messages",async()=>{
 const commands=new CommandRegistry();commands.registerModule({name:"@lotus-yunzai/guides",commands:{"#fixture":()=>({type:"forward",nodes:[image(1),image(2),image(3)]})}});
 const c=new AbortController();let single=0,many=0;const send:ProtocolSend=async()=>{single++;return{status:"accepted",messageId:"unexpected"};};
 send.many=async()=>{many++;return{status:"unknown",completed:1,remaining:2,receipts:[{status:"accepted",messageId:"first"}]};};
 const dispatch=createOptionalProtocolDispatcher(commands,()=>true);
 await dispatch(incoming(),c.signal,send);expect(many).toBe(1);expect(single).toBe(0);
 await dispatch(incoming("#继续","in:two"),c.signal,send);expect(many).toBe(1);c.abort();
});
test("multi-image reply uses ordered batches and numeric callback is never fabricated",async()=>{
 const c=new AbortController();const calls:string[]=[];let numeric=0;
 const send:ProtocolSend=async()=>{calls.push("single");return{status:"accepted",messageId:"opaque"};};
 send.many=async(messages)=>{calls.push(messages.map(parts=>parts.map(part=>"bytes" in part?part.bytes[0]:part.type).join(",")).join("|"));return{status:"complete",completed:messages.length,remaining:0,receipts:messages.map(()=>({status:"accepted",messageId:"opaque"}))};};
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{business:async(_message,event)=>{
  expect(await event.reply(["caption",image(1),image(2)])).toBe(true);
  expect(await event.reply("numeric",false,{onDelivered:()=>{numeric++;}})).toBe(false);return true;
 }});
 await dispatch(incoming(),c.signal,send);expect(calls).toEqual(["text,1|2"]);expect(numeric).toBe(0);c.abort();
});
test("typed attachment reads only via trusted injected reader with size and lifecycle bounds; files upload as bytes",async()=>{
 const c=new AbortController();let reads=0;let e!:MessageEvent;let oversize=false;const uploads:unknown[]=[];
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{
  readAttachment:async(message,part,signal)=>{reads++;expect(message).toBe(input);expect(part.id).toBe("opaque-file-ref");expect(signal.aborted).toBe(false);return oversize?new Uint8Array(maxChatFileBytes+1):Uint8Array.of(7,8);},
  business:async(_message,event)=>{e=event;return true;},
 });
 const input={...incoming(""),parts:[{type:"file" as const,id:"opaque-file-ref",name:"snapshot.json"},{type:"image" as const,id:"file:///etc/passwd"}]};
 const send:ProtocolSend=async(parts)=>{uploads.push(parts);return{status:"accepted",messageId:"file-delivery"};};
 await dispatch(input,c.signal,send);expect(e.attachment?.name).toBe("snapshot.json");expect(reads).toBe(0);
 expect([...(await e.attachment!.read())!]).toEqual([7,8]);expect([...(await e.attachment!.read())!]).toEqual([7,8]);expect(reads).toBe(1);oversize=true;await dispatch(input,c.signal,send);expect(await e.attachment!.read()).toBeUndefined();
 expect(await e.uploadFile!({name:"export.json",bytes:Uint8Array.of(1)})).toBe("confirmed");
 expect(uploads).toEqual([[{type:"file",name:"export.json",bytes:Uint8Array.of(1)}]]);
 expect(await e.uploadFile!({name:"../secret",bytes:Uint8Array.of(1)})).toBe("rejected");c.abort();
 expect(await e.attachment!.read()).toBeUndefined();expect(reads).toBe(2);
});

test("continuation cannot outlive the authenticated authority that generated its images",async()=>{
 const {issueScopedBusinessIdentity}=await import("../lib/scoped-business-identity.ts");
 const {createProfileStore}=await import("../packages/account/index.ts");
 const c=new AbortController();let valid=true,many=0;
 const principal="e".repeat(64),owner=`qqbot_${principal}`,message=incoming();
 const cap=issueScopedBusinessIdentity({principal,protocolActor:message.actor,storageOwnerKey:owner,realmKey:"f".repeat(64),authRevision:"revision-one",conversationKey:protocolConversationKey(message),dataRoot:"/var/tmp/lotus-dispatch-fixture",store:createProfileStore("/var/tmp/lotus-dispatch-fixture",{scopedOwner:owner}),current:()=>valid,signal:c.signal});
 const send:ProtocolSend=async()=>({status:"accepted",messageId:"notice"});
 send.many=async()=>{many++;return{status:"partial",completed:1,remaining:1,receipts:[{status:"accepted",messageId:"first"}]};};
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{business:async(_message,event,_signal,_send,bind)=>{
  if(event.msg!=="#fixture")return false;bind(cap);await event.forward!([image(1),image(2)]);return true;
 }});
 await dispatch(message,c.signal,send);expect(many).toBe(1);valid=false;
 await dispatch(incoming("#继续","after-rebind"),c.signal,send);expect(many).toBe(1);expect(cap.signal.aborted).toBe(true);c.abort();
});

test("trusted rich link cards are preserved as provider link cards rather than simulated music",async()=>{
 const {optionalProtocolReplyParts}=await import("../lib/adapters/optional-protocol-dispatch.ts");
 const card={type:"link-card" as const,title:"Fixture",description:"Read-only link",url:"https://example.invalid/fixture",imageUrl:"https://example.invalid/cover.png"};
 expect(optionalProtocolReplyParts([card])).toEqual([card]);
});

test("image attachment and gallery share a lazy per-message download budget and five-image bound",async()=>{
 const c=new AbortController();let event!:import("../lib/adapters/optional-protocol-dispatch.ts").OptionalProtocolBusinessEvent,reads=0;
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{readAttachment:async()=>{reads++;return new Uint8Array(9*1024*1024);},business:async(_message,e)=>{event=e;return true;}});
 const input={...incoming(""),parts:[{type:"image" as const,id:"provider-image-a"},{type:"image" as const,id:"provider-image-b"}]};
 await dispatch(input,c.signal,async()=>({status:"accepted"}));expect(reads).toBe(0);expect(event.attachment?.name).toBe("image.png");
 expect((await event.attachment!.read())?.byteLength).toBe(9*1024*1024);expect(reads).toBe(1);
 const images=await event.readCharacterGalleryImages!();if(images==="too-many")throw Error("unexpected image limit");
 expect(images[0]?.byteLength).toBe(9*1024*1024);expect(images[1]).toBeUndefined();expect(reads).toBe(2);
 await dispatch({...incoming(""),parts:Array.from({length:6},(_,i)=>({type:"image" as const,id:`image-${i}`}))},c.signal,async()=>({status:"accepted"}));
 expect(await event.readCharacterGalleryImages!()).toBe("too-many");expect(reads).toBe(2);c.abort();
});

test("trusted context reaches public command registry and forged authority fails before policy can allow it",async()=>{
 const {issueScopedBusinessIdentity}=await import("../lib/scoped-business-identity.ts"),{createProfileStore}=await import("../packages/account/index.ts");
 const c=new AbortController(),message=incoming();const principal="e".repeat(64),owner=`qqbot_${principal}`;
 const cap=issueScopedBusinessIdentity({principal,protocolActor:message.actor,storageOwnerKey:owner,realmKey:"f".repeat(64),authRevision:"context-revision",conversationKey:protocolConversationKey(message),dataRoot:"/var/tmp/lotus-dispatch-context",store:createProfileStore("/var/tmp/lotus-dispatch-context",{scopedOwner:owner}),current:()=>true,signal:c.signal});
 let calls=0;const registry=new CommandRegistry();registry.registerModule({name:"@lotus-yunzai/fixture",commands:{"#fixture":(_argument,context)=>{expect(context.profileOwner).toBe(cap);expect(context.user_id).toBeUndefined();calls++;return "fixture result";}}});
 const options={context:async()=>({profileOwner:cap}),allowed:()=>true};
 await createOptionalProtocolDispatcher(registry,()=>true,options)(message,c.signal,async()=>({status:"accepted"}));expect(calls).toBe(1);
 await createOptionalProtocolDispatcher(registry,()=>true,{...options,context:async()=>({profileOwner:{...cap}})})(message,c.signal,async()=>({status:"accepted"}));expect(calls).toBe(1);
 await createOptionalProtocolDispatcher(registry,()=>true,options)({...message,actor:"another-actor"},c.signal,async()=>({status:"accepted"}));expect(calls).toBe(1);c.abort();
});

test("statistics count inbound first, only actual accepted batch prefixes and files, with hook failures isolated",async()=>{
 const c=new AbortController();const order:string[]=[];let phase=0;
 const send:ProtocolSend=async(parts)=>{order.push("transport:single");return phase===2?{status:"unknown"}:{status:"accepted",messageId:"accepted-single"};};
 send.many=async(messages)=>{order.push("transport:batch");return phase===0?
  {status:"partial",completed:1,remaining:messages.length-1,receipts:[{status:"accepted",messageId:"first"}]}:
  {status:"unknown",completed:1,remaining:messages.length-1,receipts:[{status:"accepted",messageId:"known-prefix"}]};};
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{count:async(direction,_message,parts)=>{
  order.push(`${direction}:${parts.map(part=>part.type).join(",")}`);if(direction==="send")throw Error("counter is unavailable");
 },business:async(_message,event)=>{expect(event.calculationSignal).toBe(c.signal);
  if(phase<2)await event.forward!([image(1),image(2),image(3)]);else await event.reply("unknown");return true;
 }});
 await dispatch(incoming(),c.signal,send);
 expect(order).toEqual(["receive:text","transport:batch","send:image"]);
 order.length=0;phase=1;await dispatch(incoming("#fixture","second"),c.signal,send);
 expect(order).toEqual(["receive:text","transport:batch","send:image"]);
 order.length=0;phase=2;await dispatch(incoming("#fixture","third"),c.signal,send);
 expect(order).toEqual(["receive:text","transport:single"]);
 order.length=0;phase=3;
 const direct=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{count:async(direction)=>{order.push(direction);throw Error("counter down");},business:async(_message,event)=>{expect(await event.uploadFile!({name:"fixture.json",bytes:Uint8Array.of(1)})).toBe("confirmed");return true;}});
 await direct(incoming(),c.signal,send);expect(order).toEqual(["receive","transport:single","send"]);c.abort();
});

test("avatar and quote hooks use provider-bound metadata and trusted byte readers, preserving full conversation and origin reference",async()=>{
 const {createQqBotAvatarReader}=await import("../lib/adapters/qqbot-avatar-reader.ts");
 const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=","base64");
 const c=new AbortController(),origin=incoming();let event!:MessageEvent,avatarReads=0,attachmentReads=0,wrongScope=false;
 const quoted:ProtocolIncomingMessage={...origin,messageId:origin.replyTo!,actor:"actual-quoted-actor",actorProfile:{username:"Quoted",avatar:"https://thirdqq.qlogo.cn/quoted.png"},replyTo:undefined,parts:[{type:"text",text:"original body"},{type:"image",id:"actual-provider-image-ref"}]};
 const send:ProtocolSend=async()=>({status:"accepted"});
 send.readActorProfile=async(actor,signal)=>{expect(signal?.aborted).toBe(false);expect(actor).toBeUndefined();return{avatar:"https://thirdqq.qlogo.cn/self.png",username:"Self"};};
 send.readMessage=async()=>({status:"ok",message:wrongScope?{...quoted,conversation:{...quoted.conversation,id:"another-conversation"}}:quoted});
 const readAvatar=createQqBotAvatarReader({resolve:async()=>[{address:"1.1.1.1",family:4}],request:async(target)=>{expect(target.pathname).toBe("/self.png");avatarReads++;return new Response(png,{headers:{"content-type":"image/png"}});}});
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{readAvatar,readAttachment:async(message,part)=>{expect(message).toBe(quoted);expect(message.parts.includes(part)).toBe(true);attachmentReads++;return png;},business:async(_message,e)=>{event=e;return true;}});
 await dispatch(origin,c.signal,send);
 expect(await event.protocolAvatar!()).toEqual(new Uint8Array(png));expect(avatarReads).toBe(1);
 const result=await event.protocolQuote!(c.signal);expect(result).toMatchObject({actor:"actual-quoted-actor",messageId:origin.replyTo,conversationKey:protocolConversationKey(origin)});
 expect(result?.message).toEqual([{type:"text",text:"original body"},{type:"image",file:png}]);expect(attachmentReads).toBe(1);
 wrongScope=true;expect(await event.protocolQuote!(c.signal)).toBeUndefined();expect(attachmentReads).toBe(1);
 c.abort();expect(await event.protocolAvatar!()).toBeUndefined();expect(await event.protocolQuote!(c.signal)).toBeUndefined();expect(avatarReads).toBe(1);
});

test("output media filenames match actual codecs and the child derives the matching MIME without conversion",async()=>{
 const {optionalProtocolReplyParts}=await import("../lib/adapters/optional-protocol-dispatch.ts");
 const {makeReply}=await import("../adapters/qqbot/api.ts");
 const fixtures=[
  ["record",Buffer.from("#!SILK_V3fixture"),"audio.silk","audio/silk"],
  ["record",Buffer.from("RIFF0000WAVEfixture"),"audio.wav","audio/wav"],
  ["record",Buffer.from("ID3fixture"),"audio.mp3","audio/mpeg"],
  ["record",Uint8Array.of(255,251,144,0),"audio.mp3","audio/mpeg"],
  ["record",Buffer.from("fLaCfixture"),"audio.flac","audio/flac"],
  ["record",Buffer.from("OggSfixture"),"audio.ogg","audio/ogg"],
  ["image",Buffer.from("89504e470d0a1a0a0000000000","hex"),"image.png","image/png"],
  ["image",Uint8Array.of(255,216,255,0),"image.jpg","image/jpeg"],
  ["image",Buffer.from("GIF89a0000000"),"image.gif","image/gif"],
  ["image",Buffer.from("RIFF0000WEBPVP8 "),"image.webp","image/webp"],
  ["image",Buffer.from("BM000000000000"),"image.bmp","image/bmp"],
 ] as const;
 for(const[type,file,name,mime]of fixtures){
  const parts=optionalProtocolReplyParts(type==="image"?{type:"image",file}:{type:"record",file})!;expect(parts[0]).toMatchObject({bytes:file,name});
  const reply=makeReply({kind:"private",transportKind:"c2c",id:"opaque"},parts);if(type==="image")expect(reply?.image).toMatchObject({mime,bytes:file});else expect(reply?.media).toMatchObject({name,mime,bytes:file});
 }
 for(const file of [Uint8Array.of(255,241,0,0),Uint8Array.of(255,249,0,0),Uint8Array.of(255,253,0,0),Uint8Array.of(255,235,0,0)]){
  const parts=optionalProtocolReplyParts({type:"record",file})!;
  expect(parts[0]).toMatchObject({name:"audio.bin"});expect(makeReply({kind:"private",transportKind:"c2c",id:"opaque"},parts)).toBeUndefined();
 }
 for(const type of["record","image"] as const){
  const parts=optionalProtocolReplyParts(type==="image"?{type:"image",file:Uint8Array.of(1,2,3)}:{type:"record",file:Uint8Array.of(1,2,3)})!;
  expect(parts[0]).toMatchObject({name:type==="record"?"audio.bin":"image.bin"});
  expect(makeReply({kind:"private",transportKind:"c2c",id:"opaque"},parts)).toBeUndefined();
 }
});

test("statistics wrapper preserves future host-owned sender capabilities without exposing the SDK on message events",async()=>{
 let calls=0;const capability=async()=>{calls++;return "future-guild-grant";};
 const transport=Object.assign(async()=>({status:"accepted" as const,messageId:"receipt"}),{futureGuildGrant:capability});
 const c=new AbortController();let contextSaw=false,businessSaw=false;
 const dispatcher=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{
  context:async(_message,_signal,sender)=>{expect(Reflect.get(sender,"futureGuildGrant")).toBe(capability);contextSaw=true;return undefined;},
  business:async(_message,event,_signal,sender)=>{expect(Reflect.get(sender,"futureGuildGrant")).toBe(capability);expect(await Reflect.get(sender,"futureGuildGrant")()).toBe("future-guild-grant");expect("futureGuildGrant" in event).toBe(false);expect("sender" in event).toBe(false);businessSaw=true;return true;},
 });
 await dispatcher(incoming(),c.signal,transport);expect(contextSaw).toBe(true);expect(businessSaw).toBe(true);expect(calls).toBe(1);c.abort();
});

test("quoted provider files expose a lazy trusted attachment bound to the actual reference and current lifecycle",async()=>{
 const c=new AbortController(),origin=incoming();let event!:MessageEvent,reads=0;
 const quoted:ProtocolIncomingMessage={...origin,actor:origin.actor,messageId:origin.replyTo!,parts:[{type:"file",id:"actual-provider-file-ref",name:"actual-export.json"}]};
 const send:ProtocolSend=async()=>({status:"accepted"});send.readMessage=async()=>({status:"ok",message:quoted});
 const dispatcher=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true,{readAttachment:async(message,part)=>{expect(message).toBe(quoted);expect(Object.is(part,quoted.parts[0])).toBe(true);reads++;return Uint8Array.of(1,2);},business:async(_message,e)=>{event=e;return true;}});
 await dispatcher(origin,c.signal,send);const result=await event.protocolQuote!(c.signal);
 expect(result?.actor).toBe(origin.actor);expect(result?.attachment?.name).toBe("actual-export.json");expect(reads).toBe(0);
 expect(await result?.attachment?.read()).toEqual(Uint8Array.of(1,2));expect(reads).toBe(1);
 c.abort();expect(await result?.attachment?.read()).toBeUndefined();expect(reads).toBe(1);
});

test("operator setup reports only the current provider identity without a game account",async()=>{
 const replies:readonly ProtocolReplyPart[][]=[] as unknown as ProtocolReplyPart[][];
 const dispatch=createOptionalProtocolDispatcher(new CommandRegistry(),()=>true);
 const source=incoming('#协议身份');
 await dispatch(source,new AbortController().signal,async parts=>{(replies as ProtocolReplyPart[][]).push([...parts]);return{status:'accepted',messageId:'identity-receipt'};});
 expect(replies).toHaveLength(1);const content=replies[0]!.filter(part=>part.type==='text').map(part=>part.text).join('');
 expect(content).toContain('opaque-actor');expect(content).toContain('opaque-conversation');expect(content).toContain('opaque-app');
 expect(content).not.toContain('cookie');expect(content).not.toContain('stoken');
});
