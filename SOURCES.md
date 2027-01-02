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

补充来源 https://github.com/PaiGramTeam/SIMNet（固定提交 1791e95d748722743df403be75d9b589931eccc2，MIT），仅对照修复签到协议：国服原神查询使用 GET /event/luna/hk4e/info，签到保持 POST /event/luna/sign；兼容国服/国际服 bool 与 0/1 状态并严格校验响应，区分验证码新挑战与已提交失败，沿用独立回读确认成功；因无 monthly/home/奖励索引消费者，未新增对应产品 API。


Lotus-Yunzai 原生星铁 4.8 新增艾莲（1514）与耀嘉音（1515）的数据仍取自 https://static.nanoka.cc/hsr/4.8/zh/character/1514.json（SHA256 1bc6a1e3e6e6b8b1930eacd39de699ecb894ec64474145fcccfba923664e7fae）和 https://static.nanoka.cc/hsr/4.8/zh/character/1515.json（SHA256 0164f14dfc3d6737b5ece3cb4bf7d6ad01f5c2c5c7b2d531e9d16ec0be0a6958），范围涵盖角色索引、成长晋阶属性、技能参数、星魂与行迹及等级提升映射。此次补充按源 JSON 的 icon 字段与既有 https://static.nanoka.cc/assets/hsr/skillicons/ 路由下载技能、星魂和额外行迹 WebP 图标并原样保存，逐文件 URL 与 SHA256 记录于 resources/builtin/games/SOURCES.json。未新增未经核实的伤害计算规则；仅转换数据结构，未采用上游代码。资料站独立许可尚未查明，游戏文案与素材版权归原权利方。


在现有 Atlas 图像来源派生规则下，星铁 4.8 角色艾莲（1514）与耀嘉音（1515）已自 https://static.nanoka.cc/assets/hsr/avatarshopicon/{id}.webp（376×512 角色半身图）与 avatardrawcard/{id}.webp（2048×2048 抽卡立绘）原样复制至各自 imgs/preview.webp 与 splash.webp，未经裁剪或重绘。四份文件的 URL 及 SHA256 均已逐一记录于 resources/builtin/games/SOURCES.json，需要独立头像构图的 face.webp 本次未加入。相关游戏素材版权归原权利方所有，且不声称已核实独立许可或已部署生产。


### 共享只读协议参考来源

* **原神七圣召唤战绩**（`gcg/challenge/schedule`、`gcg/matchList`、`gcg/challenge/record`）：固定参考 [BTMuli/TeyvatGuide@f23d8c4](https://github.com/BTMuli/TeyvatGuide/commit/f23d8c4b87965edb03e057e97bcd8b74e25b6ef8)（MIT License）。
* **绝区零启幕编演**（`GET /event/game_record_zzz/api/zzz/void_front_battle_period_detail_v2`）：固定参考 [ZZZure/ZZZ-Plugin@232dc93](https://github.com/ZZZure/ZZZ-Plugin/commit/232dc9373ab7ad110baee67aee35e0ebf80772bf) 中的 `dist/lib/mysapi/tool.js`（AGPL-3.0 License）。

**边界与验证说明**：主仓仅提供共享只读协议访问，业务模型与图卡分别归属 `genshin` / `zzz` 子仓；保留原有临界推演等路由，不复制私有配置。当前仅以合成 fixture 与物理 A4000 完成验证，不宣称真实账号已验证。

## 本次集成采用范围补充

> 以下仅记录本仓已实际采用的行为参考、协议来源与验证边界；所有功能均为本仓独立实现，不代表已引入或获授权使用外部未许可源码，也不包含未经核实的全量在线能力。

### 宿主能力参考

- **F01 手动批量兑换**：行为参考 `kissnavel/genshin`（`5c5a0d97`），本仓独立实现并复用既有兑换会话与账本，未复制未知许可代码。
- **F10 验证码结束事件统计**：行为参考 `kissnavel/genshin`（`a498255f`），独立实现，仅做 `accepted` / `failed` 计数，不引入解题或绕过实现。
- **F30 签到范围与确认隔离清理**：参考 `AxiuCN/Axiu-Plugin`（`bae9d78e309334bbb475740d85e7a7f09981b001`，GPL-3.0），独立实现。基于完整联系人快照、权限与当前会话复核，未知联系人不当作离群；24h 为可撤销窗口而非自动物理删除。
- **F33 群内只读查询昵称目标**：参考 Miao 原上游（`ffd723f1d711b60c8255884d9d8df16358ee6c35`、`aeeb694fc1d11971a51969d253c817b141aaa2c0`，MIT），原生独立实现，不冒充目标成员执行写操作。

### 面板行为参考

- **上游来源**：[https://gitee.com/longhengmu/guoba-plugin-next](https://gitee.com/longhengmu/guoba-plugin-next)（已从本地固定 Git 对象核验 `LICENSE`：`GPL-3.0-or-later`）。面板相关实现仅参考产品行为，未复制源代码。
- **F02**（`3c335747f3262626aab12c707b6fad798430e8a7`）：插件 Git 远端编辑，仅允许已知/批准仓库路径及无凭据地址，支持镜像 host。
- **F14**（`55bc11f57957e39d375e9e1a3109741e2a83aee8`）：音频播放、AMR/SILK 转码。
- **F16/F17/F18**（`6aee0cccf65f7467a1b74b053f7020fdb6480f56`）：文件、备份、批准批量安装与差异对比；文件空间严格限定在 `internal/panel-files` 及其自身 JSON 备份（非宿主/凭据备份）；批量安装限制为 1..16 个批准项，外部插件精确候选复检，内置子仓随主仓指针。
- **F22**（`6958c60a22fcff1ff591dffd4d7f39c1fdbad5cb`）：消息记录类型及确认复读，默认关闭，显式启用后 30 分钟 / 500 条仅存内存，私聊单独选择，不留 OAuth 回调或凭据清理 token。

### 协议与数据事实来源

- **F34 国际服 Traveling Mimo / Hilichurl's Workshop**（`seriaati/genshin.py`，固定提交 `3ea001fa140216c873b4b426e965705e78b62c6d`，功能引入 `cb88c3450e9f3ffb770b26c623ed11f29ce540e2`，MIT，保留 `LICENSE-genshin-py`）：涉及 `genshin/client/components/hoyolab.py`、`genshin/client/routes.py`、`genshin/models/hoyolab/mimo.py`、`genshin/models/hoyolab/record.py`。仅采用服务器列表读取、本人角色查询及显式账号绑定协议，复用已有已验证本人国际服活动 LToken Cookie，不实现新签名，不涉及任务领奖、商店兑换或购买，也不修改普通原神已选角色。公共服务器列表 GET 已实测返回 HTTP 200（retcode 0，四个服务器成功）；账号状态与选服逻辑已通过 fixture 验证，未执行真实账号绑定写入。
- **国际服原神 HoYoLAB 补签卡**（`packages/hoyo-client/hoyolab-resign-card.ts`、`lib/hoyolab-resign-card-commands.ts`）：基于 `seriaati/genshin.py` 固定提交 `46389b60a0de479336fafe18a8a0adbd2570bd45`（引入提交 `bfae69a92e76efb8978cff41ee5837395c363bbc`，MIT 2021 sadru，沿用 `packages/hoyo-client/LICENSE-genshin-py`），并参考官方页面 [https://act.hoyolab.com/ys/event/signin-sea-v3/index.html](https://act.hoyolab.com/ys/event/signin-sea-v3/index.html) 引用 JS [https://act.hoyolab.com/ys/event/signin-sea-v3/index.a3193725c4.js](https://act.hoyolab.com/ys/event/signin-sea-v3/index.a3193725c4.js)（SHA256: `2f7f34c804d5b336b21140dde31644dbce958b2898e181a561bc1d1151ec00f9`）的公开协议配置，未复制官方 JS 或素材。仅采用账户级补签卡查询、`TT_Done` 任务补签卡显式领取及显式用卡补签一次；未采用自动任务、购买、付费或 SR/ZZZ 入口，未改动自动签到/排期及原 `#补签` 逻辑，且不向补签 API 发送 UID 或服务器信息。协议层 10 项（192 断言）与宿主命令层 10 项（243 断言）均基于合成 fixture 与临时目录通过；公共未登录 GET 实测返回 HTTP 200 / retcode -100，未执行真实账号 GET/POST。
- **三游 CN/OS 客服充值记录共享协议**（`packages/hoyo-client/customer-service-pay-log.ts`）：`lib` 仅负责跨游戏币种偏好，游戏业务、参考价定价与展示位于各子仓（非实付金额，保留星铁旧充值资产流水入口）。经核查 `kissnavel/genshin` 固定提交 `1a9d02a188c51fa9f1a5d29c6d2da32c78894c3f` 完整 Git 树未见 `LICENSE` 文件且 `package.json` 无 `license` 字段，许可状态未明确。本仓代码均为独立编写，仅参考公开官方端点、响应字段及地区商品参考价数值事实，未复制源代码、前端或素材，不声称已获额外授权。


行为参考 AxiuCN/Axiu-Plugin（固定提交 24ac7d3134c1cc3f60a34380f038221ada1435d2，区间 3 提交、28 文件；其中 SK 指米游社 SToken）。本仓独立实现锁内会话、账号身份与档案 revision 校验，复用已有 clearLogin 校验，未复制 Axiu 独立 SK 文件及 SQLite/Redis 恢复实现。许可沿用本仓已保留的许可声明。


通用原生构建来源说明：托管 TuneWeave 1.1.0 选定 6d7df9da27fff91de9cff4d7b460237afe5db07f 源码修复，以固定 revision、源码文件摘要与二进制摘要绑定构建收据，保留上游 MIT OR Apache-2.0 许可。


来源说明：参考 TRSS/TimeRainStarSky/Yunzai（GPL-3.0，固定 c2f8433c6ab287b4a99b6b555213e71385f8819b）OneBotv11.js 主动戳一戳、消息回应与回应者查询方法及返回字段契约。宿主独立适配已有 ICQQ 受信 pick 对象契约到 OneBot 并绑定当前连接，断线或替换后失效；不加产品命令/UI，不复制上游实现，不将本机合成 message_id 冒充 ICQQ seq。

本仓部分实现参考自 [https://github.com/TimeRainStarSky/Yunzai](https://github.com/TimeRainStarSky/Yunzai)（GPL-3.0 协议），不宣称整仓采用。本轮范围基线固定于 238a5d05399ecf050ce52335a3726984dcb5eb47，前一固定点为 c2f8433c6ab287b4a99b6b555213e71385f8819b，其余许可与历史基线保持不变。本轮仅将现有消息词条缺省值适配为 addLimit=2（仅机器人主人）和 addPrivate=0（关闭非主人私聊编辑），完整保留显式配置、旧 default 整段替换的迁移语义及既有主人例外。现有请求日志脱敏行为保持不变。

兼容性参考来自 TRSS 的提交 [`1317b5c7537c5352608837061614854ae550581e`](https://github.com/TimeRainStarSky/Yunzai/commit/1317b5c7537c5352608837061614854ae550581e)，本轮核对至 `02faededef1c0e953fada64c1d6836e408bb5923`。该提交引入基于 `node:sqlite` 的 Redis 兼容层、可选的 RESP2 服务和跨后端迁移。Lotus-Yunzai 仅参考其驱动标识，遇到 `driver: sqlite` 时，旧版配置投影返回 `deferred`（暂缓），不写入 Redis 配置；`prepareLegacyValkeyHandoff` 以既有的 `legacy_valkey_unsupported_mode` 错误拒绝准备接管，因此本地 Valkey 不会接管该数据。原有 Redis 流程保持不变。存储仍使用 `packages/storage` 中的 node-redis 和托管 Valkey，未引入上游 SQLite 兼容层、RESP2 服务或迁移实现。独立可选的 SQLite 后端和跨后端迁移仍待评估。

本轮同步继续保留原生仓库原有许可。QQBot宿主通过通用注册表提供同会话#代面板送达后引用#原图的回执绑定、授权与撤销复核、字节限制及入站作用域刷新，各游戏插件分别负责具体原图业务校验并保留现有普通回图与战绩等功能。来源提交为[原神 8cd81ff298c1424c4bce9bf44af3cf732e34a80f](https://github.com/MOPELotus/Lotus-Yunzai-Genshin/commit/8cd81ff298c1424c4bce9bf44af3cf732e34a80f)、[星铁 423d396b9c92561ef12a900ab091c27195bbc752](https://github.com/MOPELotus/Lotus-Yunzai-StarRail/commit/423d396b9c92561ef12a900ab091c27195bbc752)、[绝区零 1d1b6f75827b9e67ca6116d65aa4132c54715a59](https://github.com/MOPELotus/Lotus-Yunzai-ZZZ/commit/1d1b6f75827b9e67ca6116d65aa4132c54715a59)，实际仅适配同会话链路，未扩展跨会话或全量范围。


基于 [yoimiya-kokomi/miao-plugin](https://github.com/yoimiya-kokomi/miao-plugin/commit/8ba68eb2623e24d6fd782611be32211ecc6ce623)（SHA `8ba68eb2623e24d6fd782611be32211ecc6ce623`，MIT 许可，已由 GitHub license API 及本地 `plugins/genshin/panel/miao/LICENSE` 核实）的公开展柜机制，扩展原神与星铁自定义展柜 URL、显示名称及多格式兼容；既有数据源保持不变，配置由主人鉴权保存，请求仅发送公开 UID 且不附带账号凭据；仅限当前适用范围，未全量移植旧插件。


参考 [kissnavel/genshin](https://github.com/kissnavel/genshin/commit/21a9479421712500f07c5d4b2a05c395cb4df674)（SHA `21a9479421712500f07c5d4b2a05c395cb4df674`，仓库未见 `LICENSE` 文件且 `package.json` 无 `license` 字段，许可未明确）的公开可用兑换码查询行为，经独立实现完成命令前缀解析修复及地区与游戏别名分流，未复制其代码；国际服数据读取自已采用的 HoYoLAB 匿名读取器；兑换提交、手动批量及自动兑换账本逻辑保持不变。

参考 https://github.com/kissnavel/genshin（固定 767c64f3eb9cef345e154b91fa827c9a24cd9a38，既有 SOURCES 许可状态未明确，未见 LICENSE 或 package license），仅作公开行为与 HTTP 契约参考，采用独立 Bun/TS 实现且不复制源码。参考其将积分作为展示信息的做法，仅对前置积分查询 GET 的明确网络错误、404/408/410/5xx（无非零业务 retcode）或通过身份验证后的积分 shape 缺失标记专门可降级类型，仍按现有板块 POST 业务回执与每日共享账本执行防重并做末尾 best-effort 积分读取；账号过期、身份冲突、401/403、风控及 429 限流按既有规则终止，未采用其未消费经验/米币模式开关与源码。

沿用既有 Guoba 来源与许可范围（https://github.com/guoba-yunzai/guoba-plugin，固定 39e610431316327af1e290641008fa888dd5ac28），本次仅针对 GCollapse 的 componentProps.schemas 作为同一 model 分组容器的行为作兼容参考。独立原生表单兼容层展开该容器后仍走已有字段归一化、验证与 actions，保留顺序与同层字段绑定并对畸形/循环/深度作有界处理，修复折叠内字段丢失及仅含折叠容器时详情 404；未引入整个上游 UI，批量安装已有同等能力不重复新增。

参考 https://github.com/wangdefa1001/web-mount（固定 f0fd37db2297a4aede542345558b146c13288a5c，版本 1.5.21，MIT 许可，无 runtime dependencies）。主仓 Node bridge 显式外部目录仅支持原版 1.5.18 与已验证 1.5.21 两个固定 release，保留原 5 项 RPC 隔离/权限及 /__web-mount__ 管理路径隐藏；正常 HTTP/WS/SSE 业务由原版 proxy 处理并采用其逐跳头与连接清理修复，不复制 proxy 源码，也不支持自动下载、安装或未来版本通配。

- SIMNet (https://github.com/PaiGramTeam/SIMNet/commit/351fad5259c38df5b63a56c0b0c4fde555205b5e, MIT)：仅参考官方公开字段与协议事实（紧凑金额字符串、zenkov_detail 的 map_ids[] 与 difficulty 过滤参数），独立 Bun/TS 实现，未复制源码或素材。

Lotus-Yunzai 仅参考米游社官方前瞻页面（https://webstatic.mihoyo.com/bbs/event/live/index.html）所引用脚本（https://webstatic.mihoyo.com/bbs/event/live/index_c69564cdbfc918c3b45a.js，SHA256：77868c438ef4c935dd4c90bc17430ba17f5a75334f74edf3b2b370c91420a619）的公开字段语义与展示行为进行独立 TypeScript 实现：该页面对 refreshCode 中的非空 code 直接展示，to_get_time 仅用于为空码设置轮询时刻，live.start 与 remain 表示播放器阶段；本项目未复制或分发该官方脚本，且因其未声明开源许可而不作为开源代码采用。

米游社官方脚本仅作为字段与非空码展示语义参考，未实现清洗或完整性校验；本仓（Lotus-Yunzai）在此基础上独立实现对前瞻码合法字符串的 trim 与大小写无关去重，并要求原神/星铁至少 3 条独立码、绝区零至少 1 条才进入自动流程。第三方 Gachage 国服目录沿用 packages/hoyo-client/cn-available-codes.SOURCES.json 来源，本次严格校验显式 ISO 时区截止时间与日历有效性，未混入前瞻账本。官方 HoYoLAB 匿名 GET 接口 https://bbs-api-os.hoyolab.com/community/painter/wapi/circle/channel/guide/material 的 game_id 2/6/8 响应按 bonus.offline_at 合法正数秒级截止排除已到期码，UNKNOWN group 状态不当作未发布，0 或缺失不解释为永久。以上逻辑均为全部独立实现、不复制外部代码，仅通过公开 GET 与合成 fixture 验证，无真实兑换成功声明。

本修复参考了 [Marchen-orz/MiyoQian](https://github.com/Marchen-orz/MiyoQian/blob/5021b512383cf0035f964492d0be41a3faa0e08c/miyouqian/service/web.py)（MIT 许可证，固定提交 `5021b512383cf0035f964492d0be41a3faa0e08c`）中“已查看新提交去重”的语义，并以独立 Bun/TypeScript 代码重新实现（未复制 Python 源码，也未同步 httpx、SOCKS 或 Python uv 安装逻辑）。当现有主人命令 `#检查更新` 查询成功且结果回复成功后，会在当前进程内记录该精确的 40 位候选 commit，使后台更新推送不再重复提醒同一候选，而新的 commit 仍可正常提醒；若查询失败、回复失败或被取消则不会记为已查看，推送回执明确 rejected 时仍可重试、unknown 回执沿用去重不重发，且不影响自动更新安装流程。该状态仅在当前进程内保留，重启后清空，不提供跨重启持久化。

### 竖版星空延展背景说明

本项目为原神、星铁角色面板新增的 9 张竖版星空背景图，系基于原 Miao 元素背景图通过 OpenAI 图像生成延展而成的派生资源，并非上游原文件。仓库中完整保留了原图及其原有来源许可，新增资源已分别记录对应的生成输入原文件及 SHA256 校验值。该派生资源继承原来源许可声明，不因经过图像生成处理而宣称原图版权消失或免除原有许可约束。

`resources/builtin/games/miao/common/bg/long/SOURCES.json`

- Guoba (`https://gitee.com/longhengmu/guoba-plugin-next`, commit `df3d947bbe3cbe2b79df61e904df66595670163b` / `df3d947b`, `GPL-3.0-or-later`)：仅作既有面板行为参考并独立实现，不复制源码。本轮去除 `GuobaSubform` 摘要最多前三普通字段限制，现全部普通字段可见，仍排除 `InputPassword` 及嵌套子表单，既有后端 `revision` 保护不变；Miao 帮助 JS 备份不在面板现 JSON 文件备份范围，无整仓采用。

本轮基于原上游 yoimiya-kokomi/miao-plugin（固定 SHA 3c448ed204efb76657a8cfcca6ca9d133e12a269）对既有资源与数据范围共核对 48 个文件，其中 20 个文件实际变更，其余 28 张角色图片逐字节相同（不重新归属来源）。20 项实际变化包括：原神 7.3 下半卡池；星铁 4.8 艾莲（1514）与耀嘉音（1515）展示数据、技能 ID 映射及新增两头像；「雨天请勿排班」（23066）与「闪亮如她」（23067）光锥的 data/icon-s/icon/splash 及索引；SR 4.8 两期卡池及 ellen/astra 别名；花火 Pro 二魂文案 8% 改为 10%；以及两张既有欢愉光锥 splash 替换。

本次仅对宿主索引执行局部合并（1514/1515 及 23066/23067），保留其余历史差异，非整仓同步且不引入新命令。兼容说明：上游角色 talentId 采用长 ID（1514001/1515001），但其 talent 对象仍保留短 ID（151401/151501），本地同时保留两种技能 ID 映射以避免现有数据无法识别；因此两角色 data 和角色总索引是有依据的适配结果，而非与上游逐字节一致。历史 Nanoka 来源记录、9 张 OpenAI long 背景及原图/许可均予保留。Miao 代码采用 MIT 许可，游戏文案与素材归原权利方所有，不宣称独立素材许可；本范围仅涵盖宿主原始资源数据，原生子仓算法另行记录（机器字段另有明确 SHA 与 hash）。

### 共享 token 取消隔离与错误码参考

- 上游参考：`tencent-connect/qqbot-nodejs`（SHA `f4196f8d5090322fb254421a8dde11df528e25c7`）
- 采用范围：
  - 参考 `src/protocol/api/token.ts` 的共享 token 等待隔离行为，在子仓 `api.ts` 中独立实现：共享刷新使用独立 `signal` 并受既有 12 秒 HTTP 超时约束，各调用方独立取消自身等待并在实际发起请求前检查 `signal`；保持 401 明确拒绝后仅刷新重试一次、不确定消息发送不重放的既有策略，并补充首位取消、后位取消、已取消调用方不发请求等离线回归。
  - 参考同 SHA 下 `src/protocol/api/platform-errors.ts` 中已使用的错误码定义，将新审核码 `40034120` 与既有 `304023`、`304024` 同样归类为 `unknown`/`pending-audit`；补齐频控码 `40011003`、`40023001`、`40034133`、`40034145`、`40034146`、`40073001` 的 `rate-limit` 诊断（均保持不重放消息），并补充 `api-error-codes.test.ts` 离线回归。
- 未采用范围：未复制 SDK 全部实现，未引入 SDK 整体错误注册表（registry）、自动重试策略、流式/新接口或上传上限等功能。

参考 Marchen-orz/MiyoQian（固定 SHA：`55edd3c97b437a974d2f3e1197db2fc37409c5e8`）中 `exchange_scheduler.py` 的提前 12 小时/1 小时登录预检与距开抢 30 秒内跳过思想，适配至 Lotus-Yunzai 既有商城预约逻辑。实现上保留本地账号锁、登录绑定复核、取消及生命周期校验，预检耗时上限 10 秒且每窗口持久认领一次；检查登录 Cookie 恢复路径后读取商城账户以预热 `cookie_token`，不执行兑换 POST，也不改变预约状态或开抢时间。仅作思路参考，未引入原仓库的 Python 调度器、独立每日缓存、手动 `verify-login` 路由及相关 UI。

基于固定版本 Lolomi（https://github.com/luleill/lolomi-calc/commit/2ce0b09b2f0df7fc95dd5958e2e13beb51aaa72d），保留原 Mulan/MIT 来源许可，用于适配既有单角色面板队伍条目的 RealTeam 真实队友参数。

为既有单角色面板 Lolomi 队伍条目适配 RealTeam 真实队友参数，读取当前本人已验证同 UID 快照（绑定角色、版本与临时换装对象，不读共享 UID 文件、不全局缓存）独立重算队友属性并按实际命座、显示天赋级别、武器精炼与四件套补参，缺项沿用原 preset、档位比较保持预设，并保留 fork 吹葭与萍末门控。


TuneWeave v1.2.0（API v1，MIT OR Apache-2.0）已于 2027-01-01T14:00:12Z 正式发布（非预发布）。本次运行时依赖升级在保留 1.1.0 原 6d7df9da pin 基础上，为 Linux glibc x64 既有托管源码构建新增固定提交 7468942bd394638382e6f551be5b0b495dbe4e70 与 source SHA-256/构建收据绑定；其他平台沿用正式 release 与 checksum。


- **绝区零字段规范化补充**：宿主侧同步现有绝区零评级及明确正数分数上限协议规范化约定（源固定 [ZZZ-Plugin@1d649136](https://github.com/ZZZure/ZZZ-Plugin/tree/1d649136beb46631375cc384b97e135e8035c139)，`AGPL-3.0`），具体游戏逻辑仍在子仓实现。
