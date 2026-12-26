# 宿主协议参考来源

本表记录宿主新增协议桥接使用的外部资料。游戏与协议子仓各自的来源、许可和采用范围见对应子仓的 `SOURCES.md` 或 `SOURCES.json`。

| 来源 | 固定版本或引用 | 采用范围 |
| --- | --- | --- |
| ICQQ | `@icqqjs/icqq@1.14.0`，见 `adapters/icqq/SOURCES.md` | 通过获授权安装的内部 SDK 使用当前会话及网页票据；不公开分发 SDK、账号数据或凭据。 |
| [腾讯 QQ 登录验证页](https://ti.qq.com/safe/tools/captcha/sms-verify-login) | 页面 HTML SHA-256 `cf483e3d97c691b4e4df610991b7070d13e4c6b7b0ad820fe391c57e6dbf4143` | 仅参考官方页面的交互、TencentCaptcha 初始化参数和回调格式。项目独立接入官方组件，运行时加载 [TCaptcha.js](https://captcha.gtimg.com/TCaptcha.js)（[备用地址](https://ssl.captcha.qq.com/TCaptcha.js)），不复制或分发腾讯脚本。 |
| QQBot / ICQQ 协议兼容 | TRSS 固定来源与采用边界见 `adapters/qqbot/SOURCES.md`、`adapters/icqq/SOURCES.md` | 宿主接入子仓的消息转换、SDK 扩展及事件；不复制游戏业务，不将模拟验证写为真实账号验收。 |
| OneBot 接入安全边界 | [TRSS `d5b6827d953e6ece3c6dfb03fc2ab2b329b31b82`](https://github.com/TimeRainStarSky/Yunzai/commit/d5b6827d953e6ece3c6dfb03fc2ab2b329b31b82)，GPL-3.0 | 仅参考无认证握手收窄至回环地址的安全策略，宿主独立实现；局域网连接使用已配置令牌，HTTP 公开路由仍独立鉴权。未复制上游实现代码。 |
| 安装命令大小写兼容（`-plugin`后缀任意ASCII大小写剥离、已批准目录名录/别名查找不区分大小写） | [TimeRainStarSky/Yunzai@20d20a2](https://github.com/TimeRainStarSky/Yunzai/commit/20d20a2a4e3a3e9f5b8acad7dad5d1bc091860b9)（GPL-3.0，复核头 `0e1fa4b31cd63de7c297a9c78ab3002c55f8ee21`） | 独立Bun实现，保留实际目录大小写与既有权限检查，不自动批准或安装陌生插件；TRSS状态认证/文件命名改动不移植（本地/status鉴权按配置，公开文件以随机令牌隔离，下载名独立清洗，非同一机制） |
| SILK 语音编码 | [silk-wasm](https://github.com/idranme/silk-wasm)，`3.7.1`，MIT | QQBot 使用本机 FFmpeg 输出的 PCM 编码为 SILK；不包含私有 ICQQ SDK。 |
| NapCatQQ | [9335843246e3b7a17944861f3ac8731a259732c2](https://github.com/NapNeko/NapCatQQ/tree/9335843246e3b7a17944861f3ac8731a259732c2/packages/napcat-core) | 仅参考 QQ 空间的 HTTP 路由、参数及响应事实；宿主独立实现，没有复制或改编其实现代码。源项目采用 Limited Redistribution License for NapCat，本项目不将其视为可自由复用的代码来源。 |
| SnowLuma | [6f6ce1144b](https://git.fragrance.moe/Momoko-Ayase/SnowLuma/commit/6f6ce1144b) | 仅参考图片群公告的上传与提交协议事实。 |
| undici 问题讨论 | [nodejs/undici#3624](https://github.com/nodejs/undici/issues/3624) | 参考上传接口对 multipart 结束边界的兼容要求。 |

QQ 空间与图片公告已通过独立桥接层的模拟测试；尚未进行真实账号发布、删除或登录验收。平台接口变化仍需按真实返回核对。

## 绝区零面板资料与图鉴状态

- 绝区零内置资源采用 [ZZZure/ZZZ-Plugin](https://github.com/ZZZure/ZZZ-Plugin/tree/a0adceb2f3b4ca988c469086c10af6a4d6064a8c) 的代理人、音擎、驱动盘和邦布映射，含 3.5 Beta 资料。兼容模板缺少全名时显示短名，字体路径指向本仓已有资源。逐文件来源见 [内置资源清单](resources/builtin/games/SOURCES.json)。上游代码采用 AGPL-3.0，游戏素材版权归原权利方。
- 图鉴状态参考 [AxiuCN/Atlas-Plugin](https://github.com/AxiuCN/Atlas-Plugin/commit/e2bda7853aaf29d01d47abe8cf109e103592b672)（GPL-3.0）的权限设计，由[图鉴模块](plugins/atlas/SOURCES.md)独立实现。

本功能参考[MiyoQian fc49497c860b504bcffe05a8c3c37f7f6659b3fa](https://github.com/Marchen-orz/MiyoQian/commit/fc49497c860b504bcffe05a8c3c37f7f6659b3fa)中cloud_games.py的凭据获取顺序与组合凭据签名逻辑，由TypeScript独立适配实现，共享认证与钱包请求结构，保留上游许可协议[MIT](licenses/MiyoQian-MIT.txt)，所有凭据仅在本地使用且不上传用户凭据。

云星铁实现依据官方 https://sr.mihoyo.com/cloud/ 实际引用的 https://webstatic.mihoyo.com/common/clgm-web-app/sr/js/combo-web.7d4a7ffa.js 与 https://webstatic.mihoyo.com/common/clgm-web-app/sr/js/web.59822cd2.js 公开协议配置，使用 app_id=8 与 hkrpg_cn 参数，兼容既有云原神与云绝区零认证和钱包签到流程，不提交用户 HAR 或登录凭据。

宿主旧HTML兼容渲染依赖升级为 Shotium npm 0.15.0，固定对应上游 sj817/shotium（提交 ed81b288815f5bd48c5c6c59bf0f5553284b8d96），纳入原生资源生命周期、缓存和内存修复；本次与子模块同步均为按需范围适配并保留历史采用点，保持原有许可证及素材来源不变，并非整仓同步。

本次 Lotus-Yunzai 宿主内置资源增量取自原上游 yoimiya-kokomi/miao-plugin（遵循 AGPL-3.0 协议，游戏素材权属保留）固定 SHA d0048a0ac0459fc2739279fb020cd977f3afbdbe，并同步更新原神子模块指针。内容涵盖原神 7.3 上半卡池（上游记录 2026-12-16 06:00 至 2027-01-05 17:59:59，角色安娜丝塔夏、达妮卡，原神武器银昼、春潮，四星阿罗夏、莱依拉、砂糖）、安娜丝塔夏周本材料由「？？？」更新为「光溢幻象的冠冕」，以及新增三张周本材料图与阿罗夏侧面图。本次核验范围仅限所涉 7 个文件的比对，确认除此增量外无结构差异，保留旧 fork 已吸收差异和历史来源，不作整仓覆盖声明。

AxiuCN/Axiu-Plugin@bae9d78e309334bbb475740d85e7a7f09981b001 (GPL-3.0，许可证已核)：仅作行为与公开字段参考，适配到本项目既有 Bun/TS 实现，未引入上游源码或依赖。参考其启动补跑判定改进，将宿主签到计划 catch-up 从仅支持每日固定时间扩展到已接受的周/月/复杂 cron，按 Asia/Shanghai 核对当日是否已出现触发点（含零点准确边界，未到时间或非计划日不补）；复用现有 node-schedule 的 cron-parser（无新依赖），仅做计划补执行，不新增签到授权、不修改注册档案、不删除凭据。


已采用本仓自行实现的自动更新失败诊断。Git 获取失败时记录阶段、尝试次数、退出码、超时状态、是否可重试、失败类别及可识别的 HTTP 状态码。本地核验使用固定阶段名，日志排除标准错误原文、目录、URL 和凭据。保留原有三次有界尝试及代理策略，成功时不输出失败日志。历史故障根因仍待确认。


依据 [paigramteam/simnet 的提交 cde9332](https://github.com/paigramteam/simnet/commit/cde9332a4285f5df9748c3f49b697ba7f34e246b)，Lotus-Yunzai 将米游社客户端版本标识更新至 2.121.0，并同步了社区签到和游戏签到使用的 Web DS 参数。其他签名模式沿用原有盐值，Web 签名未引入 Android 的新 DS 参数。


Lotus-Yunzai 原生星铁 4.8 新增艾莲（1514）与耀嘉音（1515）的数据仍取自 https://static.nanoka.cc/hsr/4.8/zh/character/1514.json（SHA256 1bc6a1e3e6e6b8b1930eacd39de699ecb894ec64474145fcccfba923664e7fae）和 https://static.nanoka.cc/hsr/4.8/zh/character/1515.json（SHA256 0164f14dfc3d6737b5ece3cb4bf7d6ad01f5c2c5c7b2d531e9d16ec0be0a6958），范围涵盖角色索引、成长晋阶属性、技能参数、星魂与行迹及等级提升映射。此次补充按源 JSON 的 icon 字段与既有 https://static.nanoka.cc/assets/hsr/skillicons/ 路由下载技能、星魂和额外行迹 WebP 图标并原样保存，逐文件 URL 与 SHA256 记录于 resources/builtin/games/SOURCES.json。未新增未经核实的伤害计算规则；仅转换数据结构，未采用上游代码。资料站独立许可尚未查明，游戏文案与素材版权归原权利方。


在现有 Atlas 图像来源派生规则下，星铁 4.8 角色艾莲（1514）与耀嘉音（1515）已自 https://static.nanoka.cc/assets/hsr/avatarshopicon/{id}.webp（376×512 角色半身图）与 avatardrawcard/{id}.webp（2048×2048 抽卡立绘）原样复制至各自 imgs/preview.webp 与 splash.webp，未经裁剪或重绘。四份文件的 URL 及 SHA256 均已逐一记录于 resources/builtin/games/SOURCES.json，需要独立头像构图的 face.webp 本次未加入。相关游戏素材版权归原权利方所有，且不声称已核实独立许可或已部署生产。


### 共享只读协议参考来源

* **原神七圣召唤战绩**（`gcg/challenge/schedule`、`gcg/matchList`、`gcg/challenge/record`）：固定参考 [BTMuli/TeyvatGuide@f23d8c4](https://github.com/BTMuli/TeyvatGuide/commit/f23d8c4b87965edb03e057e97bcd8b74e25b6ef8)（MIT License）。
* **绝区零启幕编演**（`GET /event/game_record_zzz/api/zzz/void_front_battle_period_detail_v2`）：固定参考 [ZZZure/ZZZ-Plugin@232dc93](https://github.com/ZZZure/ZZZ-Plugin/commit/232dc9373ab7ad110baee67aee35e0ebf80772bf) 中的 `dist/lib/mysapi/tool.js`（AGPL-3.0 License）。

**边界与验证说明**：主仓仅提供共享只读协议访问，业务模型与图卡分别归属 `genshin` / `zzz` 子仓；保留原有临界推演等路由，不复制私有配置。当前仅以合成 fixture 与物理 A4000 完成验证，不宣称真实账号已验证。
