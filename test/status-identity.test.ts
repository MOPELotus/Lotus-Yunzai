import { expect, test } from "bun:test";
import { createRuntimeStatus } from "../lib/runtime-status.ts";
import { statusLabels } from "../lib/status-identity.ts";
import { createIcqqNativeBridge, type IcqqNativeBridgeClient } from "../lib/adapters/icqq-native-bridge.ts";
import { createOneBotLocalSession } from "../lib/adapters/onebot.ts";
import { OneBotGroups } from "../lib/adapters/onebot-groups.ts";

test("状态卡分开显示实现与客户端版本，不把协议版本当成 QQ 版本", () => {
  expect(statusLabels({ app_name: "NapCat.Onebot", app_version: "4.9.2", protocol_version: "v11" }))
    .toEqual({ implementation: "NapCat 4.9.2", client: undefined });
  expect(statusLabels({ impl_name: "Lagrange", impl_version: "1.0", im_name: "LinuxQQ", im_version: "3.2.1" }))
    .toEqual({ implementation: "Lagrange 1.0", client: "LinuxQQ 3.2.1" });
  expect(statusLabels({ app_name: "NapCat.Onebot", qq_version: "9.9.18" }).client).toBe("QQ 9.9.18");
});

test("本地 ICQQ 经过 OneBot 桥后仍显示本账号昵称、头像、实际设备和 QQ 版本", async () => {
  const native = { uin: 10001, nickname: "清风", apk: { display: "aPad", ver: "9.5.0" } } as unknown as IcqqNativeBridgeClient;
  const bridge = createIcqqNativeBridge(10001, native, () => true);
  const groups = new OneBotGroups();
  const controller = new AbortController();
  const session = createOneBotLocalSession(10001, async () => {}, {
    signal: controller.signal, groups, isMaster: () => false, masterIds: () => [], execute: bridge.execute,
  });
  try {
    const avatar = Buffer.from([1, 2, 3]);
    const status = createRuntimeStatus({
      accounts: () => groups.onlineAccounts().map(a => ({ ...a, adapter: "onebot", ...groups.statusProfile(a.id) })),
      countImages: false, loadedNames: () => [], readCounts: async () => ({ send: "1", receive: "2" }),
      readAvatar: async id => id === native.uin ? avatar : undefined,
    });
    const result = await status({ message_type: "private", self_id: 10001, user_id: 42, isMaster: false, runtimeStatusScope: "onebot" }, false);
    expect(result?.accounts[0]).toMatchObject({ name: "清风", avatar, client: "aPad 9.5.0" });
    expect(result?.accounts[0]?.implementation).toMatch(/^ICQQ(?: |$)/u);
  } finally { controller.abort(); }
  expect(session.signal.aborted).toBe(true);
});

test("同号多协议只查当前连接，头像请求失败也保留昵称和客户端信息", async () => {
  const calls: string[] = [];
  const status = createRuntimeStatus({
    accounts: () => (["onebot", "milky"] as const).map(adapter => ({
      id: 99, adapter, seconds: 2,
      async profile() {
        calls.push(adapter);
        return { nickname: "小荷", info: { impl_name: "Lagrange", im_name: "LinuxQQ", im_version: "3.2.1" } };
      },
    })),
    countImages: false, loadedNames: () => [], readCounts: async () => ({ send: "1", receive: "2" }),
    readAvatar: async () => { throw new Error("offline"); },
  });
  const result = await status({ message_type: "private", self_id: 99, user_id: 42, isMaster: false, runtimeStatusScope: "milky" }, false);
  expect(calls).toEqual(["milky"]);
  expect(result?.accounts).toEqual([{ adapter: "milky", seconds: 2, name: "小荷", implementation: "Lagrange", client: "LinuxQQ 3.2.1" }]);
});
