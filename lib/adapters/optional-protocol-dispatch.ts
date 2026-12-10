import { createTranslator } from "../../packages/i18n/index.ts";
import catalog from "../../i18n/zh-CN.json";
import { normalizeGameCommand } from "../command-prefix.ts";
import { sendCommandReply, type CommandRegistry, type MessageFallbackContext } from "../commands.ts";
import { notifyOwnReply, replyRecallSeconds, type MessageEvent, type MessageReply, type ReplyOptions } from "../messages.ts";
import { isSystemHelpAlias, systemHelpReply } from "../../plugins/system/help-command.ts";
import { protocolConversationKey, type ProtocolIncomingMessage, type ProtocolMessagePart, type ProtocolSend, type ProtocolReplyPart, type ProtocolReceipt } from "./optional-protocol.ts";
import { qqbotModuleAllowed } from "./qqbot-module-policy.ts";
import { matchesScopedBusinessIdentity, type ScopedBusinessIdentity } from "../scoped-business-identity.ts";
import { readQqBotAvatar } from "./qqbot-avatar-reader.ts";
import { isChatFileName, maxChatFileBytes } from "../chat-files.ts";
const text = createTranslator("core", catalog.messages);
const publicModules = new Set(["@lotus-yunzai/weather", "@lotus-yunzai/gacha-expectation", "@lotus-yunzai/general-tools", "@lotus-yunzai/guides"]);

function mediaName(kind:"image"|"audio"|"video",bytes:Uint8Array):string {
  const head=Buffer.from(bytes.subarray(0,16)),ascii=head.toString("ascii");
  if(kind==="image"){
    if(head.length>=8&&head.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")))return "image.png";
    if(head[0]===255&&head[1]===216&&head[2]===255)return "image.jpg";
    if(["GIF87a","GIF89a"].includes(ascii.slice(0,6)))return "image.gif";
    if(ascii.slice(0,4)==="RIFF"&&ascii.slice(8,12)==="WEBP")return "image.webp";
    if(ascii.slice(0,2)==="BM")return "image.bmp";
    return "image.bin";
  }
  if(kind==="video")return head.length>=12&&ascii.slice(4,8)==="ftyp"?"video.mp4":"video.bin";
  if(ascii.startsWith("#!SILK_V3")||ascii.slice(1).startsWith("#!SILK_V3"))return "audio.silk";
  if(ascii.slice(0,4)==="RIFF"&&ascii.slice(8,12)==="WAVE")return "audio.wav";
  if(ascii.startsWith("ID3")||head[0]===255&&(head[1]!&0xe0)===0xe0&&(head[1]!&6)===2&&(head[1]!&0x18)!==8)return "audio.mp3";
  if(ascii.startsWith("fLaC"))return "audio.flac";
  if(ascii.startsWith("OggS"))return "audio.ogg";
  return "audio.bin";
}
/** Only locally generated media bytes cross this boundary; user paths and URLs are never opened. */
export function optionalProtocolReplyParts(reply: MessageReply): readonly ProtocolReplyPart[] | undefined {
  const output: ProtocolReplyPart[] = [];
  const parts = Array.isArray(reply) ? reply : [reply];
  for (const part of parts) {
    if (typeof part === "string") { if (part) output.push({ type: "text", text: part }); continue; }
    if (part.type === "markdown" || part.type === "keyboard" || part.type === "link-card" || part.type === "node" || part.type === "raw" || part.type === "ark" || part.type === "embed") { output.push(part); continue; }
    const data = "data" in part ? part.data : part;
    if (part.type === "text" && typeof data.text === "string") output.push({ type: "text", text: data.text });
    else if (part.type === "face" && (typeof data.id === "string" || typeof data.id === "number")) output.push({type:"face",id:String(data.id)});
    else if (part.type === "at" && (typeof data.qq === "string" || typeof data.qq === "number")) output.push({ type: "mention", id: String(data.qq) });
    else if ((part.type === "image" || part.type === "record" || part.type === "video") && data.file instanceof Uint8Array) {
      output.push({ type: part.type === "record" ? "audio" : part.type, bytes: data.file,
        name: mediaName(part.type==="record"?"audio":part.type,data.file) });
    } else return;
  }
  if(output.reduce((sum,part)=>sum+("bytes" in part?part.bytes.byteLength:0),0)>maxChatFileBytes)return;
  return output;
}
export type OptionalProtocolBusinessEvent = MessageEvent & Pick<MessageFallbackContext,"characterGallerySignal"|"readCharacterGalleryImages"|"calculationSignal">;

export interface OptionalProtocolDispatchOptions {
  readonly readAvatar?: (url:string,signal:AbortSignal)=>Promise<Uint8Array|undefined>;
  readonly count?: (direction:"receive"|"send", message:ProtocolIncomingMessage, parts:readonly ProtocolMessagePart[]|readonly ProtocolReplyPart[])=>void|Promise<void>;
  readonly context?: (message:ProtocolIncomingMessage, signal:AbortSignal, send:ProtocolSend)=>Promise<Pick<MessageEvent,"profileOwner"|"protocolDelivery">|undefined>;
  readonly allowed?: (names:readonly string[], event:OptionalProtocolBusinessEvent)=>boolean;
  readonly business?: (message: ProtocolIncomingMessage, event: OptionalProtocolBusinessEvent, signal: AbortSignal, send: ProtocolSend, bindContinuation: (scope:ScopedBusinessIdentity)=>void) => Promise<boolean>;
  /** Trusted provider reader only; never interpret an incoming reference as a local path. */
  readonly readAttachment?: (message: ProtocolIncomingMessage, part: Extract<ProtocolMessagePart, {type:"image"|"audio"|"video"|"file"}>, signal: AbortSignal) => Promise<Uint8Array | undefined>;
  readonly privateCommands?: (message: ProtocolIncomingMessage, input: string, signal: AbortSignal, send: ProtocolSend) => Promise<boolean>;
}
export function createOptionalProtocolDispatcher(commands: CommandRegistry, accepting: () => boolean,
  options: OptionalProtocolDispatchOptions = {}) {
  type Pending = { readonly messages: readonly (readonly ProtocolReplyPart[])[]; readonly created: number; readonly trigger: string; readonly current:()=>boolean; readonly options?:ReplyOptions; dispose?:()=>void };
  const pending = new Map<string, Pending>();
  const handled = Symbol("optional-protocol-send-handled");
  const keyFor = (message:ProtocolIncomingMessage) => JSON.stringify([protocolConversationKey(message),message.actor]);
  const bytesOf = (messages:readonly (readonly ProtocolReplyPart[])[]) => messages.reduce((sum,parts)=>sum+parts.reduce((n,part)=>n+("bytes" in part?part.bytes.byteLength:JSON.stringify(part).length),0),0);
  const drop=(key:string)=>{pending.get(key)?.dispose?.();pending.delete(key);};
  const clean = () => { for(const [key,value] of pending) if(Date.now()-value.created>600_000||!value.current())drop(key); };
  return async (message: ProtocolIncomingMessage, signal: AbortSignal,
    transport: ProtocolSend): Promise<undefined> => {
    if (signal.aborted || !accepting()) return;
    const count=async(direction:"receive"|"send",parts:readonly ProtocolMessagePart[]|readonly ProtocolReplyPart[])=>{
      try{await options.count?.(direction,message,parts);}catch{}
    };
    await count("receive",message.parts);
    if(signal.aborted||!accepting())return;
    // Wrap once so direct account replies, file uploads, notices and batches share actual delivery accounting.
    const send:ProtocolSend=async(parts)=>{
      const receipt=await transport(parts);
      if(receipt.status==="accepted")await count("send",parts);
      return receipt;
    };
    // SDK senders are trusted host-created functions with own capability methods. Preserve future methods
    // for trusted context factories while keeping the sender itself off the user MessageEvent.
    Object.assign(send,transport);
    if(transport.many)send.many=async(messages)=>{
      const result=await transport.many!(messages);
      if(Number.isSafeInteger(result.completed)&&result.completed>=0&&result.completed<=messages.length&&result.receipts.length===result.completed){
        for(let index=0;index<result.completed;index++)if(result.receipts[index]?.status==="accepted")await count("send",messages[index]!);
      }
      return result;
    };
    const input = message.parts.filter(part => part.type === "text").map(part => part.text).join("").trim();
    clean();
    let authority:ScopedBusinessIdentity|undefined;
    const current = () => !signal.aborted && accepting() && (!authority || authority.current());
    const bindContinuation=(scope:ScopedBusinessIdentity)=>{
      if(!matchesScopedBusinessIdentity(scope,message))throw handled;
      authority=scope;
    };
    const key = keyFor(message);
    async function delivered(receipt:ProtocolReceipt, options?:ReplyOptions) {
      if (!current() || receipt.status !== "accepted") return;
      if (receipt.messageId && options?.onProtocolDelivered) {
        try { await options.onProtocolDelivered({id:receipt.messageId, conversationKey:protocolConversationKey(message),
          scope:message.scope,conversation:message.conversation,actor:message.actor}); } catch {}
      }
      if (!current() || !receipt.messageId || !send.recall) return;
      const recall = async () => {
        if (!current()) return "rejected" as const;
        const result = await send.recall!(receipt.messageId!);
        return result === "unsupported" ? "rejected" as const : result;
      };
      if(options?.onOwnReply) await notifyOwnReply(options.onOwnReply,recall);
      const seconds=replyRecallSeconds(options?.recallMsg);
      if(seconds && current()) {
        const expire=()=>{signal.removeEventListener("abort",abort);if(current())void recall();};
        const timer=setTimeout(expire,seconds*1000);timer.unref();
        const abort=()=>clearTimeout(timer);signal.addEventListener("abort",abort,{once:true});
      }
    }
    async function batch(messages:readonly (readonly ProtocolReplyPart[])[], options?:ReplyOptions) {
      if(!current())throw handled;
      if(messages.length>256 || bytesOf(messages)>maxChatFileBytes)throw handled;
      drop(key);
      let completed=0;
      let canContinue=false;
      if(send.many) {
        const result=await send.many(messages);
        const valid=Number.isSafeInteger(result.completed)&&result.completed>=0&&result.completed<=messages.length&&
          result.receipts.length===result.completed&&result.receipts.every(receipt=>receipt.status==="accepted")&&
          result.remaining===messages.length-result.completed;
        if(valid){completed=result.completed;for(const receipt of result.receipts)await delivered(receipt,options);}
        if(current()&&valid&&result.status==="complete"&&completed===messages.length)return true;
        canContinue=valid&&result.status==="partial"&&completed>0&&completed<messages.length;
      }else{
        for(const parts of messages){
          if(!current())throw handled;
          const receipt=await send(parts);await delivered(receipt,options);
          if(receipt.status!=="accepted"){canContinue=receipt.status==="rejected"&&completed>0;break;}
          completed++;
        }
        if(current()&&completed===messages.length)return true;
      }
      if(current()&&canContinue){
        const remaining=messages.slice(completed);
        let total=bytesOf(remaining);for(const value of pending.values())total+=bytesOf(value.messages);
        if(pending.size<128&&total<=maxChatFileBytes){
          const page:Pending={messages:remaining,created:Date.now(),trigger:message.messageId,current,options};
          const expire=()=>{if(pending.get(key)===page)drop(key);};
          const timer=setTimeout(expire,600_000);timer.unref();
          signal.addEventListener("abort",expire,{once:true});authority?.signal.addEventListener("abort",expire,{once:true});
          page.dispose=()=>{clearTimeout(timer);signal.removeEventListener("abort",expire);authority?.signal.removeEventListener("abort",expire);};
          pending.set(key,page);
        }
      }
      // sendCommandReply must never retry a partly sent forward as individual nodes.
      throw handled;
    }
    const reply: MessageEvent["reply"] = async (body, _quote, options) => {
      if (signal.aborted || !accepting()) return false;
      if (options?.onDelivered || ((options?.onOwnReply || options?.recallMsg) && !send.recall)) return false;
      const parts = optionalProtocolReplyParts(body);
      if (!parts) {
        await send([{ type: "text", text: text("optional-protocol.unsupported-media") }]);
        return false;
      }
      if (!parts.length) return true;
      const media=parts.filter(part=>"bytes" in part);
      if(media.length>1){
        const messages:ProtocolReplyPart[][]=[];let chunk:ProtocolReplyPart[]=[];
        for(const part of parts){if("bytes" in part&&chunk.some(value=>"bytes" in value)){messages.push(chunk);chunk=[];}chunk.push(part);}
        if(chunk.length)messages.push(chunk);
        return batch(messages,options);
      }
      const receipt = await send(parts);
      if (receipt.status === "unsupported" && current()) await send([{ type: "text", text: text("optional-protocol.unsupported-media") }]);
      await delivered(receipt,options);
      return current() && receipt.status === "accepted";
    };
    if (/^#(?:协议身份|QQBot身份)$/iu.test(input)) {
      await reply(text("optional-protocol.identity", { adapter: message.scope.adapter, instance: message.scope.instance,
        account: message.scope.account, scene: message.conversation.transportKind ?? message.conversation.kind,
        actor: message.actor, conversation: message.conversation.id, parent: message.conversation.parentId ?? "—" }));
      return;
    }
    if (isSystemHelpAlias(input)) { await reply(systemHelpReply()); return; }
    if (options.privateCommands) {
      try { if (await options.privateCommands(message, input, signal, send)) return; }
      catch { if (!signal.aborted) await reply(text("optional-protocol.dispatch-failed")); return; }
    }
    let downloaded=0;
    let readDeadline:AbortSignal|undefined;
    const readCache=new Map<ProtocolMessagePart,Promise<Uint8Array|undefined>>();
    const mediaMessages=new Set<ProtocolIncomingMessage>([message]);
    const mediaSignal=(requestSignal?:AbortSignal)=>{
      readDeadline??=AbortSignal.timeout(20_000);
      return AbortSignal.any([signal,readDeadline,...(authority?[authority.signal]:[]),...(requestSignal?[requestSignal]:[])]);
    };
    const readPart=async(part:Extract<ProtocolMessagePart,{type:"image"|"audio"|"video"|"file"}>,requestSignal?:AbortSignal,source:ProtocolIncomingMessage=message)=>{
      if(!current()||requestSignal?.aborted||!options.readAttachment||!mediaMessages.has(source)||!source.parts.includes(part))return;
      let pending=readCache.get(part);
      if(!pending){
        const active=mediaSignal(requestSignal);
        pending=(async()=>{
          let cancel:()=>void=()=>{};
          try{
            const interrupted=new Promise<undefined>(resolve=>{cancel=()=>resolve(undefined);active.addEventListener("abort",cancel,{once:true});});
            if(active.aborted)return;
            const data=await Promise.race([options.readAttachment!(source,part,active),interrupted]);
            if(current()&&!active.aborted&&data instanceof Uint8Array&&data.byteLength>0&&data.byteLength<=maxChatFileBytes-downloaded){downloaded+=data.byteLength;return data;}
          }catch{}finally{active.removeEventListener("abort",cancel);}return;
        })();
        readCache.set(part,pending);
      }
      const data=await pending;
      return current()&&!requestSignal?.aborted?data:undefined;
    };
    const file=message.parts.find(part=>part.type==="file")??message.parts.find(part=>part.type==="image");
    const fileName=file?.type==="image"?file.name??"image.png":file?.type==="file"?file.name??"attachment.bin":undefined;
    const attachment=file&&(file.type==="file"||file.type==="image")&&options.readAttachment&&isChatFileName(fileName)?{
      name:fileName,read:(active?:AbortSignal)=>readPart(file,active),
    }:undefined;
    let trusted:Pick<MessageEvent,"profileOwner"|"protocolDelivery">|undefined;
    try{
      trusted=await options.context?.(message,signal,send);
      if(trusted?.profileOwner!==undefined)bindContinuation(trusted.profileOwner);
      if(!current())return;
    }catch{return;}
    const event:OptionalProtocolBusinessEvent = {...normalizeGameCommand({
      ...(trusted?.profileOwner&&{profileOwner:trusted.profileOwner}),...(trusted?.protocolDelivery&&{protocolDelivery:trusted.protocolDelivery}),
      ...(send.readActorProfile&&{protocolAvatar:async(actorId?:string,requestSignal?:AbortSignal)=>{
        if(!current()||requestSignal?.aborted)return;
        const active=mediaSignal(requestSignal);
        try{
          const profile=await send.readActorProfile!(actorId,active);
          if(!profile?.avatar||!current()||active.aborted)return;
          const bytes=await (options.readAvatar??readQqBotAvatar)(profile.avatar,active);
          if(current()&&!active.aborted&&bytes instanceof Uint8Array&&bytes.byteLength>0&&bytes.byteLength<=Math.min(2*1024*1024,maxChatFileBytes-downloaded)){downloaded+=bytes.byteLength;return bytes;}
        }catch{}return;
      }}),
      ...(send.readMessage&&message.replyTo&&{protocolQuote:async(requestSignal:AbortSignal)=>{
        if(!current()||requestSignal.aborted)return;
        const active=mediaSignal(requestSignal);
        try{
          const result=await send.readMessage!(active);
          if(!current()||active.aborted||result.status!=="ok"||result.message.messageId!==message.replyTo||protocolConversationKey(result.message)!==protocolConversationKey(message))return;
          const source=result.message;
          const images=source.parts.filter(part=>part.type==="image");if(images.length>5)return;
          mediaMessages.add(source);
          const parts:import("../messages.ts").InboundSegment[]=[];
          for(const part of source.parts){
            if(!current()||active.aborted)return;
            if(part.type==="text")parts.push({type:"text",text:part.text});
            else if(part.type==="mention")parts.push({type:"protocol-mention",id:part.id});
            else if(part.type==="image"){
              const bytes=await readPart(part,active,source);if(!bytes)return;
              parts.push({type:"image",file:bytes});
            }else parts.push({type:part.type==="audio"?"record":part.type,protocol_id:part.id,name:part.name});
          }
          const quotedFile=source.parts.find(part=>part.type==="file")??source.parts.find(part=>(part.type==="audio"||part.type==="video")&&isChatFileName(part.name));
          const quotedName=quotedFile?.type==="file"?quotedFile.name??"attachment.bin":quotedFile&&"name" in quotedFile?quotedFile.name:undefined;
          const attachment=quotedFile&&(quotedFile.type==="file"||quotedFile.type==="audio"||quotedFile.type==="video")&&options.readAttachment&&isChatFileName(quotedName)?{
            name:quotedName,read:(requested?:AbortSignal)=>readPart(quotedFile,requested?AbortSignal.any([active,requested]):active,source),
          }:undefined;
          if(current()&&!active.aborted)return{actor:source.actor,actorProfile:source.actorProfile,messageId:source.messageId,conversationKey:protocolConversationKey(source),message:parts,...(attachment&&{attachment})};
        }catch{}return;
      }}),
      msg: input, raw_message: input, protocolMessage:message, ...(message.replyTo&&{reply_id:message.replyTo}),
      message:message.parts.map(part=>part.type==="text"?{type:"text",text:part.text}:part.type==="mention"?{type:"protocol-mention",id:part.id}:{type:part.type==="audio"?"record":part.type,protocol_id:part.id,name:part.name}),
      ...(attachment&&{attachment,canReadAttachments:true}),
      ...(options.readAttachment&&{characterGallerySignal:signal,readCharacterGalleryImages:async()=>{
        if(!current())return [];
        const images=message.parts.filter((part):part is Extract<ProtocolMessagePart,{type:"image"|"audio"|"video"|"file"}>=>part.type==="image");
        if(images.length>5)return "too-many" as const;
        const results:(Uint8Array|undefined)[]=[];
        for(const image of images){if(!current())return [];results.push(await readPart(image));}
        return current()?results:[];
      }}),
      forward:async(nodes,_sender,options)=>{
        const messages=nodes.map(optionalProtocolReplyParts);
        if(messages.some(parts=>!parts))throw handled;
        return batch(messages as readonly (readonly ProtocolReplyPart[])[],options);
      },
      uploadFile:async(file)=>{
        if(!current()||!isChatFileName(file.name)||!(file.bytes instanceof Uint8Array)||!file.bytes.byteLength||file.bytes.byteLength>maxChatFileBytes)return "rejected";
        const receipt=await send([{type:"file",name:file.name,bytes:file.bytes}]);
        return !current()?"rejected":receipt.status==="accepted"?"confirmed":receipt.status==="unknown"?"unknown":"rejected";
      },
      post_type: "message", message_type: message.conversation.kind === "group" || message.conversation.kind === "channel" ? "group" : "private",
      isGroup: message.conversation.kind === "group" || message.conversation.kind === "channel", isPrivate: message.conversation.kind === "private",
      isMaster: false, reply,
    }),calculationSignal:signal};
    if(/^#?继续$/u.test(input)) {
      const page=pending.get(key);
      if(page&&page.trigger!==message.messageId){try{await batch(page.messages,page.options);}catch(error){if(error!==handled)throw error;}return;}
    }
    if(options.business){
      try{if(await options.business(message,event,signal,send,bindContinuation))return;}
      catch(error){if(error!==handled&&current())await reply(text("optional-protocol.dispatch-failed"));return;}
    }
    if(!input)return;
    const allowed = (names: readonly string[]) => current() && (options.allowed?.(names,event) ?? (message.scope.adapter==="qqbot"?qqbotModuleAllowed(names,{...event,normalizedMessage:event.msg}):publicModules.has(names[0] ?? "")));
    try {
      const result = await commands.dispatch(event.msg, { ...event, calculationSignal: signal }, allowed) ??
        await commands.dispatchFallback(event, allowed, () => false, event.msg,{characterGallerySignal:event.characterGallerySignal,readCharacterGalleryImages:event.readCharacterGalleryImages});
      if (result !== undefined) await sendCommandReply(event, result);
      else if (/^[#*&＆/%]|^(?:登录|签到|绑定|更新|体力|面板)/u.test(input)) await reply(text("optional-protocol.unsupported-identity"));
    } catch(error) { if (error!==handled && current()) await reply(text("optional-protocol.dispatch-failed")); }
  };
}
