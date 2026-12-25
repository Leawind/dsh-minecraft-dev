# 核对原版与依赖的真实签名

版本之间签名会变，改动依赖某个类或方法之前，从本机缓存读取目标版本的真实源码或字节码。

## 先确认在哪找

- Gradle 模块缓存：`~/.gradle/caches/modules-2/files-2.1/<group>/<module>/<version>/<sha1>/`。同一坐标下的 `-sources.jar` 就是该库源码，是最可靠的一手材料，与加载器无关。
- 重映射后的 Minecraft 构件由构建插件放在项目里，位置随插件不同：Loom 项目在 `.gradle/loom-cache/`（`minecraftMaven/` 是 Minecraft 构件，`remapped_mods/` 是重映射后的模组依赖）；ModDevGradle、ForgeGradle 这类项目不在那里，先看 `build/` 下对应插件的目录，或以该插件的文档为准。
- 缓存里可能同时存在多个版本，以目录名里的版本号为准。

## 读源码还是读字节码

- 只确认方法名、参数类型、返回类型、可见性：用 `javap -classpath <jar> <FQCN>` 直接读取类文件。
- 要看实现顺序、抛出的异常、调用点（决定 Mixin 注入位置）：读 `-sources.jar` 里的源码。
- `javap` 不在 PATH 时用 `$JAVA_HOME/bin/javap`，或用项目 toolchain 那个 JDK 的 `bin`。

## 未混淆版本

从 26.1 开始的正式版与快照均未混淆，官方版本文档中的 `client_mappings` 为空。由此：

- yarn 与 mojmap 只适用于 1.21.11 及更早；26.x 的类名、方法名就是发布名。
- 版本是否需要映射以版本文档中的 mappings 为准：清单里同时有两代周版本快照，`25w46a` 有映射，`26w14a` 没有。

不确定某版本属于哪一代时用 `mc_versions` 工具查，它报的混淆字段来自官方清单与版本文档。

## 拿到签名之后

- Mixin 的 `target` 写 `javap` 给出的完整描述符，可以消除重载歧义。
- 覆写原版方法前确认可见性与参数类型完全一致；类型不同时定义的是新方法。
