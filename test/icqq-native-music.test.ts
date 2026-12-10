import {expect,test} from "bun:test";
import {createIcqqNativeMusic,type IcqqMusicShare} from "../lib/adapters/icqq-native-music.ts";
import type {MusicCard} from "../lib/messages.ts";
const card:MusicCard={type:"qq",url:"https://music.qq.com/page",audio:"https://music.qq.com/audio.mp3",image:"https://music.qq.com/cover.jpg",title:"Synthetic title",singer:"Synthetic singer",content:"Synthetic caption"};

test.skipIf(process.env.ICQQ_OFFLINE_SDK_TEST !== "1")("native music uses actual SDK single OIDB share for five providers and both recipients without regular-message fallback",async()=>{
  const sdkRoot="../adapters/icqq/node_modules/@icqqjs/icqq/lib/";
  const {Contactable}=await import(sdkRoot+"internal/contactable.mjs");
  const pb=await import(sdkRoot+"core/protobuf/index.mjs");
  const expected={"163":100495085,qq:100497308,kugou:205141,kuwo:100243533,migu:1101053067};
  let writes=0;
  for(const [type,appid]of Object.entries(expected))for(const group of [true,false]){
    const target={gid:group?20001:undefined,uin:group?undefined:30001,dm:!group,c:{sendOidb:async(command:string,bytes:Uint8Array)=>{
      writes++;expect(command).toBe("OidbSvc.0xb77_9");const wire=pb.decode(bytes);
      expect(wire[1]).toBe(appid);expect(wire[3]).toBe(4);expect(wire[10]).toBe(group?1:0);expect(wire[11]).toBe(group?20001:30001);
      expect(String(wire[12][10])).toBe(card.title);expect(String(wire[12][11])).toBe(card.singer);expect(String(wire[12][12])).toBe(card.content);
      expect(String(wire[12][13])).toBe(card.url);expect(String(wire[12][14])).toBe(card.image);expect(String(wire[12][16])).toBe(card.audio);
      return pb.encode({3:0});
    }},share(content:IcqqMusicShare){return Contactable.prototype.share.call(this,content);},
      sendMsg(){throw Error("ordinary message prohibited");},_preprocess(){throw Error("preprocess prohibited");},uploadLongMsg(){throw Error("fallback prohibited");}};
    const native={uin:10001,pickFriend:(peer:number,strict?:boolean)=>{expect(peer).toBe(30001);expect(strict).toBe(true);return target;},
      pickGroup:(peer:number,strict?:boolean)=>{expect(peer).toBe(20001);expect(strict).toBe(true);return target;}};
    const sender=createIcqqNativeMusic(10001,native,()=>true);
    expect(await sender.send(group?{group_id:20001}:{user_id:30001},{...card,type:type as MusicCard["type"]},new AbortController().signal)).toBe("confirmed");
  }
  expect(writes).toBe(10);
});

test("music validation rejects unsafe metadata and changed accounts before any write",async()=>{
  let writes=0;const native={uin:10001,pickFriend:()=>({share:async()=>{writes++;}}),pickGroup:()=>({share:async()=>{writes++;}})};
  const sender=createIcqqNativeMusic(10001,native,()=>true);const signal=new AbortController().signal;
  for(const invalid of [{...card,audio:"file:///secret"},{...card,image:"https://127.0.0.1/private"},{...card,title:"bad\ntext"},{...card,type:"unknown"}])
    expect(await sender.send({user_id:30001},invalid as MusicCard,signal)).toBe("rejected");
  expect(await sender.send({user_id:30001,group_id:20001},card,signal)).toBe("rejected");
  expect(await sender.send({user_id:NaN},card,signal)).toBe("rejected");
  native.uin=99999;expect(await sender.send({user_id:30001},card,signal)).toBe("rejected");expect(writes).toBe(0);
});

test("music uncertain, rejected and cancelled writes remain distinct and never replay",async()=>{
  class ApiRejection { constructor(readonly code:number,readonly message:string) {} }
  for(const [error,result]of [[new ApiRejection(120,"synthetic denial"),"rejected"],[new ApiRejection(-2,"synthetic timeout"),"unknown"],[Error("synthetic reset"),"unknown"]]as const){
    let writes=0;const target={share:async()=>{writes++;throw error;}};
    const sender=createIcqqNativeMusic(10001,{uin:10001,pickFriend:()=>target,pickGroup:()=>target},()=>true);
    expect(await sender.send({user_id:30001},card,new AbortController().signal)).toBe(result);expect(writes).toBe(1);
  }
  let writes=0;let finish:()=>void=()=>{};const pending=new Promise<void>(resolve=>{finish=resolve;});
  const native={uin:10001,pickFriend:()=>({share:()=>{writes++;return pending;}}),pickGroup:()=>({})};
  const c=new AbortController();const sender=createIcqqNativeMusic(10001,native,()=>true);
  const result=sender.send({user_id:30001},card,c.signal);c.abort();expect(await result).toBe("unknown");finish();expect(writes).toBe(1);
  expect(await sender.send({user_id:30001},card,c.signal)).toBe("rejected");expect(writes).toBe(1);
});

test("normalized local events send music through the native share capability without fake message IDs and reject after close",async()=>{
  const {createIcqqNativeBridge}=await import("../lib/adapters/icqq-native-bridge.ts");
  const {createOneBotLocalSession}=await import("../lib/adapters/onebot.ts");
  const {OneBotGroups}=await import("../lib/adapters/onebot-groups.ts");
  for(const group of [true,false]){
    const shares:{peer:number;kind:string;content:IcqqMusicShare}[]=[];let allocated=0;let ordinary=0;
    const target=(peer:number,kind:string)=>({share:async(content:IcqqMusicShare)=>{shares.push({peer,kind,content});},sendMsg:async()=>{ordinary++;throw Error("ordinary send forbidden");}});
    const native={uin:10001,getFriendList:()=>new Map([[30001,{user_id:30001}]]),getGroupList:()=>new Map([[20001,{group_id:20001}]]),
      getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:(peer:number)=>target(peer,"private"),pickGroup:(peer:number)=>target(peer,"group")};
    const bridge=createIcqqNativeBridge(10001,native,()=>true,()=>++allocated);const c=new AbortController();
    let send:((value:MusicCard)=>Promise<"confirmed"|"rejected"|"unknown">)|undefined;const outcomes:string[]=[];
    const session=createOneBotLocalSession(10001,async event=>{
      if(event.post_type!=="message")return;
      send=event.sendMusicCard;expect(send).toBeFunction();outcomes.push(await send!(card));
    },{signal:c.signal,groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],prewarmGroupMembers:false,
      execute:bridge.execute,sendMusicCard:bridge.sendMusicCard});
    try{
      const frame=bridge.incoming({message_type:group?"group":"private",sub_type:group?"normal":"friend",group_id:group?20001:undefined,user_id:30001,
        message_id:"incoming-music",message:[{type:"text",text:"music"}],sender:{user_id:30001}});
      expect(frame).toBeDefined();await session.receive(frame);
      expect(outcomes).toEqual(["confirmed"]);expect(ordinary).toBe(0);expect(allocated).toBe(1);
      expect(shares).toEqual([{peer:group?20001:30001,kind:group?"group":"private",content:{url:card.url,title:card.title,summary:card.singer,
        content:card.content,image:card.image,audio:card.audio,config:{appid:100497308}}}]);
      c.abort();expect(await send!(card)).toBe("rejected");expect(shares).toHaveLength(1);expect(allocated).toBe(1);
    }finally{c.abort();session.close();}
  }
});

test("network JSON cannot supply the trusted local music callback and keeps the ordinary OneBot music path",async()=>{
  const {createOneBotTransport}=await import("../lib/adapters/onebot.ts");
  const {OneBotGroups}=await import("../lib/adapters/onebot-groups.ts");
  const {OneBotCalls}=await import("../lib/adapters/onebot-calls.ts");
  const {OneBotMutes}=await import("../lib/adapters/onebot-mutes.ts");
  const calls=new OneBotCalls(),frames:{action:string;params:Record<string,unknown>;echo?:unknown}[]=[];let dispatched=0;
  const transport=createOneBotTransport(async event=>{
    if(event.post_type!=="message")return;
    dispatched++;expect(await event.sendMusicCard?.(card)).toBe("confirmed");
  },{hostname:"127.0.0.1",port:0,auth:new Headers(),groups:new OneBotGroups(),isMaster:()=>false,masterIds:()=>[],prewarmGroupMembers:false});
  const wire={data:{calls,mutes:new OneBotMutes(),botId:10001,attachmentSession:new AbortController()},readyState:WebSocket.OPEN,
    send(raw:string){const frame=JSON.parse(raw);frames.push(frame);
      queueMicrotask(()=>calls.receive({echo:frame.echo,status:"ok",retcode:0,data:frame.action==="get_login_info"?{user_id:10001}:{message_id:444}}));return 1;}};
  transport.open(wire);
  try{
    await transport.message(wire,JSON.stringify({post_type:"message",message_type:"private",sub_type:"friend",self_id:10001,user_id:30001,message_id:1,
      message:[{type:"text",data:{text:"music"}}],sendMusicCard:"forged-local-hook",localCapabilities:{sendMusicCard:true},connection:{sendMusicCard:"forged"}}));
    expect(dispatched).toBe(1);const sends=frames.filter(frame=>frame.action==="send_msg");expect(sends).toHaveLength(1);
    expect(sends[0]!.params).toMatchObject({message_type:"private",user_id:30001,message:[{type:"music",data:{type:"qq",audio:card.audio}}]});
  }finally{transport.close(wire);calls.close();}
});
