# 宿主协议参考来源

本表记录宿主新增协议桥接使用的外部资料。游戏与协议子仓各自的来源、许可和采用范围见对应子仓的 `SOURCES.md` 或 `SOURCES.json`。

| 来源 | 固定版本或引用 | 采用范围 |
| --- | --- | --- |
| ICQQ | `@icqqjs/icqq@1.13.8`，见 `adapters/icqq/SOURCES.md` | 通过获授权安装的内部 SDK 使用当前会话及网页票据；不公开分发 SDK、账号数据或凭据。 |
| QQBot / ICQQ 协议兼容 | TRSS 固定来源与采用边界见 `adapters/qqbot/SOURCES.md`、`adapters/icqq/SOURCES.md` | 宿主接入子仓的消息转换、SDK 扩展及事件；不复制游戏业务，不将模拟验证写为真实账号验收。 |
| OneBot 接入安全边界 | [TRSS `d5b6827d953e6ece3c6dfb03fc2ab2b329b31b82`](https://github.com/TimeRainStarSky/Yunzai/commit/d5b6827d953e6ece3c6dfb03fc2ab2b329b31b82)，GPL-3.0 | 仅参考无认证握手收窄至回环地址的安全策略，宿主独立实现；局域网连接使用已配置令牌，HTTP 公开路由仍独立鉴权。未复制上游实现代码。 |
| SILK 语音编码 | [silk-wasm](https://github.com/idranme/silk-wasm)，`3.7.1`，MIT | QQBot 使用本机 FFmpeg 输出的 PCM 编码为 SILK；不包含私有 ICQQ SDK。 |
| NapCatQQ | [9335843246e3b7a17944861f3ac8731a259732c2](https://github.com/NapNeko/NapCatQQ/tree/9335843246e3b7a17944861f3ac8731a259732c2/packages/napcat-core) | 仅参考 QQ 空间的 HTTP 路由、参数及响应事实；宿主独立实现，没有复制或改编其实现代码。源项目采用 Limited Redistribution License for NapCat，本项目不将其视为可自由复用的代码来源。 |
| SnowLuma | [6f6ce1144b](https://git.fragrance.moe/Momoko-Ayase/SnowLuma/commit/6f6ce1144b) | 仅参考图片群公告的上传与提交协议事实。 |
| undici 问题讨论 | [nodejs/undici#3624](https://github.com/nodejs/undici/issues/3624) | 参考上传接口对 multipart 结束边界的兼容要求。 |

QQ 空间与图片公告已通过独立桥接层的模拟测试；尚未进行真实账号发布、删除或登录验收。平台接口变化仍需按真实返回核对。

## 绝区零面板资料与图鉴状态

- 绝区零内置资源采用 [ZZZure/ZZZ-Plugin](https://github.com/ZZZure/ZZZ-Plugin/tree/a0adceb2f3b4ca988c469086c10af6a4d6064a8c) 的代理人、音擎、驱动盘和邦布映射，含 3.5 Beta 资料。兼容模板缺少全名时显示短名，字体路径指向本仓已有资源。逐文件来源见 [内置资源清单](resources/builtin/games/SOURCES.json)。上游代码采用 AGPL-3.0，游戏素材版权归原权利方。
- 图鉴状态参考 [AxiuCN/Atlas-Plugin](https://github.com/AxiuCN/Atlas-Plugin/commit/e2bda7853aaf29d01d47abe8cf109e103592b672)（GPL-3.0）的权限设计，由[图鉴模块](plugins/atlas/SOURCES.md)独立实现。
