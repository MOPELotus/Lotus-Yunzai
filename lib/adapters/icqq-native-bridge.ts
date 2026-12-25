import { decodeIcqqNativeRichPart, encodeIcqqNativeRichReply, type IcqqLocalRichSender } from "./icqq-native-rich.ts";
import { createIcqqNativeQzone } from "./icqq-native-qzone.ts";
import { createIcqqNativeAnnouncementImage } from "./icqq-native-announcement-image.ts";
import type { IcqqWebClient, IcqqWebOptions } from "./icqq-web-session.ts";
import { createIcqqNativeMusic, type IcqqMusicTarget } from "./icqq-native-music.ts";
import { createIcqqNativeAnnouncements, type IcqqNativeAnnouncementClient } from "./icqq-native-announcements.ts";
import { createIcqqNativeRequests, type IcqqNativeRequestClient } from "./icqq-native-requests.ts";
import { createIcqqNativeActions, type IcqqNativeActionClient } from "./icqq-native-actions.ts";
import { createIcqqFileTransfer, type IcqqFileTransferOptions, type IcqqFriendFiles, type IcqqGroupFiles } from "./icqq-file-transfer.ts";
import { createIcqqMediaResolver, icqqMediaUrl, type IcqqMediaTarget } from "./icqq-media-resolver.ts";
import { nextProcessIcqqMessageId } from "./icqq-native-message-ids.ts";
import type { LocalOneBotActionResult } from "./onebot.ts";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
function receiptId(value: unknown): string | undefined {
  if(!object(value))return;
  if(typeof value.message_id==='string'&&value.message_id)return value.message_id;
  if(Array.isArray(value.message_id)&&value.message_id.length&&value.message_id.length<=128&&value.message_id.every(id=>typeof id==='string'&&id))return value.message_id.at(-1);
}
interface Target extends IcqqMusicTarget { getChatHistory?(sequence: number, count?: number): Promise<unknown[]>; sendMsg(parts: unknown[], quote?: unknown): Promise<unknown>; makeForwardMsg?(nodes: unknown[]): Promise<unknown> }
export interface IcqqNativeBridgeClient extends IcqqNativeActionClient, IcqqNativeRequestClient, IcqqNativeAnnouncementClient, IcqqWebClient {
  readonly uin: number;
  readonly nickname?: string;
  readonly apk?: { readonly display?: string; readonly ver?: string; readonly version?: string };
  getForwardMsg?(resid: string, fileName?: string): Promise<unknown[]>;
  getFriendList(): Map<number, unknown>;
  getGroupList(): Map<number, unknown>;
  getGroupInfo(group: number, noCache?: boolean): Promise<unknown>;
  getGroupMemberInfo(group: number, user: number, noCache?: boolean): Promise<unknown>;
  getGroupMemberList?(group: number, noCache?: boolean): Promise<Map<number, unknown>>;
  deleteMsg?(message: string): Promise<boolean>;
  setGroupWholeBan?(group: number, enable: boolean): Promise<boolean>;
  setGroupAdmin?(group: number, user: number, enable: boolean): Promise<boolean>;
  setGroupCard?(group: number, user: number, card: string): Promise<boolean>;
  setGroupKick?(group: number, user: number, reject: boolean): Promise<boolean>;
  setFriendAddRequest?(flag: string, approve: boolean, remark?: string, block?: boolean): Promise<boolean>;
  setGroupAddRequest?(flag: string, approve: boolean, reason?: string, block?: boolean): Promise<boolean>;
  setGroupBan?(group: number, user: number, duration: number): Promise<boolean>;
  pickMember?(group: number, user: number, strict?: boolean): Target & IcqqMediaTarget;
  pickFriend(user: number, strict?: boolean): Target & IcqqFriendFiles & IcqqMediaTarget;
  pickGroup(group: number, strict?: boolean): Target & IcqqGroupFiles & IcqqMediaTarget;
}

function safeJson(value: unknown): string | undefined {
  if (typeof value === "string") return value.length <= 262144 ? value : undefined;
  const seen = new Set<object>(); let nodes = 0;
  function plain(item: unknown, depth: number): unknown {
    if (++nodes > 2048 || depth > 16) throw new Error("json-limit");
    if (item === null || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item === "string" && item.length <= 262144) return item;
    if (!item || typeof item !== "object" || seen.has(item)) throw new Error("json-shape");
    if (!Array.isArray(item) && ![Object.prototype,null].includes(Object.getPrototypeOf(item))) throw new Error("json-shape");
    seen.add(item);
    const output: unknown[] | Record<string,unknown> = Array.isArray(item) ? [] : Object.create(null);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
      if (Array.isArray(item) && key === "length") continue;
      if (!descriptor.enumerable) continue;
      if (!("value" in descriptor)) throw new Error("json-accessor");
      (output as Record<string,unknown>)[key] = plain(descriptor.value,depth+1);
    }
    seen.delete(item); return output;
  }
  try { const encoded = JSON.stringify(plain(value,0)); return encoded.length <= 262144 ? encoded : undefined; } catch { return; }
}

/** Local ICQQ APIs translated into the shared QQ normalization layer, never exposed over HTTP. */
export function createIcqqNativeBridge(account: number, native: IcqqNativeBridgeClient, isOnline: () => boolean,
  allocateMessageId: () => number = () => nextProcessIcqqMessageId(account), fileOptions: IcqqFileTransferOptions = {}, webOptions: IcqqWebOptions = {}) {
  const nativeQzone = createIcqqNativeQzone(account, native, isOnline, webOptions);
  const nativeAnnouncementImage = createIcqqNativeAnnouncementImage(account, native, isOnline, webOptions);
  const nativeMusic = createIcqqNativeMusic(account, native, isOnline);
  const files = createIcqqFileTransfer(account, native, isOnline, fileOptions);
  const mediaResolver = createIcqqMediaResolver(account, native, isOnline, fileOptions.clock);
  const identifiers = new Map<string, number>();
  const messages = new Map<number, RecordValue>();
  const sentPrivatePeers = new Map<number, number>();
  const nativeActions = createIcqqNativeActions(account, native, isOnline, {
    resolvePrivateHistoryMessage(local, peer) {
      const frame = messages.get(local);
      if (!(frame?.message_type === "private" && frame.user_id === peer) && sentPrivatePeers.get(local) !== peer) return;
      return [...identifiers.entries()].find(([, value]) => value === local)?.[0];
    },
    normalizeHistoryMessage(raw) {
      if (!object(raw) || !id(raw.from_id) || !id(raw.to_id)) return;
      return incoming({ ...raw, self_id: account, user_id: raw.from_id, target_id: raw.to_id,
        sender: { ...(object(raw.sender) ? raw.sender : {}), user_id: raw.from_id } });
    },
    resolveEssenceMessage(local) {
      const frame = messages.get(local);
      return frame?.message_type === "group" && id(frame.group_id) && typeof frame.seq === "number" && typeof frame.rand === "number"
        ? { group: frame.group_id, seq: frame.seq, rand: frame.rand } : undefined;
    },
  });
  const nativeRequests = createIcqqNativeRequests(account, native, isOnline, allocateMessageId);
  const nativeAnnouncements = createIcqqNativeAnnouncements(account, native, isOnline);
  const active = (signal: AbortSignal) => !signal.aborted && native.uin === account && isOnline();
  function remember(provider: string, frame?: RecordValue) {
    let value = identifiers.get(provider);
    if (value === undefined) {
      value = allocateMessageId();
      if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new Error("icqq-local-message-id-exhausted");
      identifiers.set(provider, value);
      if (identifiers.size > 2048) {
        const [key, obsolete] = identifiers.entries().next().value!;
        identifiers.delete(key); messages.delete(obsolete); sentPrivatePeers.delete(obsolete);
      }
    }
    if (frame) messages.set(value, { ...frame, message_id: value });
    return value;
  }
  function noticeOrRequest(value: RecordValue): RecordValue | undefined {
    if (native.uin !== account || !isOnline() || (value.self_id !== undefined && value.self_id !== account)) return;
    const fields: RecordValue = {self_id: account, time: typeof value.time === "number" ? value.time : Math.floor(Date.now()/1000)};
    for (const key of ["user_id", "group_id", "operator_id", "target_id"]) {
      if (value[key] !== undefined && !id(value[key]) && !(key === "user_id" && value[key] === 0 && value.sub_type === "ban")) return;
      if (value[key] !== undefined) fields[key] = value[key];
    }
    if (value.post_type === "request") return nativeRequests.observe(value);
    if (value.notice_type !== "friend" && value.notice_type !== "group") return;
    const group = value.notice_type === "group";
    if (group && !id(value.group_id)) return;
    if (!group && !id(value.user_id)) return;
    const sub = value.sub_type;
    if (sub === "recall") {
      if (typeof value.message_id !== "string" || !value.message_id || !id(value.operator_id)) return;
      const local = identifiers.get(value.message_id);
      // Unknown history may be acknowledged as a recall, but never exposes cached unrelated content.
      return {...fields,post_type:"notice",notice_type:group?"group_recall":"friend_recall",message_id:local ?? remember(value.message_id)};
    }
    if (sub === "increase" && id(value.user_id)) return {...fields,post_type:"notice",notice_type:group?"group_increase":"friend_add",...(group?{sub_type:"approve"}: {})};
    if (sub === "decrease" && !group && id(value.user_id))
      return {...fields,post_type:"notice",notice_type:"friend_decrease",...(typeof value.nickname === "string" && value.nickname.length<=256 ? {nickname:value.nickname}: {})};
    if (sub === "decrease" && group && id(value.user_id) && id(value.operator_id))
      return {...fields,post_type:"notice",notice_type:"group_decrease",dismiss:value.dismiss===true,
        sub_type:value.dismiss===true?"disband":value.operator_id===value.user_id?"leave":value.user_id===account?"kick_me":"kick"};
    if (sub === "admin" && group && id(value.user_id) && typeof value.set === "boolean")
      return {...fields,post_type:"notice",notice_type:"group_admin",sub_type:value.set?"set":"unset"};
    if (sub === "ban" && group && id(value.operator_id) && typeof value.duration === "number" && Number.isInteger(value.duration) && value.duration >= 0 && value.duration<=2592000)
      return {...fields,post_type:"notice",notice_type:"group_ban",sub_type:value.duration?"ban":"lift_ban",duration:value.duration};
    if (sub === "like" && !group && id(value.operator_id) && value.operator_id===value.user_id && typeof value.nickname === "string" && value.nickname.length<=256 &&
        typeof value.times === "number" && Number.isSafeInteger(value.times) && value.times>=0)
      return {...fields,post_type:"notice",notice_type:"notify",sub_type:"profile_like",operator_nick:value.nickname,times:value.times};
    if (sub === "reaction" && group && id(value.user_id) && typeof value.id === "string" && /^[0-9]{1,20}$/u.test(value.id) &&
        typeof value.seq === "number" && Number.isSafeInteger(value.seq) && value.seq>=0 && typeof value.set === "boolean") {
      const matching=[...messages.entries()].filter(([,message])=>message.message_type==="group" && message.group_id===value.group_id && message.seq===value.seq);
      if(matching.length!==1)return;
      return {...fields,post_type:"notice",notice_type:"group_msg_emoji_like",message_id:matching[0]![0],message_seq:value.seq,
        is_add:value.set,likes:[{emoji_id:value.id,count:value.set?1:0}]};
    }
    if (sub === "poke" && id(value.operator_id) && id(value.target_id))
      return {...fields,post_type:"notice",notice_type:"notify",sub_type:"poke",user_id:value.operator_id,
        ...(typeof value.action==="string" && value.action.length<=256?{action:value.action}:{}),
        ...(typeof value.suffix==="string" && value.suffix.length<=256?{suffix:value.suffix}:{})};
    return;
  }
  function incoming(value: unknown): RecordValue | undefined {
    if (object(value) && (value.post_type === "notice" || value.post_type === "request")) return noticeOrRequest(value);
    if (!object(value) || native.uin !== account || !isOnline() ||
      (value.self_id !== undefined && value.self_id !== account) || !id(value.user_id) ||
      typeof value.message_id !== "string" || !value.message_id || !Array.isArray(value.message) ||
      (value.message_type !== "private" && value.message_type !== "group") ||
      (value.message_type === "group" && !id(value.group_id))) return;
    const temporaryGroup = value.message_type === "private" && value.sub_type === "group" && object(value.sender) && id(value.sender.group_id) ? value.sender.group_id : undefined;
    if (temporaryGroup && value.group_id !== undefined && value.group_id !== temporaryGroup) return;
    if (value.message_type === "private" && value.sub_type === "group" && !temporaryGroup) return;
    const privatePeer=value.message_type==="private" && value.user_id===account && id(value.target_id)?value.target_id:value.user_id;
    const parts: unknown[] = [];
    if (value.message.length > 128) return;
    for (const segment of value.message) {
      if (!object(segment) || typeof segment.type !== "string") continue;
      const type = segment.type;
      // ICQQ JSON/XML carry their payload in `data`; other SDK elements use top-level fields.
      const data = object(segment.data) && !["json","xml"].includes(type) ? segment.data : segment;
      if (type === "text" && typeof data.text === "string" && data.text.length <= 65536) parts.push({ type, data: { text: data.text } });
      else if (type === "at" && (id(Number(data.qq)) || data.qq === "all")) parts.push({ type, data: { qq: String(data.qq) } });
      else if (["image","record","video","flash"].includes(type)) {
        const mediaType = type === "flash" ? "image" : type as "image" | "record" | "video";
        const handle = mediaResolver.observe(mediaType, value.message_type === "group" ? "group" : "private",
          value.message_type === "group" ? Number(value.group_id) : Number(privatePeer), data, temporaryGroup);
        if (!handle) continue;
        const url = icqqMediaUrl(data.url);
        const media: RecordValue = { file: handle, ...(url ? {url} : {}) };
        for (const key of ["name","md5","sha1"]) if (typeof data[key] === "string" && (data[key] as string).length<=512) media[key]=data[key];
        for (const key of ["size","width","height","seconds"]) if (typeof data[key] === "number" && Number.isSafeInteger(data[key]) && (data[key] as number)>=0) media[key]=data[key];
        parts.push({type:type === "flash"?"image":type,data:media});
      } else if (type === "face" && Number.isInteger(Number(data.id)) && Number(data.id)>=0 && Number(data.id)<=999999) parts.push({ type, data: { id: String(data.id) } });
      else if (type === "json") {
        const json = safeJson(segment.data);
        if (json !== undefined) parts.push({type,data:{data:json}});
      } else if (type === "xml" && typeof segment.data === "string" && segment.data.length<=262144) {
        parts.push({type,data:{data:segment.data,...(Number.isInteger(segment.id)?{id:segment.id}:{})}});
      } else if (["markdown", "button", "dice", "rps", "sface", "bface", "poke", "mirai", "location", "share"].includes(type)) {
        // Incoming signing tokens are not needed by business handlers and are not exposed.
        const rich = decodeIcqqNativeRichPart(type === "markdown" ? { type, content: segment.content } : segment);
        if (rich) { const { type: normalizedType, ...payload } = rich; parts.push({ type: String(normalizedType), data: payload }); }
      } else if (type === "file") {
        const fid=data.fid ?? data.file_id;
        const name=typeof data.name === "string"?data.name:typeof data.file === "string"?data.file:undefined;
        const handle = files.observe(value.message_type === "group" ? "group" : "private",
          value.message_type === "group" ? Number(value.group_id) : Number(privatePeer), fid, name, data.size);
        if (handle) parts.push({type,data:{file:name,file_id:handle,file_size:data.size}});
      } else if (type === "reply" && typeof data.id === "string") {
        const source=identifiers.get(data.id);
        const cached=source===undefined?undefined:messages.get(source);
        if (cached && cached.message_type===value.message_type && cached.group_id===(value.group_id??temporaryGroup) &&
            (value.message_type === "group" || cached.user_id===value.user_id)) parts.push({type,data:{id:String(source)}});
      }
    }
    if (!parts.length) return;
    const source = object(value.source) ? value.source : undefined;
    if (source) {
      const entry = [...messages.entries()].find(([, frame]) => frame.message_type === value.message_type &&
        frame.group_id === (value.group_id??temporaryGroup) && frame.user_id === source.user_id && frame.seq === source.seq &&
        (source.rand===undefined || frame.rand === source.rand) && frame.time === source.time);
      if (entry) parts.unshift({type: "reply", data: {id: String(entry[0])}});
    }
    const sender: RecordValue = {user_id: value.user_id};
    if (object(value.sender)) for (const key of ["nickname", "card", "role", "sex", "age", "area", "level"]) {
      const item = value.sender[key];
      if (typeof item === "string" || typeof item === "number") sender[key] = item;
    }
    const frame: RecordValue = { message: parts, post_type: "message", self_id: account,
      user_id: value.user_id, message_type: value.message_type, sender };
    for (const key of ["sub_type", "group_id", "target_id", "raw_message", "time", "seq", "rand"]) {
      if (typeof value[key] === "string" || typeof value[key] === "number") frame[key] = value[key];
    }
    if (temporaryGroup) frame.group_id = temporaryGroup;
    return { ...frame, message_id: remember(value.message_id, frame) };
  }
  async function execute(action: string, params: Readonly<RecordValue>, signal: AbortSignal): Promise<LocalOneBotActionResult> {
    if (!active(signal)) return { status: "failed", retcode: 1500 };
    const ok = (data: unknown): LocalOneBotActionResult => active(signal)
      ? { status: "ok", data } : { status: "failed", retcode: 1500 };
    const unsupported: LocalOneBotActionResult = { status: "failed", retcode: 1404 };
    const hinted = Object.hasOwn(params, "temp_group_id") || Object.hasOwn(params, "temp_source_message_id");
    let temporaryGroup: number | undefined;
    if (hinted) {
      const observed = id(params.temp_source_message_id) ? messages.get(params.temp_source_message_id) : undefined;
      if (!id(params.temp_group_id) || !id(params.user_id) || params.group_id !== undefined || !native.pickMember ||
          !observed || observed.self_id !== account || observed.message_type !== "private" || observed.sub_type !== "group" ||
          observed.user_id !== params.user_id || observed.group_id !== params.temp_group_id ||
          !["send_msg", "send_private_forward_msg"].includes(action) || action === "send_msg" && params.message_type !== "private") return unsupported;
      temporaryGroup = params.temp_group_id;
    }
    const recipient = (group: boolean, peer: number) => temporaryGroup !== undefined
      ? native.pickMember!(temporaryGroup, peer, false)
      : group ? native.pickGroup(peer, true) : native.pickFriend(peer, true);

    const qzoneResult = await nativeQzone(action, params, signal);
    if (qzoneResult) return qzoneResult;
    const imageAnnouncementResult = await nativeAnnouncementImage(action, params, signal);
    if (imageAnnouncementResult) return imageAnnouncementResult;
    const requestResult = await nativeRequests.execute(action, params, signal);
    if (requestResult) return requestResult;
    const announcementResult = await nativeAnnouncements(action, params, signal);
    if (announcementResult) return announcementResult;
    const fileResult = await files.execute(action, params, signal);
    if (fileResult) return fileResult;
    const mediaResult = await mediaResolver.execute(action, params, signal);
    if (mediaResult) return mediaResult;
    const actionResult = await nativeActions(action, params, signal);
    if (actionResult) return actionResult;
    if (action === "get_group_msg_history" && id(params.group_id)) {
      const count = params.count === undefined ? 20 : params.count;
      if (!Number.isInteger(count) || Number(count) < 1 || Number(count) > 20 ||
        params.message_seq !== undefined && (!Number.isInteger(params.message_seq) || Number(params.message_seq) < 0)) return unsupported;
      const target = native.pickGroup(params.group_id, true);
      if (!target.getChatHistory) return unsupported;
      const rows = await target.getChatHistory(params.message_seq === undefined ? 0 : Number(params.message_seq), Number(count));
      if (!active(signal) || !Array.isArray(rows) || rows.length > Number(count)) return {status:"unknown",retcode:1500};
      const result: RecordValue[] = [];
      for (const value of rows) {
        if (!object(value) || value.message_type !== "group" || value.group_id !== params.group_id) return {status:"failed",retcode:1500};
        const normalized = incoming({...value,self_id:account}); if (!normalized) return {status:"failed",retcode:1500}; result.push(normalized);
      }
      return ok({messages:result});
    }
    if (action === "get_forward_msg" && typeof (params.message_id ?? params.id) === "string" && native.getForwardMsg) {
      const resid = String(params.message_id ?? params.id);
      if (!resid || resid.length > 1024 || /[\x00-\x20]/u.test(resid) || params.file_name !== undefined && (typeof params.file_name !== "string" || params.file_name.length > 1024)) return unsupported;
      const result = await native.getForwardMsg(resid, params.file_name as string | undefined);
      if (!active(signal) || !Array.isArray(result) || result.length > 100) return {status:"unknown",retcode:1500};
      // Forward nodes are content, not live messages: do not invent sequence IDs or add them to the live receipt cache.
      const nodes: RecordValue[] = [];
      for(const node of result){
        if(!object(node) || !Array.isArray(node.message) || node.message.length>128)return {status:"failed",retcode:1500};
        const content:RecordValue[]=[];
        for(const element of node.message){
          if(!object(element) || typeof element.type!=="string")continue;
          const type=element.type;
          if(type==='text' && typeof element.text==='string' && element.text.length<=65536)content.push({type,data:{text:element.text}});
          else if(type==='at' && (element.qq==='all'||id(Number(element.qq))))content.push({type,data:{qq:String(element.qq)}});
          else if(type==='face' && Number.isInteger(element.id))content.push({type,data:{id:String(element.id)}});
          else if(type==='json'){const data=safeJson(element.data);if(data!==undefined)content.push({type,data:{data}});}
          else if(type==='xml' && typeof element.data==='string' && element.data.length<=262144)content.push({type,data:{data:element.data}});
          else if(['image','record','video','flash'].includes(type)){
            const url=icqqMediaUrl(element.url);if(url)content.push({type:type==='flash'?'image':type,data:{file:url,url}});
          } else {
            const rich=decodeIcqqNativeRichPart(type==='markdown'?{type,content:element.content}:element);
            if(rich){const {type:kind,...data}=rich;content.push({type:kind,data});}
          }
        }
        nodes.push({sender:{user_id:id(node.user_id)?node.user_id:0,nickname:typeof node.nickname==='string'?node.nickname.slice(0,256):''},
          time:typeof node.time==='number'?node.time:0,content,message:content});
      }
      return ok({messages:nodes});
    }
    if (action === "get_version_info") {
      const sdk = await Bun.file(new URL("../../adapters/icqq/node_modules/@icqqjs/icqq/package.json", import.meta.url))
        .json().catch(() => undefined);
      return ok({ app_name: "ICQQ", app_version: sdk?.version, platform: native.apk?.display,
        qq_version: native.apk?.ver ?? native.apk?.version });
    }
    if (action === "get_login_info") return ok({ user_id: account, nickname: native.nickname ?? String(account) });
    if (action === "get_friend_list") return ok([...native.getFriendList().values()]);
    if (action === "get_group_list") return ok([...native.getGroupList().values()]);
    if (action === "get_group_info" && id(params.group_id)) return ok(await native.getGroupInfo(params.group_id, params.no_cache === true));
    if (action === "get_group_member_info" && id(params.group_id) && id(params.user_id)) {
      return ok(await native.getGroupMemberInfo(params.group_id, params.user_id, params.no_cache === true));
    }
    if (action === "get_group_member_list" && id(params.group_id) && native.getGroupMemberList) {
      return ok([...(await native.getGroupMemberList(params.group_id, params.no_cache === true)).values()]);
    }
    const applied = (result: boolean): LocalOneBotActionResult => result ? ok(null) : {status: "failed", retcode: 1500};
    if (action === "delete_msg" && id(params.message_id) && native.deleteMsg) {
      const provider = [...identifiers.entries()].find(([, local]) => local === params.message_id)?.[0];
      return provider ? applied(await native.deleteMsg(provider)) : unsupported;
    }
    if (id(params.group_id)) {
      const group = params.group_id;
      if (action === "set_group_whole_ban" && typeof params.enable === "boolean" && native.setGroupWholeBan)
        return applied(await native.setGroupWholeBan(group, params.enable));
      if (id(params.user_id)) {
        const user = params.user_id;
        if (action === "set_group_admin" && typeof params.enable === "boolean" && native.setGroupAdmin)
          return applied(await native.setGroupAdmin(group, user, params.enable));
        if (action === "set_group_card" && typeof params.card === "string" && params.card.length <= 256 && native.setGroupCard)
          return applied(await native.setGroupCard(group, user, params.card));
        if (action === "set_group_kick" && (params.reject_add_request === undefined || typeof params.reject_add_request === "boolean") && native.setGroupKick)
          return applied(await native.setGroupKick(group, user, params.reject_add_request === true));
        if (action === "set_group_ban" && typeof params.duration === "number" && Number.isInteger(params.duration) && params.duration >= 0 && params.duration <= 2592000 && native.setGroupBan)
          return applied(await native.setGroupBan(group, user, params.duration));
      }
    }
    if (action === "get_msg" && id(params.message_id)) {
      const value = messages.get(params.message_id);
      if (value) return ok(value);
      const peer = sentPrivatePeers.get(params.message_id);
      if (peer === undefined) return unsupported;
      const history = await nativeActions("get_friend_msg_history", { user_id: peer, message_seq: params.message_id, count: 1 }, signal);
      if (history?.status !== "ok" || !object(history.data) || !Array.isArray(history.data.messages)) return history ?? unsupported;
      const message = history.data.messages.find(item => object(item) && item.message_id === params.message_id);
      return message ? ok(message) : unsupported;
    }
    if (action === "send_group_forward_msg" || action === "send_private_forward_msg") {
      const group = action === "send_group_forward_msg";
      const peer = group ? params.group_id : params.user_id;
      if (!id(peer) || !Array.isArray(params.messages) || !params.messages.length || params.messages.length > 100) return unsupported;
      const prepared: { release(): Promise<void> }[] = [];
      try {
      let nodeCount = 0;
      const target = recipient(group, peer);
      async function compileNodes(input: unknown[], depth = 0): Promise<unknown[] | undefined> {
      if (depth > 8) return;
      const nodes: unknown[] = [];
      for (const node of input) {
        if (++nodeCount > 100) return;
        if (!object(node) || node.type !== "node" || !object(node.data)) return undefined;
        const data = node.data;
        const content = typeof data.content === "string" ? [{type: "text", data: {text: data.content}}] : data.content;
        if (!Array.isArray(content) || content.length > 128) return undefined;
        const message: unknown[] = [];
        for (const part of content) {
          if (!object(part) || !object(part.data)) return undefined;
          if (part.type === "node") {
            if (!target.makeForwardMsg || !object(part.data)) return;
            const children = Array.isArray(part.data.nodes) ? part.data.nodes : [part];
            // A nested node contains its own content; wrap its converted children as a genuine SDK forward element.
            const nested = await compileNodes(children, depth + 1);
            if (!nested || !active(signal)) return;
            message.push(await target.makeForwardMsg(nested));
          }
          else if (part.type === "icqq_native_rich") { const rich=decodeIcqqNativeRichPart(part.data.payload); if(!rich || rich.type==="share")return undefined; message.push(rich); }
          else if (part.type === "text" && typeof part.data.text === "string") message.push({type: "text", text: part.data.text});
          else if (part.type === "at" && (part.data.qq === "all" || id(Number(part.data.qq))))
            message.push({type: "at", qq: part.data.qq === "all" ? "all" : Number(part.data.qq)});
          else if (part.type === "json" && typeof part.data.data === "string" && part.data.data.length <= 262144) {
            let parsed: unknown;
            try { parsed = JSON.parse(part.data.data); } catch { return undefined; }
            if (safeJson(parsed) === undefined) return undefined;
            message.push({type: "json", data: parsed});
          } else if (part.type === "xml" && typeof part.data.data === "string" && part.data.data.length <= 262144)
            message.push({type: "xml", data: part.data.data, ...(Number.isInteger(Number(part.data.id)) ? {id: Number(part.data.id)} : {})});
          else if ((part.type === "image" || part.type === "record" || part.type === "video") && typeof part.data.file === "string" &&
            part.data.file.length <= 44_739_256 && part.data.file.startsWith("base64://"))
            message.push({type: part.type, file: Buffer.from(part.data.file.slice(9), "base64")});
          else if ((part.type === "image" || part.type === "record" || part.type === "video") && typeof part.data.file === "string") {
            const lease = await files.prepared(group ? "group" : "private", peer as number, part.data.file, part.data.name, part.type, signal);
            if (!lease) return undefined;
            prepared.push(lease); message.push({ type: part.type, file: lease.path });
          }
          else if (part.type === "face" && typeof part.data.id === "string" && /^\d{1,6}$/u.test(part.data.id))
            message.push({type: "face", id: Number(part.data.id)});
          else return undefined;
        }
        if (!message.length) return undefined;
        const user = Number(data.user_id ?? data.uin);
        nodes.push({user_id: id(user) ? user : account, nickname: typeof (data.nickname ?? data.name) === "string" ? String(data.nickname ?? data.name).slice(0,256) : String(user), message});
      }
      return nodes;
      }
      const nodes = await compileNodes(params.messages);
      if (!nodes) return unsupported;
      if (!target.makeForwardMsg || !active(signal)) return unsupported;
      const forward = await target.makeForwardMsg(nodes);
      if (!active(signal)) return {status: "unknown", retcode: 1500};
      const result = await target.sendMsg([forward]);
      const provider=receiptId(result);
      if (!provider || !active(signal)) return {status: "unknown", retcode: 1500};
      const local = remember(provider);
      if (!group && temporaryGroup === undefined) sentPrivatePeers.set(local, peer);
      return ok({message_id: local});
      } finally { await Promise.allSettled(prepared.map(lease => lease.release())); }
    }
    if (action !== "send_msg" || (!Array.isArray(params.message) && typeof params.message !== "string")) return unsupported;
    const targetId = params.message_type === "group" ? params.group_id : params.message_type === "private" ? params.user_id : undefined;
    if (!id(targetId)) return unsupported;
    const prepared: { release(): Promise<void> }[] = [];
    try {
    const parts: unknown[] = [];
    let quote: unknown;
    for (const segment of typeof params.message === "string" ? [{type: "text", data: {text: params.message}}] : params.message as unknown[]) {
      if (!object(segment) || !object(segment.data)) return unsupported;
      const { data, type } = segment;
      if (type === "icqq_native_rich") { const rich=decodeIcqqNativeRichPart(data.payload); if(!rich || rich.type==="share")return unsupported; parts.push(rich); }
      else if (type === "text" && typeof data.text === "string") parts.push({ type: "text", text: data.text });
      else if (type === "at" && (data.qq === "all" || id(Number(data.qq)))) {
        parts.push({ type: "at", qq: data.qq === "all" ? "all" : Number(data.qq) });
      } else if ((type === "image" || type === "record" || type === "video") && typeof data.file === "string" && data.file.length <= 44_739_256 && data.file.startsWith("base64://")) {
        parts.push({ type, file: Buffer.from(data.file.slice(9), "base64") });
      } else if ((type === "image" || type === "record" || type === "video") && typeof data.file === "string") {
        const lease = await files.prepared(params.message_type === "group" ? "group" : "private", targetId, data.file, data.name, type, signal);
        if (!lease) return unsupported;
        prepared.push(lease); parts.push({ type, file: lease.path });
      } else if (type === "json" && typeof data.data === "string" && data.data.length<=262144) {
        let parsed: unknown;
        try { parsed=JSON.parse(data.data); } catch { return unsupported; }
        if (safeJson(parsed)===undefined) return unsupported;
        parts.push({type:"json",data:parsed});
      } else if (type === "xml" && typeof data.data === "string" && data.data.length<=262144) {
        parts.push({type:"xml",data:data.data,...(Number.isInteger(Number(data.id))?{id:Number(data.id)}:{})});
      } else if (type === "face" && typeof data.id === "string" && /^\d{1,6}$/u.test(data.id)) {
        parts.push({type: "face", id: Number(data.id)});
      } else if (type === "reply" && id(Number(data.id))) {
        const source = messages.get(Number(data.id));
        if (!source || (params.message_type === "group" ? source.message_type !== "group" || source.group_id !== targetId : source.user_id !== targetId || source.message_type !== "private" || ((source.sub_type === "group" ? source.group_id : undefined) !== temporaryGroup))) return unsupported;
        quote = {user_id: source.user_id, seq: source.seq, rand: source.rand, time: source.time, message: typeof source.raw_message === "string" ? source.raw_message : ""};
      } else return unsupported;
    }
    if (!parts.length || !active(signal)) return unsupported;
    const target = recipient(params.message_type === "group", targetId);
    // A failed/uncertain write is never retried here.
    const receipt = await target.sendMsg(parts, quote);
    const provider=receiptId(receipt);
    if (!provider || !active(signal)) return { status: "unknown", retcode: 1500 };
    const local = remember(provider);
    if (params.message_type === "private" && temporaryGroup === undefined) sentPrivatePeers.set(local, targetId);
    return ok({ message_id: local });
    } finally { await Promise.allSettled(prepared.map(lease => lease.release())); }
  }
  let quotedHistory: Promise<(raw:unknown,signal:AbortSignal)=>Promise<RecordValue|undefined>> | undefined;
  const historyLookups = new Map<string, Promise<void>>();
  async function normalizeIncoming(value: unknown, signal: AbortSignal): Promise<RecordValue | undefined> {
    if (!active(signal)) return;
    if (object(value) && value.post_type==="notice" && value.notice_type==="group" && value.sub_type==="reaction" &&
        (value.self_id===undefined || value.self_id===account) && id(value.group_id) && id(value.user_id) && typeof value.id==="string" && /^[0-9]{1,20}$/u.test(value.id) && typeof value.set==="boolean" && typeof value.seq==="number" && Number.isSafeInteger(value.seq) && value.seq>=0 &&
        ![...messages.values()].some(message=>message.message_type==="group" && message.group_id===value.group_id && message.seq===value.seq)) {
      const key=JSON.stringify([value.group_id,value.seq]);
      let pending=historyLookups.get(key);
      if(!pending && historyLookups.size<16){
        const group=value.group_id, sequence=value.seq;
        pending=(async()=>{
          try{
            const target=native.pickGroup(group,true); if(!target.getChatHistory || !active(signal))return;
            const deadline=AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
            const rows=await new Promise<unknown[]>((resolve,reject)=>{
              const abort=()=>reject(new Error("icqq-notice-cancelled")); deadline.addEventListener("abort",abort,{once:true});
              void Promise.resolve().then(()=>deadline.aborted?[]:target.getChatHistory!(sequence,1)).then(resolve,reject).finally(()=>deadline.removeEventListener("abort",abort));
              if(deadline.aborted)abort();
            });
            if(!active(deadline) || !Array.isArray(rows) || rows.length!==1)return;
            const message=rows[0];
            if(object(message) && message.message_type==="group" && message.group_id===group && message.seq===sequence)incoming(message);
          }catch{ /* A reaction without a verified message receipt cannot select another message. */ }
        })().finally(()=>historyLookups.delete(key));
        historyLookups.set(key,pending);
      }
      await pending;
    }
    if(active(signal) && object(value) && object(value.source) && (value.message_type==="group" || value.message_type==="private")) {
      const source=value.source,temporary=object(value.sender)?value.sender.group_id:undefined;
      const cached=[...messages.values()].some(frame=>frame.message_type===value.message_type && frame.group_id===(value.group_id??temporary) &&
        frame.user_id===source.user_id && frame.seq===source.seq && (source.rand===undefined || frame.rand===source.rand) && frame.time===source.time);
      if(!cached){
        quotedHistory??=import('../../adapters/icqq/src/quoted-history.ts').then(module=>module.createIcqqQuotedHistory(account,native,isOnline));
        const read=await quotedHistory,quoted=await read(value,signal);if(quoted && active(signal))incoming(quoted);
      }
    }
    return active(signal)?incoming(value):undefined;
  }
  const sendRich: IcqqLocalRichSender = async (recipient, reply, options, signal) => {
    if(!active(signal) || !recipient || typeof recipient!=="object")return {status:"rejected"};
    const group="group_id" in recipient, privateChat="user_id" in recipient;
    if(group===privateChat)return {status:"unsupported"};
    const peer=group?recipient.group_id:recipient.user_id;
    if(!id(peer))return {status:"unsupported"};
    const encoded=encodeIcqqNativeRichReply(reply); if(!encoded)return {status:"unsupported"};
    const share=encoded.length===1 && encoded[0]!.type==="icqq_native_rich" && object(encoded[0]!.data.payload) && encoded[0]!.data.payload.type==="share" ? encoded[0]!.data.payload : undefined;
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(15_000)]);
    try{
      if(share){
        if(options.requireReceipt || options.quoteId!==undefined || "temp_group_id" in recipient || "temp_source_message_id" in recipient)return {status:"unsupported"};
        const target=group?native.pickGroup(peer,true):native.pickFriend(peer,true);
        const shareMethod=target.share;
        if(typeof shareMethod!=="function" || !active(deadline))return {status:"unsupported"};
        await new Promise<void>((resolve,reject)=>{
          const abort=()=>reject(new Error("icqq-share-cancelled")); deadline.addEventListener("abort",abort,{once:true});
          void Promise.resolve(Reflect.apply(shareMethod as (...args: unknown[]) => unknown,target,[share])).then(()=>resolve(),reject).finally(()=>deadline.removeEventListener("abort",abort));
          if(deadline.aborted)abort();
        });
        return active(deadline)?{status:"accepted"}:{status:"unknown"};
      }
      const message=options.quoteId===undefined?encoded:[{type:"reply",data:{id:String(options.quoteId)}},...encoded];
      const result=await execute("send_msg",{message_type:group?"group":"private",...recipient,message},deadline);
      if(result.status==="ok")return object(result.data)&&id(result.data.message_id)?{status:"accepted",messageId:result.data.message_id}:{status:"unknown"};
      return {status:result.status==="unknown"?"unknown":result.retcode===1404?"unsupported":"rejected"};
    }catch(error){
      return {status:active(deadline) && error && typeof error==="object" && error.constructor?.name==="ApiRejection" && "code" in error && typeof error.code==="number" && error.code>0?"rejected":"unknown"};
    }
  };
  return { incoming, normalizeIncoming, execute, sendRich, sendMusicCard: nativeMusic.send, resolveMedia: mediaResolver.resolve };
}
