# Lotus-Yunzai

部署入口与环境要求见 [安装与部署](docs/operator/deployment.md)。

## 依赖

- Bun：需要 `1.4.4` 版本
- Git：用于拉取源码与子模块
- tar：Linux 默认托管下载 Valkey 时需要 `tar`，其他平台准备说明见 [安装与部署](docs/operator/deployment.md)
- 新装无需预先安装 Redis、PM2 或 Node.js；若环境中已有 Redis / Valkey 配置，会优先保留并使用

## 快速开始

```bash
git clone https://github.com/MOPELotus/Lotus-Yunzai.git
cd Lotus-Yunzai
bun run init
bun run start
```

`bun run init` 会处理子模块初始化与依赖安装；后台运行、日志查看与状态管理见 [运行与日常维护](docs/operator/operations.md)。

## 文档

- [来源与许可](SOURCES.md)列出内置资源、测试服资料及各模块参考的上游版本。
- 用户指南：[用户指南概览](docs/user/index.md)
- 主人与开发者文档：[运维与开发概览](docs/operator/index.md)
- 迁移入口：[迁移指南](docs/operator/migration.md)

## 可选协议适配器

- [Lotus-Yunzai-QQBot](https://github.com/MOPELotus/Lotus-Yunzai-QQBot)：QQ 官方 Bot／QQ 频道的 WebSocket 与签名 Webhook 接入。
- [Lotus-Yunzai-ICQQ](https://github.com/MOPELotus/Lotus-Yunzai-ICQQ)：使用授权安装的 ICQQ 内部 SDK，固定版本 `1.13.8`。

初始化和迁移通过 `--adapter=qqbot`、`--adapter=icqq` 显式选装；默认不安装内部 SDK、不启用账号。配置、消息支持范围、QQBot 独立档案、身份关联、群权限及 ICQQ 一次性网页登录验证见 [协议适配器](docs/operator/protocol-adapters.md)。已进行模拟联调，尚未进行真实账号登录验收。
