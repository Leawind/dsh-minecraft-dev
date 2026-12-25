# 热重载

类重定义只改变已加载类的方法体，并且只影响之后的新调用。它不是完整的部署：不要指望改完所有东西都能不重启。

| 改动                           | 生效方式                 | 说明                                                                |
| ------------------------------ | ------------------------ | ------------------------------------------------------------------- |
| 资源包（模型、贴图、语言文件） | 游戏内按 F3+T            | 与类重定义无关                                                      |
| 数据包（配方、标签、战利品表） | 游戏内执行 `/reload`     | 与类重定义无关                                                      |
| 普通类的方法体                 | 类重定义                 | 目标需要 JDWP                                                       |
| 增删字段、方法，改方法参数     | JBR 增强重定义（实验性） | 不保证成功；失败或超时后重启，不要反复尝试                          |
| Mixin 类                       | 重启                     | 即使检测到 Mixin agent 也不保证；与 JBR 增强模式组合有挂起/崩溃报告 |
| 静态初始化、注册、新增资源键   | 重启                     | 类重定义不重置静态状态，也不重新走注册流程                          |

## 重定义的边界

- 只影响之后的新调用；当前正在执行的方法帧继续运行旧字节码。
- 静态字段、实例字段和静态初始化不会因重定义而重置或重新执行。
- `static final` 编译期常量会被内联到调用方；只重定义定义类可能没有效果，需要连调用方一起重定义。
- 类尚未加载时，没有东西可以重定义；在开发类路径下首次加载会读取新字节，触发代码路径后再调用一次即可。
- JBR 的 `-XX:+AllowEnhancedClassRedefinition` 只是增强尝试。lambda 捕获变化、C2、compact headers、Mixin 等组合都有崩溃或挂起报告；出现异常或超时后直接重启。
- Mixin 织入不在类重定义保证范围内。修改 Mixin 后应重启，不要依赖 agent 在重定义时重新织入。
- `mc_hotswap` 每次都会在 `notes` 里提示这些边界。

## 启用 JDWP

由插件启动的 Gradle 任务，给启动配置设 `debug: true` 即可。插件用 Gradle init script 把 JDWP 注入**该配置指定的那个任务**，不改仓库，也不会把调试参数加到别的 JavaExec 上。多开时实际端口会从配置的 `jdwpPort` 起顺延，运行记录里保存实际端口。

`command` 配置直接运行一个命令，不是 Gradle JavaExec，插件无法给它注入 JDWP，也不会记录调试端口。需要热重载时，请在命令自己的 JVM 参数里加：

```text
-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005
```

手动启动（不经插件）的 JVM 同理；Loom 可写在 `runs { client { jvmArguments.add("...") } }`，NeoGradle / ModDevGradle 的 runs DSL 类似。

结构性变更只有 JBR 接受 `-XX:+AllowEnhancedClassRedefinition`，普通 JDK 会拒绝启动。即使开启了它，仍按“实验性、失败后重启”对待。

## 用 mc_run 启动

热重载的前提是目标 JVM 带着 JDWP 运行。把启动方式落成一条配置：

1. 先探明项目：读 `settings.gradle.kts` 或 `stonecutter.gradle.kts` 的版本矩阵，跑 `gradlew tasks --all` 找 `runClient` 一类的任务路径（多版本项目形如 `:1.21.1-fabric:runClient`）。
2. 用文件工具写配置 `.dsh/minecraft-dev/runs/<id>.json`：`{ description?, task, args?, env?, debug: true, jdwpPort?, classes }`。文件名去掉 `.json` 就是配置 id；文件里不写 `id` 与 `workspace`，路径相对工作区。`classes` 指向编译输出目录（通常是 `build/classes/java/main`），是热重载要重定义的目录。
3. `mc_run` 的 `start` 传配置文件名 stem。`debug: true` 时返回的 run 带实际 JDWP 端口；进程一直跑到 `stop`，所以重定义可以跨多次工具调用做。
4. 之后 `mc_hotswap` 直接传 `run`（`mc_run start` 返回的 run id），端口与 `classes` 从运行记录里取。

配置按工作区存在 `.dsh/minecraft-dev/runs/<id>.json`，一个配置一个文件，所以能随仓库走。`mc_run` 不提供配置 CRUD；agent 直接改文件名不会同步旧运行记录，页面里重命名会同步。

## 用 mc_hotswap

这个工具找目标 JVM、按需编译、重定义选中的类，并逐类报告结果。

### 目标选择

- `run`：使用该运行记录的 JDWP 端口，复用它的 `classes` 和工作区。运行记录的 `pid` 是 Gradle/命令包装进程，不是游戏 JVM，因此不用于连接。`run` 不能同时传 `pid`、`port` 或 `main_class`。
- `port`：显式 JDWP 端口。工具会检查它确实属于目标 JVM 的 JDWP 监听，不会拿一个无关进程凑数。
- `pid`：显式 JVM 进程。也可以同时传 `port` / `main_class`，两者会被校验。
- `main_class`：精确主类过滤。
- 未传 `pid` / `port` 时，只在候选唯一或能由工作区确定唯一目标时连接；多个候选会列出进程并报错，不会默认选第一个。
- `workspace`：`compile` 的运行目录和相对 `classes` 的解析基准；默认取 run 的工作区或会话工作区。如果同时传 `run`，工作区必须与运行记录一致。

### 编译与类选择

- `classes` 给编译输出目录，通常是 `<target>/build/classes/java/main`；相对路径按 `workspace` 解析。
- `compile` 在 `workspace` 里执行，例如 Windows 上 `gradlew.bat :<target>:classes`，bash 里 `./gradlew :<target>:classes`。
- `since` 只处理某个时间之后改过的类；不传则全部重定义。
- `dry_run` 只查看目标与选中类，不重定义。

### 结果与失败类型

- `structural`：JVM 拒绝结构性变更（增删字段、方法、改参数）。普通 JDK 重试不会成功；JBR 增强模式下仍可能失败，重启更可靠。
- `invalid-class`：提供的类文件不被 JVM 接受（格式、校验或版本不匹配）。
- `ambiguous`：同名类被多个类加载器持有，不能安全选择重定义目标。
- `not-loaded`：类还没被加载，没有执行重定义；触发对应代码路径后再试。
- `failed`：其他重定义失败，保留 JVM 返回的错误。
- 普通 JVM 在批次失败后会回退逐类，因此有些类可能已经生效；JBR 增强模式或检测到 Mixin agent 的目标不做这种重试，只返回一个批次失败。处理前按 `results` 判断，必要时重启。

## 需要游戏内操作或重启的改动

- 资源与数据包：在游戏内按 F3+T 或执行 `/reload`；服务端开启 RCON 时可执行 `/reload`。
- Mixin：修改 Mixin 后重启客户端。
- 注册与静态初始化：修改方块、物品、事件注册后重启客户端。
- 新增资源键（新的方块、物品、音效 id）：注册表在启动后冻结，需要重启客户端。

## 验证一次

改一个方法体（常量、分支、日志），调 `mc_hotswap`，回到游戏看行为变化。没有变化时按顺序检查：`results` 里这个类是否 `ok`、目标是否加载了这段代码（`not-loaded` 表示对应代码路径尚未执行）、是否有其他类覆盖了你的判断。
