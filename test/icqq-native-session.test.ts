import { test, expect } from "bun:test";
import { createOneBotLocalSession } from "../lib/adapters/onebot.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";

function fixture() {
  const controller = new AbortController();
  const groups = new OneBotGroups();
  const actions: string[] = [];
  const session = createOneBotLocalSession(10001, async event => {
    if (event.post_type === "message" && event.msg === "#帮助") await event.reply("https://www.lotusshared.cn/yunzai/");
  }, {
    signal: controller.signal, groups, isMaster: () => false, masterIds: () => [],
    execute: async (action) => {
      actions.push(action);
      if (action === "get_login_info") return { status: "ok", data: { user_id: 10001, nickname: "fixture" } };
      if (action === "send_msg") return { status: "ok", data: { message_id: 2 } };
      return { status: "failed", retcode: 1404 };
    },
  });
  return { controller, groups, actions, session };
}

test("local SDK QQ session dispatches and replies without opening any listener", async () => {
  const f = fixture();
  try {
    await f.session.receive({ post_type: "message", message_type: "private", sub_type: "friend", self_id: 10001,
      user_id: 10002, message_id: 1, message: [{ type: "text", data: { text: "#帮助" } }], sender: { user_id: 10002 } });
    expect(f.groups.onlineBots()).toEqual([10001]);
    expect(f.actions).toContain("send_msg");
    await f.session.receive({ post_type: "message", message_type: "private", sub_type: "friend", self_id: 10003,
      user_id: 10002, message_id: 2, message: [{ type: "text", data: { text: "#帮助" } }] });
    expect(f.actions.filter(action => action === "send_msg")).toHaveLength(1);
  } finally { f.controller.abort(); }
  expect(f.groups.onlineBots()).toEqual([]);
  expect(f.session.signal.aborted).toBe(true);
});

test("local session refuses overlapping ownership and ignores events after close", async () => {
  const f = fixture();
  try {
    expect(() => createOneBotLocalSession(10001, async () => {}, {
      signal: f.controller.signal, groups: f.groups, isMaster: () => false, masterIds: () => [],
      execute: async () => ({ status: "failed", retcode: 1404 }),
    })).toThrow("local-qq-account-unavailable");
    f.session.close();
    await f.session.receive({ post_type: "message", message_type: "private", self_id: 10001, user_id: 10002,
      message_id: 3, message: [{ type: "text", data: { text: "#帮助" } }] });
    expect(f.actions.filter(action => action === "send_msg")).toHaveLength(0);
  } finally { f.controller.abort(); }
});

test("ICQQ native SDK message runs through QQ host normalization and real reply mapping", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const sent: unknown[] = [];
  const native = {
    uin: 20001, nickname: "fixture", getFriendList: () => new Map([[20002, { user_id: 20002 }]]),
    getGroupList: () => new Map(), getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}),
    pickFriend: () => ({ sendMsg: async (parts: unknown[]) => { sent.push(parts); return { message_id: "opaque-sent-id" }; } }),
    pickGroup: () => ({ sendMsg: async () => { throw new Error("unexpected-group-write"); } }),
  };
  const controller = new AbortController();
  const bridge = createIcqqNativeBridge(20001, native, () => true);
  const session = createOneBotLocalSession(20001, async event => {
    if (event.post_type === "message") {
      expect(event.user_id).toBe(20002);
      expect(event.boundAccount).toBe(true);
      expect(event.isMaster).toBe(false);
      await event.reply("help-result");
    }
  }, { signal: controller.signal, groups: new OneBotGroups(), isMaster: () => false, masterIds: () => [], execute: bridge.execute });
  try {
    const frame = bridge.incoming({ message_type: "private", sub_type: "friend", user_id: 20002,
      message_id: "opaque-incoming-id", message: [{ type: "text", data: { text: "#帮助" } }], sender: { user_id: 20002 } });
    expect(frame).toBeDefined();
    await session.receive(frame);
    await Bun.sleep(0);
    expect(sent).toEqual([[{ type: "text", text: "help-result" }]]);
    expect(await bridge.execute("set_group_admin", { group_id: 1, user_id: 2, enable: true }, controller.signal))
      .toEqual({ status: "failed", retcode: 1404 });
    expect(bridge.incoming({ ...frame, self_id: 999 })).toBeUndefined();
    controller.abort();
    expect(await bridge.execute("send_msg", { message_type: "private", user_id: 20002,
      message: [{ type: "text", data: { text: "must-not-send" } }] }, controller.signal))
      .toEqual({ status: "failed", retcode: 1500 });
    expect(sent).toHaveLength(1);
  } finally { controller.abort(); }
});

test("native SDK formats, roster, moderation and forward use explicit methods and reject paths", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const writes: unknown[] = [], forwards: unknown[] = [];
  const target = { sendMsg: async (parts: unknown[]) => { writes.push(parts); return {message_id: `out-${writes.length}`}; },
    makeForwardMsg: async (nodes: unknown[]) => { forwards.push(nodes); return {type: "json", data: "forward"}; } };
  const native = { uin: 20001, getFriendList: () => new Map(), getGroupList: () => new Map(),
    getGroupInfo: async () => ({}), getGroupMemberInfo: async () => ({}),
    getGroupMemberList: async () => new Map([[1, {user_id: 1}]]),
    setGroupBan: async (group: number, user: number, duration: number) => { writes.push([group,user,duration]); return true; },
    pickFriend: () => target, pickGroup: () => target };
  const bridge = createIcqqNativeBridge(20001, native, () => true);
  const signal = new AbortController().signal;
  for (const type of ["image", "record", "video"]) {
    expect((await bridge.execute("send_msg", {message_type: "group", group_id: 12,
      message: [{type, data: {file: "base64://AQID"}}]}, signal)).status).toBe("ok");
  }
  expect((await bridge.execute("send_msg", {message_type: "group", group_id: 12,
    message: [{type: "face", data: {id: "123"}}]}, signal)).status).toBe("ok");
  expect((await bridge.execute("send_group_forward_msg", {group_id: 12, messages: [{type:"node", data:{user_id:20002,nickname:"fixture",content:[{type:"text",data:{text:"forward"}}]}}]}, signal)).status).toBe("ok");
  expect(forwards).toHaveLength(1);
  for (const part of [{type:"json",data:{data:'{"app":"fixture"}'}},{type:"xml",data:{data:"<msg>fixture</msg>"}}]) {
    expect((await bridge.execute("send_msg",{message_type:"group",group_id:12,message:[part]},signal)).status).toBe("ok");
  }
  expect((await bridge.execute("get_group_member_list", {group_id: 12}, signal))).toEqual({status:"ok",data:[{user_id:1}]});
  expect((await bridge.execute("set_group_ban", {group_id: 12,user_id: 13,duration: 60}, signal)).status).toBe("ok");
  expect((await bridge.execute("send_msg", {message_type: "group", group_id: 12,
    message: [{type:"image",data:{file:"file:///private/secret"}}]}, signal)).status).toBe("failed");
  expect(writes).toHaveLength(8);
});

test("native request approvals require observed account-bound flags and never replay uncertain writes", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const approvals: unknown[] = [];
  const native = { uin:20001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),
    pickFriend:()=>({sendMsg:async()=>({})}),pickGroup:()=>({sendMsg:async()=>({})}),
    setFriendAddRequest:async (...args:unknown[])=>{approvals.push(args);return true;},
    setGroupAddRequest:async (...args:unknown[])=>{approvals.push(args);throw new Error("uncertain");} };
  const bridge=createIcqqNativeBridge(20001,native,()=>true), signal=new AbortController().signal;
  const friend = bridge.incoming({post_type:"request",request_type:"friend",sub_type:"add",user_id:20002,flag:"friend-test",comment:"hello"})!;
  expect(friend).toMatchObject({post_type:"request",self_id:20001});
  expect(String(friend.flag)).toMatch(/^[1-9]\d*$/u);
  expect((await bridge.execute("set_friend_add_request",{flag:friend.flag,approve:true,remark:"fixture"},signal)).status).toBe("ok");
  expect((await bridge.execute("set_friend_add_request",{flag:friend.flag,approve:true},signal)).status).toBe("failed");
  expect((await bridge.execute("set_friend_add_request",{flag:"unseen",approve:true},signal)).status).toBe("failed");
  const group = bridge.incoming({post_type:"request",request_type:"group",sub_type:"invite",group_id:12,user_id:20002,flag:"group-test"})!;
  expect(group).toMatchObject({request_type:"group",sub_type:"invite"});
  expect((await bridge.execute("set_group_add_request",{flag:group.flag,sub_type:"invite",approve:true},signal)).status).toBe("unknown");
  expect((await bridge.execute("set_group_add_request",{flag:group.flag,sub_type:"invite",approve:true},signal)).status).toBe("failed");
  expect(approvals).toEqual([["friend-test",true,"fixture",false],["group-test",true,"",false]]);
  expect(bridge.incoming({post_type:"notice",notice_type:"group",sub_type:"admin",group_id:12,user_id:20002,set:true})).toMatchObject({notice_type:"group_admin",sub_type:"set"});
  expect(bridge.incoming({post_type:"notice",notice_type:"group",sub_type:"ban",group_id:12,user_id:20002,operator_id:20003,duration:60})).toMatchObject({notice_type:"group_ban",sub_type:"ban",duration:60});
  const original=bridge.incoming({message_type:"group",group_id:12,user_id:20002,message_id:"recall-test",message:[{type:"text",text:"fixture"}]});
  expect(bridge.incoming({post_type:"notice",notice_type:"group",sub_type:"recall",group_id:12,user_id:20002,operator_id:20003,message_id:"recall-test"})).toMatchObject({notice_type:"group_recall",message_id:original?.message_id});
  expect(bridge.incoming({post_type:"request",self_id:999,request_type:"friend",sub_type:"add",user_id:20002,flag:"other"})).toBeUndefined();
});

test("native fundamental inbound formats preserve typed payloads and discard local paths and callables", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const native={uin:20001,getFriendList:()=>new Map(),getGroupList:()=>new Map(),getGroupInfo:async()=>({}),getGroupMemberInfo:async()=>({}),pickFriend:()=>({sendMsg:async()=>({})}),pickGroup:()=>({sendMsg:async()=>({})})};
  const bridge=createIcqqNativeBridge(20001,native,()=>true);
  const base={message_type:"group",group_id:12,user_id:20002};
  const source=bridge.incoming({...base,message_id:"format-source",message:[{type:"text",text:"quoted"}],seq:1,rand:2,time:3});
  const frame=bridge.incoming({...base,message_id:"format-message",message:[
    {type:"record",file:"protobuf://AQID",url:"https://grouptalk.c2c.qq.com/voice",size:3,seconds:2},
    {type:"video",file:"protobuf://AQID",name:"clip.mp4",size:3},
    {type:"json",data:{app:"fixture",meta:{detail:{url:"https://example.com"}}}},
    {type:"xml",data:"<msg><title>fixture</title></msg>",id:60},
    {type:"file",file:"ignored-local-reference",fid:"valid-file-id",name:"sample.txt",size:10},
    {type:"reply",id:"format-source"},
    {type:"image",file:"file:///private/credential"},
    {type:"record",file:"/private/credential"},
    {type:"video",file:"C:\\private\\credential"},
    {type:"file",file:"/private/credential",name:"secret.txt",size:10},
    {type:"json",data:{danger:()=>"must-not-copy"}},
  ]});
  expect(frame).toBeDefined();
  const parts=frame!.message as {type:string;data:Record<string,unknown>}[];
  expect(parts.map(part=>part.type)).toEqual(["record","video","json","xml","file","reply"]);
  expect(parts[0]!.data.url).toBe("https://grouptalk.c2c.qq.com/voice");
  expect(parts[1]!.data.file).toMatch(/^icqqmedia_[a-f0-9]{32}$/u);
  expect(parts[2]!.data.data).toBe('{"app":"fixture","meta":{"detail":{"url":"https://example.com"}}}');
  expect(parts[3]!.data.data).toBe("<msg><title>fixture</title></msg>");
  expect(parts[4]!.data).toEqual({file:"sample.txt",file_id:expect.stringMatching(/^icqqfile_[a-f0-9]{32}$/u),file_size:10});
  expect(parts[5]!.data.id).toBe(String(source!.message_id));
  expect(JSON.stringify(frame)).not.toContain("credential");
  const cross=bridge.incoming({...base,group_id:13,message_id:"other-group",message:[{type:"reply",id:"format-source"}]});
  expect(cross).toBeUndefined();
  const invoke=()=>{throw new Error("must-not-invoke-getter");};
  const data=Object.defineProperty({},"getter",{enumerable:true,get:invoke});
  expect(bridge.incoming({...base,message_id:"bad-json",message:[{type:"json",data}]})).toBeUndefined();
});

test("native forwards preserve mentions, JSON and XML through the same payload restrictions as ordinary messages", async () => {
  const { createIcqqNativeBridge } = await import("../lib/adapters/icqq-native-bridge.ts");
  const nodes: unknown[] = []; let sends = 0;
  const target = { makeForwardMsg: async (value: unknown[]) => { nodes.push(...value); return { type: "json", data: "forward" }; },
    sendMsg: async () => { sends++; return { message_id: "forwarded" }; } };
  const native = { uin: 10001, getFriendList: () => new Map(), getGroupList: () => new Map(), getGroupInfo: async () => ({}),
    getGroupMemberInfo: async () => ({}), pickFriend: () => target, pickGroup: () => target };
  const bridge = createIcqqNativeBridge(10001, native, () => true), signal = new AbortController().signal;
  const params = { group_id: 10002, messages: [{ type: "node", data: { user_id: 10003, nickname: "fixture", content: [
    { type: "at", data: { qq: "10004" } }, { type: "json", data: { data: '{"app":"fixture","meta":{"n":1}}' } },
    { type: "xml", data: { data: '<msg>fixture</msg>', id: "35" } },
  ] } }] };
  expect((await bridge.execute("send_group_forward_msg", params, signal)).status).toBe("ok");
  expect(nodes).toEqual([{ user_id: 10003, nickname: "fixture", message: [ { type: "at", qq: 10004 },
    { type: "json", data: { app: "fixture", meta: { n: 1 } } }, { type: "xml", data: "<msg>fixture</msg>", id: 35 } ] }]);
  params.messages[0]!.data.content = [{ type: "json", data: { data: "invalid-json" } }];
  expect((await bridge.execute("send_group_forward_msg", params, signal)).status).toBe("failed");
  expect(sends).toBe(1);
});
