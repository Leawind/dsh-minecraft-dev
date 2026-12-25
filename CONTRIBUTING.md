# 贡献指南

## 环境

- Node.js 与宿主版本要求见 `package.json` 的 `engines`，包管理器使用 `pnpm`；涉及热重载与游戏内代码执行的测试需本机安装完整 JDK（未安装时自动跳过）
- `pnpm install` 会自动构建客户端脚本（`client/client.js`）；本地调试时在 DeepSeek Harness 中添加本仓库目录，开发前端界面可运行 `pnpm dev` 监听重编并触发热更新

## 仓库卫生

- 提交信息遵循 Conventional Commits
- 提交前运行 `pnpm typecheck`、`pnpm test`、`pnpm format`

## 发布

- 更新 `package.json` 版本号与 `CHANGELOG.md`
- 由 `.github/workflows/publish.yml` 手动触发发布
