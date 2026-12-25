# 验证回路

用可重复的执行证明改动成立。两条回路：能断言的写 GameTest，只有眼睛能判断的做自截图。

| 结果形态                               | 回路             |
| -------------------------------------- | ---------------- |
| 方块、物品、实体、事件、存档状态的改变 | GameTest         |
| 渲染、模型、姿势、动画节奏、界面布局   | runClient 自截图 |
| 版本兼容、加载顺序、与其他模组共存     | 实测加日志       |

人工走查负责最终的手感与视觉判断，迭代中的复查由可重复的回路完成。

## 哪些是共享的，哪些按加载器不同

`@GameTest` 与 `GameTestHelper` 是 Minecraft 自带的框架，三个加载器都在这套断言上跑；启动方式、测试登记与命名空间属性由各加载器决定。

| 加载器   | 启动                                                | 登记测试                                                  | 命名空间属性                         |
| -------- | --------------------------------------------------- | --------------------------------------------------------- | ------------------------------------ |
| Fabric   | `-Dfabric-api.gametest`，JVM 入口 `fabric-gametest` | 测试类需公共无参构造（`fabric-gametest-api-v1` 自行发现） | —                                    |
| NeoForge | `./gradlew runGameTestServer`                       | `@GameTestHolder(<modid>)` 或 `RegisterGameTestsEvent`    | `neoforge.enabledGameTestNamespaces` |
| Forge    | `./gradlew runGameTestServer`                       | 同上                                                      | `forge.enabledGameTestNamespaces`    |

先读项目 `build.gradle(.kts)` 里现成的 run config：NeoForge 与 Forge 的 MDK 模板已经带好 `gameTestServer` 任务与命名空间属性。没有现成配置时，按目标版本的加载器文档与源码配置。

新版还在演进：NeoForge 已引入数据驱动的测试实例与环境定义（`test_instance`、`TestEnvironmentDefinition`），注解写法在版本之间会变。用哪一版就查哪一版的文档。

## 断言注意事项

- `GameTestHelper.assertBlock*` 等会把坐标再做一次 relative 到 absolute 的转换：传绝对坐标会查到两倍位置。绝对坐标断言用 `level.getBlockState(pos)` 加 `assertTrue`。
- `Level.setBlock` 对相同的 BlockState 返回 `false`，设置结果用 `level.getBlockState` 等实际状态确认。
- 用例并行交错执行，且共享 server 级 SavedData：每个用例自建上下文、在 finally 里清理，保持执行顺序无关。
- 断言可观察结果：方块状态、掉落物、组件数据、实体属性。
- 测试跑在结构模板上，模板给初始状态：`/test` 在游戏内执行测试，`/test pos` 可以把玩家相对结构的坐标导出成可直接用的局部变量。

## 世界与维度

世界由测试服务器创建。依赖数据包自定义维度的用例取决于加载器的服务器接线；先在目标加载器上跑一个最小用例确认世界正常启动，再扩展场景。

## Fabric 的接线

- 无头运行：`-Dfabric-api.gametest`；结果写成 JUnit XML：`-Dfabric-api.gametest.report-file=<path>`，CI 直接读它。
- 运行入口是 `fabric-gametest`，测试类需要公共无参构造才能被发现。

## NeoForge 与 Forge 的接线

- 启动：Gradle 的 `gameTestServer` run config，即 `./gradlew runGameTestServer`，它带 `-Dneoforge.enabledGameTestNamespaces=<modid>`（Forge 是 `forge.enabledGameTestNamespaces`）。
- 该任务要求至少一个可用用例，先放置一个最小用例再运行。
- 其他 run config 下 GameTest 默认可用，在游戏里用 `/test` 命令跑，适合边看边调。
- 登记：`@GameTestHolder(<modid>)` 标在类上，类里 `@GameTest` 标注的方法才会被注册；`RegisterGameTestsEvent` 是可选的显式登记方式。方法签名是接收 `GameTestHelper` 的 `Consumer`，`@GameTest` 的参数（如 `setupTicks`、`required`）控制运行方式。

## 自截图回路

触发信号很明确：你正准备说“你按一下、截个图给我”。凡是结果只能靠眼睛判断的（姿势、模型、贴图、界面布局、动画节奏），先把这个回路搭起来再去调参数。

启动走启动配置文件 `.dsh/minecraft-dev/runs/<id>.json`，不在命令行拼参数：文件里写 `quickPlay.singleplayer`，再用 `mc_run` 的 `start` 传文件名 stem；插件把 `--quickPlaySingleplayer=<存档名>` 追加进构建的 JavaExec 任务，存档缺失时由同一目标的服务端生成一次。

- 单张或逐张取画面用 `mc_run shot`：`channel: "game"` 在游戏内调 `Screenshot.grab` 截取当前渲染目标，返回的图片直接交给模型，不必再看文件路径；客户端运行的 `auto` 就选它，非 Windows 也只有它。窗口通道（Windows）仍可用于任意进程，`print-window` 与 `screen` 可强制指定窗口后端。
- 要在测试时继续使用当前桌面，给 Windows 启动配置开启 `isolatedDesktop`：游戏在隐藏的独立桌面运行，不抢焦点，`auto` 截图走 `game` 帧缓冲；窗口通道会被拒绝。Gradle 任务运行会加 `--no-daemon`，以免复用用户桌面的 daemon 而把游戏窗口拉回当前桌面。其他平台忽略这个字段，照常启动。
- 要在一个镜头里连续拍多张（按 tick 自动切换姿势）才在模组代码里调 `Screenshot.grab` 插桩，配合 `mc_run exec` 取回结果。
- 开发开关通过环境变量驱动游戏 JVM，在游戏内用 `System.getProperty("x", System.getenv("X"))` 读取。
- 拍完调 `client.stop()` 结束客户端并释放 `run/` 与存档锁。

插桩点放在每 tick 的 `Minecraft.tick` HEAD：

- 关掉失焦自动暂停：`options.pauseOnLostFocus = false`，再 `client.setScreen(null)`，让窗口失焦后仍绘制手和物品。
- 用 `options.keyUse` / `options.keyAttack` 的 `setDown(true)` 驱动自己读按键的姿势状态；要让原版的“使用中”分支真正生效，还要 `player.startUsingItem(MAIN_HAND)`。
- 同一轮拍多个视角：`options.setCameraType(FIRST_PERSON / THIRD_PERSON_BACK / THIRD_PERSON_FRONT)`。
- `Screenshot.grab` 抓的是上一帧，在 tick 里调用正好落在刚渲染完的那一帧上。签名按版本不同：1.20–1.21.10 是 `grab(gameDirectory, name, client.getMainRenderTarget(), c -> {})`；1.21.11+ 与 26.x 多了降采样因子，26.2+ 的主渲染目标也移到 `client.gameRenderer.mainRenderTarget()`，即 `grab(gameDirectory, name, client.gameRenderer.mainRenderTarget(), 1, c -> {})`。写插桩时以目标版本源码为准，或直接用 `mc_run shot` 的 `game` 通道。

节奏：进世界后先等约 60 tick（区块没画完时画面是天空），每个姿势再等约 12 tick 让过渡权重收敛。

## 运行与取样

由 `mc_run` 启动的进程独立存活：`start` 返回进程已启动，进程持续运行到 `stop`。游戏进程按 run id 管理，启动后通过 run id 读取日志、调试端口与状态。

取样要等状态稳定。传送、平滑过渡、区块加载、窗口尺寸变化之后读到的是过渡中的值：先等一段时间再取值；两次取样不一致时，先检查取样时机，再检查改动本身。

`exec` 默认把片段放到游戏线程上执行，等待期间画面冻结。三种做法按顺序考虑：读一个值就返回的片段留在默认线程；会等或会睡的长任务用 `thread: "background"`；刚传送、刚改完方块这类需要等过渡稳定的，用 `afterMs` 在提交前等一段时间。

改世界状态用 `mc_run cmd`；它自动走可用的服务端命令通道，在服务端线程上排队执行并取回结果。

插件启动的进程由 run id 管理。IDE 或终端里手工启动的客户端，先发现 pid，再用该 pid 做热重载、取样或结束（`shot` 与 `exec` 都接受 `pid`）。

存档默认生成超平坦地形；`world` 可以指定 `flat: false` 换回普通地形，也可以给 `seed`、`gamemode` 与 `from`（复制一份已有存档）。

目标工程的事实——某个版本要哪个 JDK、某个打包产物要哪个加载器版本——从该版本的官方 `version.json` 与构建产物确认。

## 核对要点

- `quickPlay` 的存档名需要与可用存档一致；名字写错时客户端停在标题画面，截图是主菜单。
- 关闭失焦自动暂停后，画面正常且手和物品正常绘制。
- 进入世界后等待区块加载再取画面。
- 启动前确认上一个客户端已退出；存档锁释放后新的 `runClient` 才能启动。
- 拍摄“按住按键”的姿势时同时设置 `isUsingItem`，让它走原版“使用中”分支。

游戏自己写到 `run/screenshots/` 的截图可能没有扩展名；`mc_run shot` 会把它复制到输出路径（默认 `.png`）。读图前放进被版本控制忽略的构建目录；一轮多张时按姿势命名，回看时能一眼对上。
