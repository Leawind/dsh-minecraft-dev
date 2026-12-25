---
name: minecraft-dev-tools
description: Use when launching, testing, inspecting, or hot-reloading a Minecraft: Java Edition development client or server, or when checking Minecraft versions, Java requirements, installed JDKs, in-game commands, screenshots, or running Java code inside a game with the dsh-minecraft-dev tools.
---

# 本插件工具

加载本技能后，本插件的工具从下一步起可用：`mc_versions`、`mc_java`、`mc_run`、`mc_hotswap`。

## 何时用哪个

| 需求                                      | 工具                                              |
| ----------------------------------------- | ------------------------------------------------- |
| 查 Minecraft 版本、所需 Java 主版本、混淆 | `mc_versions`                                     |
| 查本机装了哪些 JDK、哪个满足目标版本      | `mc_java`                                         |
| 启动/停止、状态、日志、截图               | `mc_run`（`start`/`stop`/`status`/`logs`/`shot`） |
| 向运行中的游戏发服务端命令                | `mc_run`（`cmd`）                                 |
| 在运行中的游戏 JVM 里执行 Java 方法体     | `mc_run`（`exec`）                                |
| 把方法体改动热重定义进运行中的游戏        | `mc_hotswap`                                      |

工具不探测工程、不猜构建任务；工程结构和 Gradle 任务路径由会话自己读。`mc_run` 的 `workspace` 可省略，默认用会话工作区；其他调用环境传绝对路径。

## 启动与验证流程

1. 确定目标版本后，用 `mc_versions` 查它需要的 Java 主版本，再用 `mc_java` 传 `mc_version` 检查本机运行时；留意关于 `JAVA_HOME` 与 `PATH` 不一致的警告。
2. 读项目的 `settings.gradle.kts` / `stonecutter.gradle.kts`，跑 `gradlew tasks --all` 找到 `runClient` 一类的任务路径。
3. 用文件工具把启动配置写成工作区的 `.dsh/minecraft-dev/runs/<id>.json`：文件名去掉 `.json` 就是配置 id，文件里不写 `id` 与 `workspace`，路径相对工作区，格式见下方 `ConfigFile`。`classes` 指向编译输出目录（通常是 `build/classes/java/main`），热重载需要它；`debug: true` 会通过 Gradle init script 给本次 JavaExec 注入 JDWP，不改仓库。`mc_run` 不提供配置的 `list`/`save`/`delete`，也没有 `config` 参数，配置由会话直接读写文件。
4. `mc_run` 的 `start` 传 `id`（配置文件名 stem）；要等就绪就带 `wait`（客户端 `in-world` 或别名 `connected`，服务端 `ready`）和 `timeout`。`window`/`title` 只确认窗口或标题画面已经出现，不证明 quickPlay 进入了世界；`status` 的 `runs[].phase` 会区分 `title` 与 `in-world`。不带 `wait` 时进程在后台运行，之后用 `status` 和 `logs` 跟进。进程独立存活到显式 `stop`。同一配置可以重复 `start` 多开实例；每次返回自己的 `run`，后续 `stop`/`logs`/`shot`/`cmd`/`exec` 传 `run` 精确选择实例，传 `id` 则选择该配置最新存活的实例。`debug: true` 的配置多开时，实际 JDWP 端口从配置的 `jdwpPort` 起自动顺延，运行记录里带实际端口。
5. 验证：`logs` 可带 `filter`、`since` 游标和 `follow`；`shot` 截取窗口；`cmd` 发服务端命令；`exec` 执行 Java 片段。插件的右侧栏“启动配置”页面与 agent 维护同一批配置文件；页面里重命名会移动文件并同步该工作区旧运行记录的 `configId`，直接用文件工具改文件名不会同步旧运行记录。非法 JSON、字段值或文件名会在读取、启动和页面列出时带文件路径报错。

## 配置文件格式

```ts
interface ConfigFile {
	description?: string
	task?: string // 与 command 二选一
	command?: string
	args?: string[]
	env?: Record<string, string>
	debug?: boolean
	jdwpPort?: number
	classes?: string[]
	kind?: 'client' | 'server'
	gameDir?: string
	serverTask?: string
	serverGameDir?: string
	rconPort?: number
	offline?: boolean
	showLoadWarnings?: boolean
	isolatedDesktop?: boolean // Windows
	quickPlay?: {
		singleplayer?: string
		multiplayer?: string
		path?: string
		via?: 'args' | 'init-script'
	}
	world?: {
		from?: string
		gamemode?: 'creative' | 'survival'
		flat?: boolean
		seed?: string
		reset?: boolean
	}
}
```

## 常见取舍

- **热重载只重定义类**：`mc_hotswap` 通过 JDWP 重定义已编译的类；资源、数据包、注册、静态初始化与 Mixin 织入仍需重启。改完先编译再传 `compile`（例如 `./gradlew :<target>:classes`），`since` 只处理后来的类，`dry_run` 只预览。传 `run` 复用 `mc_run start` 的端口与 `classes`。`kind: structural` 需要 JetBrains Runtime 加 `-XX:+AllowEnhancedClassRedefinition`，否则重启；`kind: not-loaded` 表示类还没被加载。
- **`mc_run exec`**：在游戏 JVM 内执行一段 `static Object run(RunContext ctx)`，取回返回值、异常堆栈或编译诊断；需要完整 JDK。传 `run`/`id` 时锁到该运行对应的游戏 JVM（优先用实际 JDWP 端口，其次工作区）；直接给 `pid` 时不再枚举 JVM。默认在游戏线程执行，涉及 `sleep`、轮询或等待输入等长任务必须用 `thread: "background"`，否则会阻塞游戏线程（`ctx.game()` 可能为 `null`）；`afterMs` 在提交前等待以跳过传送或过渡。片段由游戏实例的类加载器作为父加载器定义，可用 `ctx.gameClass()` 与 `ctx.gameClassLoader()` 查看实际类型和加载器；`Class.forName` 未找到的类属于当前 JVM 环境问题（例如专用服务端没有 LWJGL）。
- **`mc_run cmd`**：有 RCON 时走 RCON；没有（例如客户端集成服务端）时走 attach 通道，客户端必须已进入世界；通道不回收命令输出，反馈写进日志，效果用 `exec` 或 `logs` 读回。RCON 没有返回不代表命令未执行，例如 `say` 通常无返回，请查看日志或截图确认。
- **`mc_run shot`**：插件启动的运行传 `run` 或 `id`；不是插件启动的游戏传 `pid`。客户端未进入世界时画面可能还是标题或加载中。
- **`quickPlay` 与 `world`**：`quickPlay.singleplayer` 进入存档；带 `world` 块时缺失存档由同目标的专用服务端生成一次并缓存进 `saves/`，不带则不新建。客户端停在标题画面时先确认存档存在、目标接受 `--quickPlaySingleplayer`。
- **`args`、`gameDir` 与隔离环境**：任务配置的 `args` 会作为程序参数追加到 Gradle 的 JavaExec，可直接放 `--username` 等测试参数；`gameDir` 只决定插件读写的游戏目录，不改变 Loom 的 runDir，独立 runDir 仍需项目自己的 Gradle 配置。专用服务端可通过任务支持的程序参数或 `server.properties` 改端口；插件只管配置里的 `rconPort`。
- **`mc_java`**：实际运行每个候选的 `java -version` 确认版本；`roots` 可追加扫描目录（向下两层）。每个工具都会写明在哪个目录执行了什么命令。
