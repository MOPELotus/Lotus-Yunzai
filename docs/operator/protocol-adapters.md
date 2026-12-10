# 可选协议适配器

QQBot 和 ICQQ 位于 `adapters/qqbot`、`adapters/icqq`，由独立子仓维护。默认初始化不安装这些适配器的依赖，也不启用账号；选装和启用是两个步骤。

## 初始化与迁移

在主仓执行：

```bash
bun run init --adapter=qqbot
bun run init --adapter=icqq
# 同时选装
bun run init --adapter=qqbot --adapter=icqq
```

迁移旧 TRSS 时，在既有迁移命令后增加同样的 `--adapter=qqbot` 或 `--adapter=icqq`。只替换明确选中的协议插件：旧插件进入备份，凭据转换到私有配置，源目录保持原样；依赖安装失败则不发布迁移结果。旧 ICQQ 配置里的 QQ 客户端版本和签名地址会保留，它们与 npm SDK 版本不同。

ICQQ 固定依赖 `@icqqjs/icqq@1.13.8`，由 GitHub Packages 检查访问权限。使用具备包访问权的账号及含 `read:packages` 权限的 PAT classic，配置用户级 `.npmrc`，或通过环境变量 `ICQQ_GITHUB_TOKEN` 提供令牌。不要将真实令牌放入项目文件、Git 或命令历史。公开仓库不包含内部 SDK 的副本。依赖安装使用固定锁文件，并禁用安装脚本。

更新会保留已选装的依赖，不向候选代码传入下载令牌。依赖声明和锁文件不变时，会核对并复制现有依赖；依赖变化或缺失时明确阻止更新，需要先在有权限的环境安装对应新依赖，再进行更新，不能以停用协议的方式跳过。

## QQ 官方 Bot 与 QQ 频道

私有配置路径为 `config/optional-protocols/qqbot.yaml`：

```yaml
enable: true
instances:
  main:
    appId: "填写自己的 AppID"
    appSecret: "填写自己的 Secret"
    transport: webhook
    groupAndPrivate: true
    guild: public
    guildDirect: true
```

`transport` 支持 `ws` 和 `webhook`。按账号实际获批的事件及会话权限填写；不具备某项权限时应关闭对应选项。Webhook 地址为宿主公开 HTTPS 地址加 `/adapters/qqbot/main/webhook`，其中 `main` 是实例名。反向代理须保留原始请求体和签名请求头；回调由适配器校验 AppID、时间戳及 Ed25519 签名，不使用面板令牌代替平台签名。WebSocket 可用性取决于官方账号权限。

接入群聊、私聊、文字频道和频道私信。支持文字、提及及适用会话的 PNG/JPEG 图片发送；频道私信图片、音视频、文件、按钮及撤回目前不支持，返回明确的不支持结果。平台消息 ID 和 OpenID 保持原字符串，发送结果未知时不自动重发。

QQBot 当前接通帮助、公开攻略资料、天气、期望计算及部分通用公开工具。**QQBot 的游戏档案绑定尚未接入**：OpenID 不会自动关联普通 QQ 号，不读取同名 QQ 档案，也不继承其主人权限。需要档案的命令会说明限制。不能将本适配器描述为现有全部 QQ 业务已互通。

## ICQQ

私有配置路径为 `config/optional-protocols/icqq.yaml`：

```yaml
enable: true
instances:
  main:
    account: "123456"
    platform: 2
    signEndpoint: "http://127.0.0.1:8080"
    loginTimeoutMs: 300000
```

示例账号仅为占位。使用自己已获授权的签名服务；是否需要密码、QQ 客户端版本及其他登录验证由实际账号与 SDK 返回决定。`password`、`version` 可按需填写，不能提交到 Git。设备与登录数据按实例、账号保存在宿主 `data/icqq/` 下。相同 QQ 账号不允许同时被 ICQQ 与另一个现有 QQ 连接占用。

ICQQ 原生事件通过进程内的共同 QQ 标准化层接入宿主，不另开回环端口。真实 QQ 身份可使用现有 QQ 档案和权限。基础消息、列表、引用、媒体字节、合并转发及已映射管理动作可用；未映射动作明确拒绝，不伪造成功，不重试结果未知的写入。语音、视频、JSON/XML、文件元信息和同会话引用会归一化；文件的实际上传、下载，以及只有不透明媒体引用时的字节获取目前不支持。

登录需要验证时，在同机终端查看当前挑战：

```bash
bun run icqq:login --instance=main
# 扫码后，由操作者明确确认
bun run icqq:login --instance=main --action=confirmQrCode
# 需要短信时，由操作者明确触发
bun run icqq:login --instance=main --action=sendSmsCode
bun run icqq:login --instance=main --action=submitSmsCode
# 滑块结果
bun run icqq:login --instance=main --action=submitSlider
```

短信提交和滑块提交会读取隐藏输入的 JSON，也可用 `--input-file=/绝对路径/私有文件.json`，文件权限须为 `0600`。短信格式为 `{"code":"验证码"}`；滑块格式为 `{"ticket":"结果","randstr":"可选","sid":"可选"}`。这些内容不要写进命令参数或公开日志。遇到身份验证页面时按官方流程处理，不自动绕过。

本机工具默认访问 `http://127.0.0.1:2536`，自定义端口可加 `--url=http://127.0.0.1:端口`。工具只访问本机地址，使用私有挑战令牌；远程操作必须使用宿主已配置的管理鉴权。挑战替换、登录成功、取消及退出后，旧挑战不得继续提交。

## 验证范围

已覆盖离线 SDK 接口、模拟登录回调、REST／WebSocket／Webhook、宿主进程入站到出站、隔离身份、取消清理和迁移归档。**没有使用真实 QQ 或 QQBot 账号登录验收**。模拟通过不能证明某个账号具备平台权限、签名服务可用或能够通过平台验证；这些由实际登录决定。
