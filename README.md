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

- 用户指南：[用户指南概览](docs/user/index.md)
- 主人与开发者文档：[运维与开发概览](docs/operator/index.md)
- 迁移入口：[迁移指南](docs/operator/migration.md)

## 可选协议适配器

主仓在 `adapters/` 目录下以可选 Git 子模块形式引入以下公开协议适配仓库（默认分支 `main`），当前均处于**未接线、未实测**状态，接入子模块不会自动安装内部 SDK、不会启用对应协议，也不影响现有生产流程：

- `adapters/qqbot` — [MOPELotus/Lotus-Yunzai-QQBot](https://github.com/MOPELotus/Lotus-Yunzai-QQBot)：Lotus-Yunzai · QQBot 协议适配器（当前仅含离线合成事件测试，尚未接入主仓运行链路）。
- `adapters/icqq` — [MOPELotus/Lotus-Yunzai-ICQQ](https://github.com/MOPELotus/Lotus-Yunzai-ICQQ)：Lotus-Yunzai · ICQQ 协议适配器（当前仅含离线测试，不负责登录，尚未接入主仓运行链路）。

涉及受限访问的内部依赖（例如 ICQQ 内部 SDK）不包含在公开仓库中，须由有权限的使用者另行授权获取并在本地提供，请勿将凭据、令牌或登录文件提交至仓库。
