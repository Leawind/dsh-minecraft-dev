---
name: minecraft-dev-tools
description: Use when launching, testing, inspecting, or hot-reloading a Minecraft: Java Edition development client or server, or when checking Minecraft versions, Java requirements, installed JDKs, in-game commands, screenshots, or running Java code inside a game with the dsh-minecraft-dev tools.
---

# 本插件工具

## 何时用哪个

| 需求                                      | 工具                                                    |
| ----------------------------------------- | ------------------------------------------------------- |
| 查 Minecraft 版本、所需 Java 主版本、混淆 | `mc_versions`                                           |
| 查本机装了哪些 JDK、哪个满足目标版本      | `mc_java`                                               |
| 启动/停止、状态、日志、截图               | `mc_run`（`start`/`stop`/`status`/`logs`/`shot`）       |
| 设置启动窗口大小或调整运行中窗口          | `mc_run`（配置 `windowWidth`/`windowHeight`、`resize`） |
| 异步等待启动阶段并在到达时通知            | `mc_run`（`watch`）                                     |
| 多客户端联机测试                          | `mc_run`（`environment` 配合 `start`/`stop`/`status`）  |
| 向运行中的游戏发服务端命令                | `mc_run`（`cmd`）                                       |
| 在运行中的游戏 JVM 里执行 Java 方法体     | `mc_run`（`exec`）                                      |
| 把方法体改动热重定义进运行中的游戏        | `mc_hotswap`                                            |

工具不探测工程、不猜构建任务；工程结构和 Gradle 任务路径由会话自己读。`mc_run` 的 `workspace` 可省略，默认用会话工作区；其他调用环境传绝对路径。

## 启动与验证流程

1. 确定目标版本后，用 `mc_versions` 查它需要的 Java 主版本，再用 `mc_java` 传 `mc_version` 检查本机运行时；留意关于 `JAVA_HOME` 与 `PATH` 不一致的警告。
2. 读项目的 `settings.gradle.kts` / `stonecutter.gradle.kts`，跑 `gradlew tasks --all` 找到 `runClient` 一类的任务路径。
3. 用文件工具把启动配置写成工作区的 `.dsh/minecraft-dev/runs/<id>.json`：文件名去掉 `.json` 就是配置 id，文件里不写 `id` 与 `workspace`，路径相对工作区，格式见下方 `ConfigFile`。`classes` 指向编译输出目录（通常是 `build/classes/java/main`），热重载需要它；`debug: true` 会通过 Gradle init script 给配置指定的那个 JavaExec 注入 JDWP，不改仓库，也不会注入给其他任务。`command` 配置不是 Gradle JavaExec，`debug` 不会为它注入 JDWP。`mc_run` 不提供配置或环境的 `list`/`save`/`delete`，也没有 `config` 参数，它们由会话直接读写文件。客户端启动窗口大小用 `windowWidth`/`windowHeight`（两个同时填写，单位为像素），由插件作为 `--width`/`--height` 传给游戏；不要再在 `args` 里写这两个参数。
4. `mc_run` 的 `start` 传 `id`（配置文件名 stem）后立即返回本次运行的 `run`，不等待任何启动阶段；之后用 `watch` 订阅。对已启动的运行传 `run` 或 `id` 与 `phases` 数组，工具立即返回每个阶段的后台任务 id：`window` = 窗口已创建，`title` = 主菜单/标题画面，`loading-world` = 开始加载存档或连接服务器，`in-world`（别名 `connected`）= 玩家已进入世界，`ready` = 服务端就绪。每个阶段对应一个 DSH 后台任务，阶段已到达或越过时立即完成，超时或进程结束时也会通知，可用 `job_kill` 取消，`timeout` 按阶段计。订阅后本轮即可结束，等后台通知再继续；不要习惯性地立刻用 `job_output(wait:true)` 把等待重新变成同步阻塞（只有本轮确实马上需要结果时才等待，并使用较短超时）。通知和 `status` 会携带 `error_lines`、`last_error`、`blocked` 等诊断字段。验证主菜单用 `title`，不要为了验证进入世界前的界面去订阅 `in-world`；`window`/`title` 不证明 quickPlay 进入了世界，`status` 的 `runs[].phase` 会区分 `title` 与 `in-world`。自定义的“连接后、进世界前”界面没有对应阶段，启动后用 `status`/`logs`/`shot`/`exec` 判断。进程独立存活到显式 `stop`。同一配置可以重复 `start` 多开实例；每次返回自己的 `run`，后续 `stop`/`logs`/`shot`/`cmd`/`exec` 传 `run` 精确选择实例，传 `id` 则选择该配置最新存活的实例。`debug: true` 的配置多开时，实际 JDWP 端口从配置的 `jdwpPort` 起自动顺延，运行记录里带实际端口。
5. 多客户端联机测试用环境：在 `.dsh/minecraft-dev/environments/<id>.json` 写 `EnvironmentFile`。`mc_run` 的 `start` 传 `environment` 启动服务端并立即返回；用 `watch` 订阅服务端的 `ready`，就绪后再传 `environment` 和 `identity` 启动客户端，并订阅客户端的 `in-world`。identity 分支只加入已经就绪的服务端，不会自动启动或等待服务端；未就绪时会报错并说明先做什么。客户端可随时追加，同一身份在离线服务端上复用同一玩家；离开后可以用原身份重新加入，同一时间每个身份只保留一个在线客户端。`stop` 传 `environment` 停止整个环境，加 `identity` 只让该玩家离开；`status` 传 `environment` 查看服务端、玩家名单和各客户端状态。环境客户端的 `--username` 与连接目标由环境决定，会覆盖配置里的值；服务端端口取自 `address`。详见下方“联机环境”。
6. 验证：`logs` 可带 `filter`、`since` 游标和 `follow`；`shot` 截取窗口；`cmd` 发服务端命令；`exec` 执行 Java 片段。插件的右侧栏“启动配置”页面与 agent 维护同一批配置文件；页面里重命名会移动文件并同步该工作区旧运行记录的 `configId`，直接用文件工具改文件名不会同步旧运行记录。非法 JSON、字段值或文件名会在读取、启动和页面列出时带文件路径报错。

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
	windowTitle?: boolean | string // false 保留游戏默认标题；字符串是方括号里的名称
	windowWidth?: number // 客户端窗口初始宽度（像素）；与 windowHeight 同时设置
	windowHeight?: number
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

## 联机环境

```ts
interface EnvironmentFile {
	description?: string
	server?: string // 服务端配置 id
	client?: string // 客户端配置 id
	address?: string // 'host' 或 'host:port'；客户端加入时必填，缺省端口 25565
}
```

- 文件位于工作区的 `.dsh/minecraft-dev/environments/<id>.json`，至少写 `server` 或 `client`；`client` 必须配合 `address`。
- 环境只定义服务端与客户端配方及地址，不固定成员列表。服务端由 `start` 的 `environment` 分支启动并立即返回；之后随时可加入新身份。服务端配置已被环境外的一个实例占用时，环境会拒绝再启动一份。
- 加入客户端前先订阅并等待服务端 `ready`：`start` 返回服务端 `run`，`watch` 该 `run` 的 `ready`；收到通知后再 `start` 并传 `identity`，立即得到客户端 `run`，再 `watch` 该 `run` 的 `in-world`。`start` 的 identity 分支不启动服务端、不等待服务端就绪，也不等待客户端启动阶段。`watch` 返回后结束本轮等通知；客户端被服务端拒绝时通知会带 `blocked` 原因，不要把 `job_output(wait:true)` 当默认下一步。
- `identity` 是玩家名（1–16 位字母、数字或 `_`）。在 `online-mode=false` 的服务端上同名即同一离线玩家；在线验证服务器不保证同名同账号。
- 环境启动不会改变服务端/客户端配置文件本身；它只影响本次运行。停止环境不删除玩家名单，之后仍可用原身份加入。

## 客户端窗口标题

- 客户端窗口默认显示为 `[自定义名称] 分支名 配置id`；分支名来自工作区所在的 git 分支，没有分支时省略。`windowTitle` 写名称会替换方括号中的内容；`windowTitle: false` 保留游戏自己的标题。
- 联机客户端没有显式名称时用玩家身份作为自定义名称；显式名称优先于玩家身份。
- Windows 下由插件在游戏运行期间维持这个标题，游戏自己更新标题后会被改回；其他平台不生效，独立桌面实例也不应用。
- 该功能不依赖 Minecraft 版本或加载器；它作用于客户端窗口，服务端不受影响。

## 常见取舍

- **热重载只重定义类**：`mc_hotswap` 通过 JDWP 重定义已加载类的方法体；资源、数据包、注册、静态初始化与 Mixin 织入仍需重启，已经在栈上的帧也继续旧字节码。目标可用 `run`（按运行记录的 JDWP 端口，复用其工作区和 `classes`）、`pid`、`port` 或 `main_class` 选择，`run` 不能和 `pid`/`port`/`main_class` 混用；候选不唯一会报错。`workspace` 决定 `compile` 和相对 `classes` 的目录，默认取 run 或会话工作区；改完可先编译再传 `compile`，`since` 只处理后来的类，`dry_run` 只预览。`kind: structural` 表示 JVM 拒绝增删字段/方法或改参数（JBR 增强模式也只是实验性尝试，失败或超时后重启）；`not-loaded` 表示类还没被加载；另有 `invalid-class`、`ambiguous`、`failed`。JBR 或带 Mixin agent 的目标失败时不会逐类重试；Mixin 修改仍应重启。
- **`mc_run exec`**：在游戏 JVM 内执行一段 `static Object run(RunContext ctx)`，取回返回值、异常堆栈或编译诊断；需要完整 JDK。传 `run`/`id` 时锁到该运行对应的游戏 JVM（优先用实际 JDWP 端口，其次工作区）；直接给 `pid` 时不再枚举 JVM。默认在游戏线程执行，涉及 `sleep`、轮询或等待输入等长任务必须用 `thread: "background"`，否则会阻塞游戏线程（`ctx.game()` 可能为 `null`）；`afterMs` 在提交前等待以跳过传送或过渡。片段由游戏实例的类加载器作为父加载器定义，可用 `ctx.gameClass()` 与 `ctx.gameClassLoader()` 查看实际类型和加载器；`Class.forName` 未找到的类属于当前 JVM 环境问题（例如专用服务端没有 LWJGL）。
- **`mc_run cmd`**：有 RCON 时走 RCON；没有（例如客户端集成服务端）时走 attach 通道，客户端必须已进入世界；通道不回收命令输出，反馈写进日志，效果用 `exec` 或 `logs` 读回。RCON 没有返回不代表命令未执行，例如 `say` 通常无返回，请查看日志或截图确认。
- **`mc_run resize`**：对运行中的客户端传 `run`/`id` 或 `pid`，以及 `width`/`height`（正像素整数）；在游戏线程调用窗口自身的 `setWindowed`/`setWindowedSize`。只对客户端有效，会切到窗口模式，不修改启动配置，也不等待启动阶段。
- **`mc_run shot`**：插件启动的运行传 `run` 或 `id`；不是插件启动的游戏传 `pid`。客户端未进入世界时画面可能还是标题或加载中。
- **`quickPlay` 与 `world`**：`quickPlay.singleplayer` 进入存档；带 `world` 块时缺失存档由同目标的专用服务端生成一次并缓存进 `saves/`，不带则不新建。客户端停在标题画面时先确认存档存在、目标接受 `--quickPlaySingleplayer`。
- **`args`、`gameDir` 与隔离环境**：任务配置的 `args` 会作为程序参数追加到 Gradle 的 JavaExec，可直接放 `--username` 等测试参数；`gameDir` 只决定插件读写的游戏目录，不改变 Loom 的 runDir，独立 runDir 仍需项目自己的 Gradle 配置。专用服务端可通过任务支持的程序参数或 `server.properties` 改端口；插件只管配置里的 `rconPort`。
- **`mc_java`**：实际运行每个候选的 `java -version` 确认版本；`roots` 可追加扫描目录（向下两层）。每个工具都会写明在哪个目录执行了什么命令。
