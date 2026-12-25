# JDK 与 Gradle 工具链

一次构建里可能同时需要多个 Java 大版本：游戏本身一个，构建插件（映射生成、数据生成）可能另一个。它们由 Gradle toolchain 协调。

## 需求从哪来

- 游戏本身：该 Minecraft 版本文档里的 `javaVersion.majorVersion`。用 `mc_versions` 工具查询目标版本。
- 构建插件：NeoForge 的映射生成一类任务可能要求比游戏更低的版本。只装游戏需要的那个会报 `Cannot find a Java installation ... languageVersion=<N>`。
- 工具链缺失时 Gradle 会把 JDK 自动下载到 `~/.gradle/jdks/`，runClient 就用它启动。

## 为单次构建指定本机 JDK

```sh
./gradlew :<target>:runClient \
  -Porg.gradle.java.installations.auto-detect=false \
  -Porg.gradle.java.installations.auto-download=false \
  -Porg.gradle.java.installations.paths=<jdk 路径>[,<另一个 jdk 路径>]
```

- 三个属性一起配置：关闭 `auto-download` 与 `auto-detect`，并在 `paths` 里以逗号分隔列出这次构建需要的大版本。
- 生效证据：`--info` 日志里出现 `Starting process 'command '<jdk>/bin/java'`。
- 长期固定时写到用户级 `~/.gradle/gradle.properties`；仓库的 `gradle.properties` 只放可共享的设置。

## 未探测到 JDK

报 `Toolchain download repositories have not been configured`，说明既没探测到需要的 JDK，也没有配置下载源。

- 探测范围由 `org.gradle.java.installations.paths` 与常见安装位置共同决定；IDE 自带的运行时（例如 JetBrains 的 `jbr`）不一定在范围内，需要显式列上。
- 自动下载需要仓库级 `settings.gradle.kts` 里的 foojay resolver 配置。

## 原生崩溃

`0xC0000374`（STATUS_HEAP_CORRUPTION）、退出码 `-1073740940`、不产生 `hs_err` 文件：这类是 JVM 原生层崩溃。先在相同条件下重跑确认能稳定复现，再定位崩在哪个阶段（渲染、贴图图集、音频初始化），然后检查该阶段涉及的本地库。更换 JDK 厂商或补丁版本后需要在相同场景重新验证。
