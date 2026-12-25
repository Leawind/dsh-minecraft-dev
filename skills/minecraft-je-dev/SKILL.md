---
name: minecraft-je-dev
description: Use when working on a mod of Minecraft: Java Edition.
---

# Minecraft: Java Edition 模组开发

- 如果需要经常参考 Minecraft 源码，建议先将反编译、反混淆后的源码解压到恰当位置，再用 `ast-grep` 之类的工具读取

## 参考

按当前任务读取对应文档。

- 写 Mixin、选择注入点或排查 Mixin 注入失效时，读 [mixin.md](references/mixin.md)。
- 排查只在装入其他模组时出现的崩溃、渲染异常或行为冲突时，读 [compat-troubleshooting.md](references/compat-troubleshooting.md)。
- 做生态级选型——加载器、许可证、源码托管、发布平台、CI 自动发布、文档发布或多版本方案时，读 [ecosystem.md](references/ecosystem.md)。
- 用 mod-publish-plugin 发布到 Modrinth 或 CurseForge、配置发布元数据或排查上传失败时，读 [publishing.md](references/publishing.md)。
- 设计或重构模组架构——模块划分、多加载器策略、跨平台抽象、入口与构建发布结构时，读 [mod-architecture.md](references/mod-architecture.md)。
- 添加游戏命令、自定义命令参数类型、参数补全同步时，读 [commands.md](references/commands.md)。

## 实践参考

- 用 Stonecutter 维护多版本项目、切换激活版本、写条件编译块或排查构建时，读 [stonecutter.md](references/practice/stonecutter.md)。
- 实现方块或物品的模型、显示变换、遮挡剔除、掉落时机与右键交互拦截时，读 [block-and-item-content.md](references/practice/block-and-item-content.md)。
- 编写 GameTest 或自动化 runClient 截图来证明改动成立时，读 [game-test-verification.md](references/practice/game-test-verification.md)。
- 判断哪些改动能热重载、配置 JDWP 与 JetBrains Runtime，或调用 `mc_hotswap` 时，读 [java-hot-reload.md](references/practice/java-hot-reload.md)。
- Gradle 构建选错 Java、找不到 JDK toolchain，或 runClient 用了非预期运行时，读 [jdk-and-toolchain.md](references/practice/jdk-and-toolchain.md)。
- 需要从本机缓存核对目标版本的类、方法或字段签名时，读 [vanilla-source-lookup.md](references/practice/vanilla-source-lookup.md)。
