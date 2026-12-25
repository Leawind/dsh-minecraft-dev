# 热重载

改完代码后是否需要重启由改动类型决定。

| 改动                           | 生效方式             | 需要                                                       |
| ------------------------------ | -------------------- | ---------------------------------------------------------- |
| 资源包（模型、贴图、语言文件） | 游戏内按 F3+T        | —                                                          |
| 数据包（配方、标签、战利品表） | 游戏内执行 `/reload` | —                                                          |
| 普通类的方法体                 | 类重定义             | 目标的 JDWP 端口                                           |
| 增删字段、方法，改方法参数     | 类重定义             | JetBrains Runtime 加 `-XX:+AllowEnhancedClassRedefinition` |
| Mixin 类                       | 类重定义             | `-javaagent` 指向 sponge mixin jar                         |
| 静态初始化、注册、新增资源键   | 重启                 | —                                                          |

## 配置一次

JDWP 端口加在 run configuration 的 JVM 参数里，例如：

```text
-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005
```

Loom 的写法是 `runs { client { jvmArguments.add("...") } }`；NeoGradle 与 ModDevGradle 的 runs DSL 同类。JDWP 参数写在构建脚本或 IDE 的运行配置里。

结构性变更要跑在 JetBrains Runtime 上，并加 `-XX:+AllowEnhancedClassRedefinition`。这个参数只有 JBR 接受，普通 JDK 会直接拒绝启动。

Mixin 要能重定义，还需要 `-javaagent:<sponge mixin jar 的绝对路径>`（Fabric 项目可从 Gradle 缓存里找到这个 jar）。

## 用 mc_run 启动

热重载的前提是客户端带着 JDWP 跑起来。把启动方式落成一条配置：

1. 先探明项目：读 `settings.gradle.kts` 或 `stonecutter.gradle.kts` 的版本矩阵，跑 `gradlew tasks --all` 找 `runClient` 这一类的任务路径（多版本项目形如 `:1.21.1-fabric:runClient`）。
2. 用文件工具写配置 `.dsh/minecraft-dev/runs/<id>.json`：`{ description?, task, args?, env?, debug: true, jdwpPort?, classes }`。文件名去掉 `.json` 就是配置 id，文件里不写 `id` 与 `workspace`，路径相对工作区。`classes` 指向编译输出目录（通常是 `build/classes/java/main`），是热重载要重定义的目录。
3. `mc_run` 的 `start` 传配置文件名 stem，返回日志路径与调试端口；`debug: true` 时 JDWP 通过 Gradle init script 注入到这次构建的 JavaExec，不改仓库。进程一直跑到 `stop`，所以重定义可以跨多次工具调用做。
4. 之后 `mc_hotswap` 直接传 `run`（启动返回的 run id），端口与 classes 从运行状态里取。

配置按工作区存在 `.dsh/minecraft-dev/runs/<id>.json`，一个配置一个文件，路径相对工作区，所以能随仓库走。`mc_run` 不提供配置 CRUD；agent 直接改文件名不会同步旧运行记录，页面里重命名会同步。

## 用 mc_hotswap

这个工具做四件事：找目标进程与端口、按需跑你给的编译命令、重定义选中的类、逐类报告结果。

- `classes` 给编译输出目录，通常是 `<target>/build/classes/java/main`。
- `compile` 给显式命令：Windows 上 `gradlew.bat :<target>:classes`，bash 里 `./gradlew :<target>:classes`。
- `since` 只处理某个时间之后改过的类；不传则全部重定义。
- `dry_run` 只查看目标与选中类。

结果里 `kind: structural` 表示 JVM 拒绝了结构性变更，重试不会成功：要么换 JBR 重跑，要么重启。`kind: not-loaded` 表示这个类在游戏里还没被加载，说明对应代码路径还没走到。

## 需要游戏内操作或重启的改动

- 资源与数据包：在游戏内按 F3+T 或执行 `/reload`；服务端开启 RCON 时可执行 `/reload`。
- Mixin：修改 Mixin 后重启客户端。
- 注册与静态初始化：修改方块、物品、事件注册后重启客户端。
- 新增资源键（新的方块、物品、音效 id）：注册表在启动后冻结，需要重启客户端。

## 验证一次

改一个方法体（常量、分支、日志），调 `mc_hotswap`，回到游戏看行为变化。没有变化时按顺序检查：`results` 里这个类是否 `ok`、目标是否加载了这段代码（`not-loaded` 表示对应代码路径尚未执行）、是否有其他类覆盖了你的判断。
