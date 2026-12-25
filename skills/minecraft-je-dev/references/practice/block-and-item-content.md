# 方块与物品的内容实现

注册后还需要处理以下内容才能让方块与物品可见、可用：模型与显示变换、剔除、掉落时机、交互拦截。

## 模型

- 方块模型需要写 `"parent": "minecraft:block/block"` 才有 display 变换；缺少时，物品栏、手持与掉落形态都按原始模型尺度渲染，看起来“物品特别大”。
- 物品模型可以直接 `{"parent": "<modid>:block/<id>"}`，复用方块模型。
- 不满格的方块（祭坛、底座、盆栽）在 `Properties` 上调用 `noOcclusion()`，邻居朝它的面保留渲染，缝隙不会露出空洞；碰撞箱与选择框由 `getShape` / `getCollisionShape` 控制。
- UV 是 0..16 的归一化坐标，与贴图像素尺寸无关：16×16 与 64×64 的贴图都按 0..16 写。
- 物品通常只做图标：16×16 PNG 加 `item/generated` 与 `layer0`。1.21.4 起可通过 `items/<id>.json` 加 `minecraft:display_context` 在图标与 3D 模型之间按上下文切换；1.20.1 与 1.21.1 的物品栏与手里共用同一个模型。

## 掉落

先看原版 `ServerPlayerGameMode.destroyBlock` 的顺序：

```java
BlockState s2 = block.playerWillDestroy(level, pos, state, player); // 唯一能拿到 player 的钩子
boolean removed = level.removeBlock(pos, false);
if (this.isCreative()) return true;                                  // 创造模式到此结束
ItemStack tool = ...;
block.playerDestroy(level, player, pos, s2, blockEntity, tool);      // 只有生存模式走到
```

由此：

- 创造模式破坏任何方块，原版都不掉落。自己的方块若在移除钩子里 `popResource`，创造模式也会掉，需要自己判断。
- 想按“谁破坏的”决定掉落，在 `playerWillDestroy` 里得出结论并写到方块实体上；`onRemove` / `preRemoveSideEffects` 不接收 player。
- 爆炸与活塞不会调用 `playerWillDestroy`，正好用来区分玩家拆除与被动移除。
- 破坏后保留内容（潜影盒式）的钩子随版本变化：26.3 用 `BlockEntity.preRemoveSideEffects(BlockPos, BlockState)` 加 `TypedEntityData.of(...)`；1.21.x 用 `Block.onRemove(...)` 加 `BlockEntity.saveToItem(stack, registryAccess())`；1.20.1 用 `saveToItem(stack)`。放回去时 `BlockItem.updateCustomBlockEntityTag` 会自动灌回。
- 给方块设 `noLootTable()`（26.3）或放一张空战利品表（旧版），避免掉落空方块或刷缺失战利品表的日志。

## 交互

原版 `useItemOn` 先问方块（`blockState.useItemOn`），物品的 `useOn` 排在后面。门、拉杆、箱子、骑乘与喂食的右键交互需要同时处理物品层与加载器事件层。

- 物品层：覆写 `useOn` / `interactLivingEntity`，处理自己的方块与实体。
- 加载器事件层：抢在方块之前取消。Fabric 用 `UseBlockCallback` / `UseEntityCallback` 返回 `InteractionResult.SUCCESS`；Forge 与 NeoForge 在 `PlayerInteractEvent.RightClickBlock`、`EntityInteract` 里 `setCanceled(true)` 并 `setCancellationResult(SUCCESS)`。

副手的判据：一次点击原版只问一只手，条件写成“该手是它，或该手为空且另一手是它”。
