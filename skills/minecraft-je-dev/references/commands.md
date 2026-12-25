# 自定义游戏命令与参数类型

Minecraft 命令由 Brigadier 命令树描述，在服务端注册。客户端会收到同一棵树的序列化副本，用于输入解析、语法高亮和本地补全；因此自定义参数类型不仅要在服务端能解析，还要能在客户端重建实例。

## 命令树

- 用 `Commands.literal` 组成子命令，用 `Commands.argument` 声明参数，`.then` 添加子节点，`.executes` 挂载叶子节点的执行逻辑。
- 命令没有“可选参数”。参数可选时，把 `.executes` 挂在参数之前的节点上，再挂参数子节点，例如 `save` 与 `save [name]` 是两个执行分支。
- `.then` 可以挂字面量或参数。固定选项适合用字面量分支；需要把输入解析成领域对象、给出专用错误或定制补全时，适合定义参数类型。
- 子命令可以提供返回 `ArgumentBuilder<CommandSourceStack, ?>` 的工厂方法，再由父节点 `.then` 组合。命令树如何划分文件或类不影响 Brigadier，集中注册或每个子命令一个类都可以。

```java
public static ArgumentBuilder<CommandSourceStack, ?> build() {
  return Commands.literal("home")
      .then(Commands.literal("list").executes(HomeCommands::list))
      .then(
          Commands.argument("name", StringArgumentType.word())
              .suggests(HomeCommands::suggestNames)
              .executes(HomeCommands::teleport));
}
```

## 注册

服务端命令在服务端命令注册事件里挂到 dispatcher。集成服务端与专用服务端都会触发该事件；两种环境共用同一套注册代码，需要区分时读取 `CommandSelection`。纯客户端命令走各自的客户端注册路径，不经过服务端命令树同步。

| 加载器与版本     | 命令注册                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| Fabric           | `CommandRegistrationCallback.EVENT.register((dispatcher, context, selection) -> ...)`，来自 `fabric-command-api-v2` |
| Forge 1.20.1     | Forge 总线的 `RegisterCommandsEvent`，取 `getDispatcher()`、`getBuildContext()`、`getCommandSelection()`            |
| NeoForge 1.21.1+ | NeoForge 总线的 `RegisterCommandsEvent`，取同样的三个对象                                                           |

共用注册代码会在专用服务端运行，其中引用客户端类会在专用服务端加载失败。命令树会同步给客户端，自定义参数类型需要客户端也有同 ID 的注册；需要兼容未安装模组的原版客户端时，可以改用原版参数类型接收字符串，再在服务端执行器中解析。

注册回调可能在服务端启动和数据包重载时多次触发，每次以当前传入的 dispatcher 和 `CommandBuildContext` 为准。依赖注册表的参数类型用回调传入的上下文构造。

## 参数类型

原版参数类型已经随命令树同步，无需额外注册：`StringArgumentType` 的 `word`、`string`、`greedyString`，以及整数、布尔、坐标、实体等。`greedyString` 会吃掉命令剩余全部输入，只能作为最后一个参数；`word` 不能包含空格，`string` 支持引号。

自定义 `ArgumentType<T>` 适用于需要返回结构化值、支持自定义语法或提供专用错误信息的场景。核心是 `parse`、`getExamples` 和可选的 `listSuggestions`：

```java
public final class HomeSelectorArgument implements ArgumentType<HomeSelector> {
  public static final SimpleCommandExceptionType ERROR_INVALID =
      new SimpleCommandExceptionType(Component.literal("Invalid home selector"));

  public static HomeSelectorArgument homeSelector() {
    return new HomeSelectorArgument();
  }

  public static HomeSelector get(CommandContext<CommandSourceStack> context, String name) {
    return context.getArgument(name, HomeSelector.class);
  }

  @Override
  public HomeSelector parse(StringReader reader) throws CommandSyntaxException {
    int start = reader.getCursor();
    String raw = reader.readString();
    HomeSelector selector = HomeSelector.tryParse(raw);
    if (selector == null) {
      reader.setCursor(start);
      throw ERROR_INVALID.createWithContext(reader);
    }
    return selector;
  }

  @Override
  public Collection<String> getExamples() {
    return List.of("base", "#nearest", "#all[limit=3]");
  }
}
```

解析相关的机制：

- `parse` 也可能在客户端本地执行，用于语法检查或补全预演，且入参只有 `StringReader`。解析结果只依赖字符串，不依赖世界、玩家或注册表，两端的结果才会一致。
- 依赖执行者或世界状态的查找与校验放在执行阶段：用 `get(context, name)` 取出值，再结合 `context.getSource()` 处理。解析通过的值到执行时可能已经失效，权限与存在性可以在执行器里确认。
- 解析失败时恢复 `StringReader` 游标到出错位置，再抛 `createWithContext(reader)` 的异常，错误位置才会落在正确的输入片段上。`SimpleCommandExceptionType` 与带参数的 `DynamicCommandExceptionType` 都用于生成 `CommandSyntaxException`。
- `StringReader` 提供 `readString`（处理引号）、`readUnquotedString`、`readInt` 等读取方式；自定义语法可以直接基于它分段解析。遇到非法输入时抛 `CommandSyntaxException`，避免 `InvalidPathException` 之类的运行时异常直接落到命令层。
- `getExamples` 会出现在命令帮助中；没有自定义补全时，`listSuggestions` 使用接口默认实现。

## 参数类型的序列化

客户端按命令树中携带的参数类型 ID 还原参数实例，服务端也要按参数类找到对应的 `ArgumentTypeInfo` 来打包。只实现 `ArgumentType` 而不注册会出问题：服务端发送命令树时按类查不到序列化器会抛 `IllegalArgumentException`，客户端缺少注册则无法反序列化该参数。

类型没有实例差异时可以用 `SingletonArgumentInfo.contextFree(HomeSelectorArgument::new)`；需要 `CommandBuildContext` 才能构造时用 `contextAware`。类型带配置（范围、单选/多选、允许的模式等）时，配置要随 Template 一起序列化：

```java
public static final class Info implements ArgumentTypeInfo<HomeSelectorArgument, Info.Template> {
  @Override
  public void serializeToNetwork(Template template, FriendlyByteBuf buf) {
    buf.writeBoolean(template.single);
  }

  @Override
  public Template deserializeFromNetwork(FriendlyByteBuf buf) {
    return new Template(buf.readBoolean());
  }

  @Override
  public void serializeToJson(Template template, JsonObject json) {
    json.addProperty("single", template.single);
  }

  @Override
  public Template unpack(HomeSelectorArgument argument) {
    return new Template(argument.single);
  }

  public final class Template implements ArgumentTypeInfo.Template<HomeSelectorArgument> {
    final boolean single;

    Template(boolean single) {
      this.single = single;
    }

    @Override
    public HomeSelectorArgument instantiate(CommandBuildContext context) {
      return new HomeSelectorArgument(single);
    }

    @Override
    public ArgumentTypeInfo<HomeSelectorArgument, ?> type() {
      return Info.this;
    }
  }
}
```

`unpack`、`instantiate`、网络读写和 JSON 输出描述的是同一个参数实例，客户端据网络数据重建的解析器配置要与服务端一致。网络读写的顺序对应，传输重建解析器所需的状态。`contextFree` 只在所有实例等价时能还原相同解析器；有实例差异时，差异需要进入 Template。

注册需要同时存在于物理客户端与服务端：

| 加载器与版本     | 参数类型注册                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fabric           | `ArgumentTypeRegistry.registerArgumentType(id, MyArgument.class, info)`，放在 `ModInitializer` 这类双侧初始化入口；Fabric API 同时维护按类查找的映射和 `BuiltInRegistries.COMMAND_ARGUMENT_TYPE` |
| Forge 1.20.1     | `DeferredRegister<ArgumentTypeInfo<?, ?>>` 使用 `ForgeRegistries.Keys.COMMAND_ARGUMENT_TYPES`，注册 `() -> ArgumentTypeInfos.registerByClass(MyArgument.class, info)`                            |
| NeoForge 1.21.1+ | 同上，但注册表键用 `BuiltInRegistries.COMMAND_ARGUMENT_TYPE`；`ArgumentTypeInfos.registerByClass` 由加载器提供补丁                                                                               |

`ArgumentTypeInfos.registerByClass` 在 Forge/NeoForge 上是加载器补丁暴露的方法，原版中对应映射私有；Fabric 的 `ArgumentTypeRegistry` 已代为登记按类查找的映射。1.20.1 与 1.21.1 的资源位置类型是 `ResourceLocation`，26.1 起是 `Identifier`，这是注册代码最常见的版本分支点。

## 补全

补全有两种来源：

- 参数类型自身的 `listSuggestions`：补全需要在解析过程中理解自定义语法时放在这里，例如在 `#all[name=|]` 的等号后补名称、补选项键、补闭合括号。它在客户端本地执行时，`context.getSource()` 可能是 `ClientSuggestionProvider` 而不是 `CommandSourceStack`。
- 参数创建器上的 `.suggests(provider)`：候选项依赖服务端实时状态（在线玩家、当前世界的对象、磁盘文件等）时使用。未注册到 `SuggestionProviders` 的提供器会以“询问服务端”的方式在服务端计算，因此提供器里可以访问服务端数据。

`listSuggestions` 在客户端本地运行时没有服务端状态可查。需要根据世界对象本地补全时，客户端持有一份服务端同步来的只读投影，由服务端在进入世界、切换维度或对象变化时维护；不在投影中的数据直接返回空建议即可。服务端实时数据放在 `.suggests` 提供器里。

补全相关的机制：

- `SuggestionsBuilder` 的起点是当前参数 token 在整条输入中的位置，不是整条命令的 0。解析自定义语法时可以从 `builder.getInput()` 新建 `StringReader`，把游标放到 `builder.getStart()` 再解析；需要替换输入中更前面的片段时用 `builder.createOffset(...)`。
- `SharedSuggestionProvider.suggest(collection, builder)` 会按 `builder` 的剩余输入过滤候选项。
- 补全时用户输入可能不完整或非法。解析失败后仍可基于已解析出的前缀给出后续建议；无法给出时返回 `Suggestions.empty()`。
- 只想给字符串参数提供候选项时，可以在 `StringArgumentType` 参数上挂 `.suggests(provider)`，不必单独定义参数类型。

## 权限、执行与反馈

- `.requires(source -> ...)` 控制节点能否进入以及能否执行，适合命令级权限。命令内部涉及具体对象、世界或操作的权限仍在执行器里检查；解析阶段不接触世界。
- 执行器返回 `int`：成功返回非零，失败返回 `0`。这个值会传给命令方块与 `/execute store result`。
- 执行结果通过 `CommandSourceStack` 返回。成功用 `sendSuccess(Supplier<Component>, boolean)`，第二个参数决定是否广播给其他管理员并写入管理员命令日志；失败用 `sendFailure(Component)`。消息采用 `Component`。
- 参数错误或需要标准红字错误时可以抛 `CommandSyntaxException`；执行器里可预期的业务失败也可以 `sendFailure` 并返回 `0`。运行时异常的堆栈属于日志信息。
- 长耗时操作会占用服务端命令线程。可以先返回受理结果，完成后再向原 `CommandSourceStack` 反馈，同时考虑玩家已断开的情况。

## 验证要点

- 解析与补全可以脱离游戏用 `StringReader` 和 `SuggestionsBuilder` 单测：覆盖完整输入、不完整输入、非法输入与游标位置。
- 游戏内可以检查 `/help` 中的语法与示例、补全位置、执行失败时的消息，以及 `/execute store result` 得到的 `1` 或 `0`。
- 用真实客户端与会话连线一次，可以发现只注册服务端参数类型、遗漏客户端时的命令树同步问题。
- 专用服务端控制台适合检查权限路径与控制台反馈。
