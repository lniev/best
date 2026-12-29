# 平方计算示例

在 Best 中选择 [squares](../../examples/squares/) 整个目录导入。目录里只有清单、HTML、CSS 和打包后的普通脚本。这里的 TypeScript 和构建工具只供作者使用。

主区和聊天面板共用 `main`。从聊天消息明确发起时，宿主可将受理后的任务关联到 `progress` 卡片。任务和确认都由 Best 管理。仅安装示例不会运行计算，未注册 `math.squares` 或无操作权限时，页面提示不可用。

## 离线重建

从仓库根执行。需要已安装的工作区依赖和本地 esbuild。以下命令使用仓库已锁定的 esbuild 0.28.2 路径；若布局不同，将最后一个参数改为该模块的本地目录。

```sh
node packages/contracts/node_modules/typescript/bin/tsc -p packages/contracts
node packages/plugin-sdk/node_modules/typescript/bin/tsc -p packages/plugin-sdk
node docs/design/plugins/example-sources/squares/build.mjs node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild
```

`page.ts` 从 `@best/plugin-sdk` 导入公开 API。构建脚本用本地已编译的 SDK 入口做类型检查和浏览器 IIFE 打包，检查无外部导入，再用共享包校验器验证实际目录。通过后更新 `ui/main.js` 并打印包大小与摘要。不要手改打包产物或将源码、源码映射复制进导入目录。

## 验证流程

- 在已获准的隔离宿主注册 `createSquaresAdapter({ batchSize: 4, confirmAfter: 8 })`。页面发起 `math.squares` 时只传整数 `count` 和随机请求号。宿主独立核权。
- 输入 24，点击“开始计算”，按 Best 提示确认。完成前 8 项后，在宿主任务面板确认继续或点击页面的“停止计算”。等待实际终态再判断是否停止。
- 任务受理后可以关闭页面。从任务列表或原卡片恢复时，只订阅原任务。结果可用时点击“查看结果”，前 20 项以 20² = 400 结束，下一页以 24² = 576 结束。清理结果后不能再翻页。
- 若受理回执超时，页面会查询原请求。仍不明确时点“查询受理状态”，断开后从任务列表核对。不会自动补发计算。
