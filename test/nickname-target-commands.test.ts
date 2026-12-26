import { expect, test } from "bun:test";
import { createNicknameTargetCommands, isNicknamePanelQuery, splitNicknameQuery } from "../lib/nickname-target-commands.ts";
import { panelQueryUser } from "../lib/panel-query-target.ts";
import type { MessageEvent } from "../lib/messages.ts";
import { normalizeGameCommand } from "../lib/command-prefix.ts";
import { matchGenshinPanel } from "../plugins/genshin/panel/model.ts";
import { parsePanelCommand } from "../plugins/starrail/panel-model.ts";
import { zzzPanelCommand } from "../plugins/zzz/panel-command.ts";

function event(msg: string, extra: Partial<MessageEvent> = {}): MessageEvent {
  return { msg, raw_message: msg, message: [{ type: "text", text: msg }], post_type: "message", message_type: "group",
    isGroup: true, isPrivate: false, isMaster: false, self_id: 99, group_id: 100, user_id: 42,
    listCurrentGroupMembers: async () => [{ id: 43, name: "小荷" }], reply: async () => true, ...extra };
}

test("nickname suffix parsing preserves Planet and scopes target rewriting to read-only panel commands", () => {
  for (const input of ["#纳西妲面板 &小荷", "*面板@小荷", "%面板 2 &小荷", "#星铁面板列表 @小荷"]) {
    const query = splitNicknameQuery(input)!;
    expect(query.name).toBe("小荷");
    expect(isNicknamePanelQuery(query.command)).toBe(true);
  }
  for (const input of ["&面板", "#更新面板", "#删除面板", "#登录", "#兑换 CODE", "#设置面板", "#星布谷地面板"]) {
    expect(isNicknamePanelQuery(input)).toBe(false);
  }
  expect(splitNicknameQuery("&小荷")).toBeUndefined();
});

const maintenanceQueries = ["#重载面板", "#加载面板", "#重新加载面板", "#修改面板", "#保存面板",
  "#更新面板", "#面板更新", "#导出面板", "#删除面板", "#删除全部面板", "#清理面板",
  "*展板更新面板", "*展板全部面板更新", "*备用更新全部面板", "*重载面板", "*强制导出面板",
  "%展柜更新面板", "%展板更新面板", "%刷新展柜面板", "%星见雅更新面板", "%保存面板",
  "#星铁展板更新面板", "#绝区零展柜更新面板", "#胡桃面板换香菱花"];

test("nickname queries use verified per-game read commands rather than a generic panel suffix", () => {
  const verified = [
    ["#面板", "list"], ["#面板列表2", "list"], ["#角色面板", "list"], ["#面板角色列表", "list"],
    ["#纳西妲面板 档案2", "detail"], ["#练度统计 档案2", "statistics"], ["#面板练度统计2", "statistics"], ["#天赋统计", "statistics"],
    ["*面板", "list"], ["*面板列表2", "list"], ["*角色面板", "list"], ["#星铁黄泉面板2", "detail"],
    ["*练度统计2", "practice"], ["#星铁面板练度统计 档案2", "practice"],
    ["%面板", "list"], ["%面板列表2", "list"], ["#绝区零星见雅面板2", "detail"],
    ["%练度", "proficiency"], ["%练度统计2", "proficiency"], ["%展柜练度", "proficiency"], ["%展柜练度统计2", "proficiency"],
  ] as const;
  for (const [input, expected] of verified) {
    expect(isNicknamePanelQuery(input)).toBe(true);
    const normalized = normalizeGameCommand(event(input));
    const parsed = normalized.game === "sr" ? parsePanelCommand(normalized.msg)
      : normalized.game === "zzz" ? zzzPanelCommand(normalized.msg) : matchGenshinPanel(normalized.msg);
    expect(parsed && ("type" in parsed ? parsed.type : parsed.kind)).toBe(expected);
  }
  for (const input of [...maintenanceQueries, "#面板统计", "*面板统计", "%面板统计", "#练度", "*练度", "*天赋统计", "%天赋统计",
    "#纳西妲伤害", "*黄泉详情", "%星见雅武器", "#面板256", "#100000001纳西妲面板", "*面板 档案2"]) {
    expect(isNicknamePanelQuery(input)).toBe(false);
  }
});

test("maintenance suffixes never read members or become a stripped executable command", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  let reads = 0, permissions = 0;
  const listCurrentGroupMembers = async () => { reads++; return [{ id: 43, name: "小荷" }]; };
  try {
    for (const input of maintenanceQueries) {
      const source = event(`${input} &小荷`, { listCurrentGroupMembers });
      expect(await commands.prepare(source, source.msg, connection.signal, () => { permissions++; return true; }))
        .toEqual({ kind: "unmatched" });
      expect(source.msg).toBe(`${input} &小荷`);
      expect(panelQueryUser(source)).toBe(42);
    }
    expect(reads).toBe(0);
    expect(permissions).toBe(0);
  } finally { commands.dispose(); root.abort(); }
});

test("unique nickname becomes a structured at for existing query logic while preserving the actual caller", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  const source = event("#纳西妲面板&小荷");
  try {
    const result = await commands.prepare(source, source.msg, connection.signal);
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.command).toBe("#纳西妲面板");
    expect(result.event.user_id).toBe(42);
    expect(result.event.group_id).toBe(100);
    expect(result.event.isMaster).toBe(false);
    expect(panelQueryUser(result.event)).toBe(43);
    expect(source.msg).toBe("#纳西妲面板&小荷");
    expect(panelQueryUser(source)).toBe(42);
  } finally { commands.dispose(); root.abort(); }
});

test("default self, genuine at and write commands retain their existing route without listing members", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  let reads = 0;
  const listCurrentGroupMembers = async () => { reads++; return [{ id: 43, name: "小荷" }]; };
  try {
    const own = event("#面板", { listCurrentGroupMembers });
    const realAt = event("#面板", { listCurrentGroupMembers, message: [{ type: "at", qq: 43 }] });
    for (const source of [own, realAt, event("#更新面板 &小荷", { listCurrentGroupMembers }), event("&面板 &小荷", { listCurrentGroupMembers })]) {
      expect(await commands.prepare(source, source.msg, connection.signal)).toEqual({ kind: "unmatched" });
    }
    expect(panelQueryUser(own)).toBe(42);
    expect(panelQueryUser(realAt)).toBe(43);
    expect(reads).toBe(0);
    const mixed = event("#面板 &小荷", { listCurrentGroupMembers, message: [{ type: "at", qq: 44 }] });
    expect((await commands.prepare(mixed, mixed.msg, connection.signal)).kind).toBe("reply");
    expect(reads).toBe(0);
  } finally { commands.dispose(); root.abort(); }
});

test("unsupported protocol and private contexts do not construct QQ member targets", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  let reads = 0;
  const listCurrentGroupMembers = async () => { reads++; return [{ id: 43, name: "小荷" }]; };
  const protocolMessage: NonNullable<MessageEvent["protocolMessage"]> = { actor: "actor", messageId: "m",
    scope: { adapter: "telegram", instance: "fixture", account: "bot" }, conversation: { kind: "group", id: "g" }, parts: [] };
  try {
    for (const source of [event("#面板 &小荷", { protocolMessage, listCurrentGroupMembers }),
      event("#面板 &小荷", { message_type: "private", listCurrentGroupMembers }), event("#面板 &小荷", { isDelegated: true, listCurrentGroupMembers })]) {
      expect((await commands.prepare(source, source.msg, connection.signal)).kind).toBe("reply");
    }
    expect(reads).toBe(0);
    expect(await commands.prepare(event("#面板", { protocolMessage }), "#面板", connection.signal)).toEqual({ kind: "unmatched" });
  } finally { commands.dispose(); root.abort(); }
});

test("continuations resume only the saved query for the same actor and live connection", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  const listCurrentGroupMembers = async () => [{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }];
  try {
    const source = event("%面板 &小荷", { listCurrentGroupMembers });
    expect((await commands.prepare(source, source.msg, connection.signal)).kind).toBe("reply");
    expect(commands.acceptsContinuation("#选择查询成员 2")).toBe(true);
    expect((await commands.prepare(event("#选择查询成员 2", { user_id: 41, listCurrentGroupMembers }), undefined, connection.signal)).kind).toBe("reply");
    const resolved = await commands.prepare(event("#选择查询成员 2", { listCurrentGroupMembers }), undefined, connection.signal);
    expect(resolved.kind).toBe("resolved");
    if (resolved.kind === "resolved") {
      expect(resolved.command).toBe("%面板");
      expect(panelQueryUser(resolved.event)).toBe(44);
      expect(resolved.event.user_id).toBe(42);
    }
  } finally { commands.dispose(); root.abort(); }
});

test("initial queries and saved continuations check current module access before listing members", async () => {
  const root = new AbortController(), connection = new AbortController();
  const commands = createNicknameTargetCommands({ signal: root.signal });
  let reads = 0;
  const listCurrentGroupMembers = async () => { reads++; return [{ id: 43, name: "小荷" }, { id: 44, name: "小荷" }]; };
  const allowed: string[] = [];
  const deny = (command: string) => { allowed.push(command); return false; };
  try {
    const source = event("*面板 &小荷", { listCurrentGroupMembers });
    expect(await commands.prepare(source, source.msg, connection.signal, deny)).toEqual({ kind: "aborted" });
    expect(allowed).toEqual(["*面板"]);
    expect(reads).toBe(0);
    expect((await commands.prepare(source, source.msg, connection.signal, () => true)).kind).toBe("reply");
    expect(reads).toBe(1);
    const choice = event("#选择查询成员 2", { listCurrentGroupMembers });
    expect(await commands.prepare(choice, choice.msg, connection.signal, deny)).toEqual({ kind: "aborted" });
    expect(allowed).toEqual(["*面板", "*面板"]);
    expect(reads).toBe(1);
    expect((await commands.prepare(choice, choice.msg, connection.signal, () => true)).kind).toBe("reply");
    expect(reads).toBe(1);
    await commands.prepare(source, source.msg, connection.signal);
    expect(reads).toBe(2);
    expect(await commands.prepare(source, source.msg, connection.signal, deny)).toEqual({ kind: "aborted" });
    expect((await commands.prepare(choice, choice.msg, connection.signal, () => true)).kind).toBe("reply");
    expect(reads).toBe(2);
  } finally { commands.dispose(); root.abort(); }
});
