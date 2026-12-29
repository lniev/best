# 宿主 SDK 与调用协议

[模块索引](../README.md) · [插件总览](README.md) · [清单](manifest.md) · [权限](permissions.md)

**SDK 源码已合入，下文签名细节供对照。** Web 与桌面共用页面调用语义，实际能力由宿主决定。`@best/plugin-sdk` 已有源码实现（`packages/plugin-sdk/src/` 下的 `channel.ts`、`frames.ts`、`subscriptions.ts`），共享工作台也有对应插件运行时。下文的接口与报文签名细节作为设计说明，具体导出与字段以 `packages/plugin-sdk` 及宿主 preload/桥接代码为准；下文末尾的 SDK 运行验收条件仍需在实际接入插件上单独核对。关闭最后一个面板后，宿主已受理的任务默认继续到结束。

## 页面、宿主与服务

| 参与方    | 负责                                                   | 边界                                                                         |
| --------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| 插件页面  | 展示数据，响应用户操作，订阅任务和按页读取结果         | 不接收 Best 登录令牌、宿主路径、进程句柄或完整聊天记录                       |
| Best 宿主 | 校验清单和来源，绘制可信确认界面，管理服务、任务和结果 | 不把外部账号凭据或未经授权的数据交给页面或模型。页面和模型均不能代替本人确认 |
| 随包服务  | 执行声明的操作，报告进度，响应取消                     | 只使用分配给当前任务的输入，不能调用任意宿主接口、访问其他任务资源或遍历目录 |

**现有边界。** 桌面主窗口启用沙箱与上下文隔离，关闭 Node 集成。仅在创建本机宿主时配置 preload，受控的个人 MCP 接口不供插件调用，见 `desktop/src/main/index.ts`、`desktop/src/main/local-host/index.ts` 和 `desktop/src/preload/index.ts`。宿主使用的 `@best/api-client` 和 `@best/auth-client` 也不能直接交给页面。

## 建立一次视图会话

1. 宿主从[安装记录](lifecycle.md)绑定当前用户、设备、安装、修订、并发版本、视图与可选会话。声明式卡片由 Best 绘制和分发动作，不加载插件脚本。独立打开的网页不分配 SDK 通道。
2. 自定义页面只有在隔离环境内才能握手。宿主核对最终来源、窗口实例、预期视图、一次性挑战与 `sdkMajor`。无法证明来源或实例时拒绝连接。主版本不兼容时提示更新。Web 建议使用独立的 `MessageChannel`，桌面建议以隔离桥转交同一协议。
3. 连接成功后，页面可查询显示信息与可申请能力。能力列表仅用于提示。宿主每次调用和交付前均按视图、动作、目标、归属及当前授权复核。页面不能通过请求体切换用户或安装。
4. 重载、导航、关闭、换号、撤权或安装版本变化使旧通道失效。宿主解除订阅、销毁页面引用、取消未受理的请求并拒绝向旧通道交付结果。新页面重新握手。已受理的任务按下文规则处理。

## 页面接口与宿主动作

`services.start` 和 `pages.open` **由宿主处理**，只在[清单](manifest.md)中声明。本人打开本地入口开始新对比时，桌面先核对 `local → services.start → reader`，新启动须经本人确认并检查就绪。打开 `onlineDetail` 时，宿主按 `pages.open` 解析绑定 `online`。若改用完整本地应用，则由宿主启动 `app` 并打开其就绪实例。页面没有指定网址、命令行或管理进程的接口。Web 不启动本机程序，也不探测本机端口。

下表列出页面使用的拟议接口。`connect` 返回客户端，其余方法通过该客户端调用。示例中的任务目标均为 `reader.compare`，仅传 `taskId` 时由宿主从任务记录解析目标并核权。

| 调用                                        | 返回或副作用                                            | 条件                                                                                        |
| ------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `connect({sdkMajor})`                       | 绑定当前视图的客户端                                    | 验证宿主、来源、实例、修订和协议                                                            |
| `context.get()`                             | 语言、主题、平台、当前视图、可申请能力及可选的 `taskId` | 不含原始设备标识、凭据、模型配置、聊天全文或路径                                            |
| `views.open({target})`                      | 请求打开指定视图，仅反馈是否打开                        | 核对 `views.open`，不接受任意 URL 或附加数据。示例中由宿主处理 `progress` 到 `local` 的点击 |
| `files.selectRead({target})`                | 一次性文件组引用 `ref` 和数量                           | 核对 `files.selectRead` 与范围 `pair`。本人主动选择，取消不产生引用                         |
| `services.call({target,input,requestId})`   | 本例受理后返回任务快照，含 `taskId`                     | 核对 `services.call`、服务实例就绪和输入契约。本例 `input` 为 `{fileGroupRef: pair.ref}`    |
| `tasks.lookup({target,requestId})`          | 查询原调用的受理结果，已受理时可恢复原任务              | 核对同一用户、安装修订、设备、目标操作和当前视图的 `tasks.observe` 权限                     |
| `tasks.get({taskId})`                       | 当前可见的完整状态快照                                  | 核对任务归属和 `tasks.observe`                                                              |
| `tasks.subscribe({taskId,after},fn)`        | 向回调交付较新快照，同步返回取消订阅函数                | 核对归属和 `tasks.observe`。取消订阅不停止任务                                              |
| `tasks.cancel({taskId})`                    | 取消中或已结束的快照                                    | 核对归属和 `tasks.cancel`。重复请求不重复停止                                               |
| `tasks.readResult({taskId,cursor?,limit?})` | 一页 `{items, nextCursor?}`                             | 核对归属与 `tasks.readResult`，仅成功且结果仍有效时可读                                     |
| `disconnect()`                              | 关闭页面通道                                            | 回收视图引用与未受理请求，保留已接管任务                                                    |

## 从选择文件到查看结果

下例运行在 `local` 页面。新建对比前，宿主已确认并检查服务就绪。重开已有任务只恢复状态和有效结果，无须为查看而重新启动原服务。页面负责渲染、绑定按钮和展示错误，示例省略组件实现。

```ts
import { connect } from "@best/plugin-sdk"

const best = await connect({ sdkMajor: 1 })
const ctx = await best.context.get()
const target = "reader.compare"
let detach: () => void = () => {}
let choosing = false
let pendingRequestId: string | undefined

async function showTask(taskId: string) {
  detach()
  const current = await best.tasks.get({ taskId })
  renderProgress(current)
  detach = best.tasks.subscribe(
    { taskId, after: current.seq },
    snapshot => renderProgress(snapshot)
  )
}

// 只响应本人点击“选择文件并对比”。
async function onCompareClick() {
  if (choosing || pendingRequestId) return
  choosing = true
  try {
    const pair = await best.files.selectRead({ target: "pair" })
    const requestId = crypto.randomUUID()
    pendingRequestId = requestId
    const task = await best.services.call({
      target,
      input: { fileGroupRef: pair.ref },
      requestId
    })
    pendingRequestId = undefined
    await showTask(task.taskId)
  } catch (error) {
    if (!best.errors.is(error, "TIMEOUT") && !best.errors.is(error, "DISCONNECTED")) {
      pendingRequestId = undefined
    }
    if (!best.errors.is(error, "CANCELLED")) showError(best.errors.message(error))
  } finally {
    choosing = false
  }
}

// 重开面板不会触发选文件或创建任务。
if (ctx.taskId) await showTask(ctx.taskId)

async function onStopClick(taskId: string) {
  await best.tasks.cancel({ taskId })
}

// 仅在任务成功后提供读取入口。没有下一页时不显示翻页按钮。
type ResultPage = Awaited<ReturnType<typeof best.tasks.readResult>>
async function onReadClick(taskId: string, cursor?: ResultPage["nextCursor"]) {
  const page = await best.tasks.readResult(
    cursor === undefined ? { taskId } : { taskId, cursor }
  )
  const next = page.nextCursor
  renderItems(page.items, next === undefined ? undefined : () => onReadClick(taskId, next))
}

function onViewClosed() {
  detach()
  best.disconnect()
}
```

`renderProgress`、`renderItems` 和 `showError` 由页面实现。`best.errors.is` 与 `best.errors.message` 分别用于判断错误码和取可展示的提示。除开始对比外，其余入口省略了错误处理，均按下表处理。页面可能来不及执行关闭回调，宿主必须独立检测窗口销毁。

`pendingRequestId` 仅示意当前页面如何保留未决标识。回执丢失时，先用有效连接调用 `best.tasks.lookup({target, requestId: pendingRequestId})` 查询已知标识。查明已受理就恢复原任务，查明未受理才解除等待并由本人决定下一步。若重载后没有原标识，从宿主任务列表找回。查询失败或状态不明时不能自动创建第二份任务。

## 请求、返回与取消

用户在 `local` 页面取消选取时，请求和响应如下。宿主不创建任务，也不返回文件组引用。

```json
{
  "requestId": "select-1",
  "method": "files.selectRead",
  "params": { "target": "pair" }
}
```

```json
{
  "requestId": "select-1",
  "ok": false,
  "error": { "code": "CANCELLED", "message": "已取消选择" }
}
```

成功响应为 `{requestId, ok: true, data}`。宿主验证方法、参数、大小、并发和时限。普通请求由 SDK 生成外层 `requestId`。同一通道重复收到相同标识和参数时只处理一次，不能再次弹出选择器。关闭前未受理的请求按标识取消，丢弃迟到回包。

**创建任务。** SDK 将 `services.call` 的调用方标识提升到外层 `requestId`，`params` 仅保留 `target` 和 `input`。宿主按用户、安装修订、设备、目标操作和标识去重。同一标识与输入只返回经核权的原任务状态，不再次消费文件引用。换参拒绝。换新标识也不能复用已经消费的引用。

**查询受理结果。** `tasks.lookup` 是一次独立查询，外层是 SDK 为本次查询生成的标识，`params.requestId` 是待查的原调用标识。重连不改变原操作的去重范围。即使持有标识，也必须通过任务归属与 `tasks.observe` 检查。超时和断线均不能证明操作失败。

| 建议错误码                         | 页面处理                                                             |
| ---------------------------------- | -------------------------------------------------------------------- |
| `CANCELLED` / `DENIED`             | 停止本次动作，不连续弹窗。取消选取和停止已受理任务分开处理           |
| `UNSUPPORTED` / `NOT_READY`        | 说明所需平台、能力或[服务状态](services.md)，仅给出已声明的替代入口  |
| `INVALID_REQUEST` / `CONFLICT`     | 提示参数或版本问题，不暴露内部栈，不用同一标识换参重发               |
| `STALE_CONTEXT` / `ACCESS_REVOKED` | 清除旧引用与敏感内容，重新核权。恢复访问前不得展示旧数据             |
| `TIMEOUT` / `DISCONNECTED`         | 必要时重新握手，先查已知任务或受理结果，由本人决定下一步，不自动重放 |
| `RESULT_EXPIRED`                   | 提示结果已清理，可由本人重新选择文件，不能暗中重跑                   |

## 以宿主受理为界

文件组引用只在原用户、设备、安装修订、视图会话和用途内有效，不写入消息、持久设置或日志。**宿主完成权限复核、登记任务并将必要的只读输入绑定给该任务后，才算受理。** 页面收到回执的时间不影响这一判定。关闭与受理并发时，按宿主实际完成的步骤处理。

| 发生的事                                   | 宿主如何处理                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 选取中、选完尚未提交或已提交尚未受理时关闭 | 取消选择或未受理的请求，销毁页面引用，不启动对比                                                         |
| 已受理后关闭最后一个面板                   | 销毁页面通道与视图引用。任务只保留对已确认两份输入的独占只读访问，默认继续到结束，不继承整个页面权限     |
| 任务需要新增授权                           | 暂停并显示“等待确认”。只能回到可信界面由本人决定，超时按拒绝处理。后台任务不能自行再开选择器或访问新文件 |
| 重开面板或查看历史                         | 重新核权。面板重新握手并恢复快照，历史仅展示允许的状态。均不重放 `reader.compare`                        |
| 本人停止、停用插件、撤权、换号或退出账号   | 停止受影响任务，释放引用，拒绝迟到结果。不连带停止其他独立任务                                           |
| 退出 Best 或进程崩溃                       | 首版建议停止受影响的本机任务，无法核实结果时标为中断。下次启动先查状态，不自动重放                       |

建议状态为 `queued`、`running`、`waiting_user`、`cancelling`、`succeeded`、`failed`、`cancelled`、`interrupted`。最后四种是终态。停止请求只表示开始取消，确认停止成功才能显示已取消。缺少进度时只显示正在处理，不虚构百分比。

### 订阅、补序与重连

```json
{
  "event": "task.updated",
  "data": {
    "taskId": "compare-42",
    "seq": 8,
    "state": "running",
    "progress": { "completed": 6, "total": 10 },
    "label": "正在对比第 6 段"
  }
}
```

宿主维护每个任务单调递增的 `seq`。页面先用 `tasks.get` 取快照，再以该快照的 `seq` 作为 `after` 订阅。SDK 向回调交付事件中的 `data`。只交付同一任务更新的快照，忽略重复和旧序号。若查询与订阅之间已有更新、出现缺序或重连，补取最新完整快照并从新序号继续，不要求逐条回放中间事件。

原消息卡、工作区面板和任务列表共享宿主管理的状态，各自只显示有权查看的摘要。服务只能上报分配给它的任务。仅有任务标识无法跨账号、跨设备读取文件或差异。

### 分页读取与回收

只在任务成功后读取结果。首屏省略 `cursor`，后续传上一页的 `nextCursor`，缺省表示已到末页。可用 `limit` 请求页大小，具体限额待定。每页都要复核原用户、安装修订、设备、任务归属及当前视图对目标操作的读取权限。每项仅含差异类别、段落定位和本机展示所需片段。宿主内部解析 `localRef`，不向页面暴露本机地址或全局下载链接。

建议任务结束即释放输入。没有视图和运行任务后可回收服务。结果单独放在[宿主管理的临时空间](storage.md)，原服务退出后，有权用户仍可查看有效结果。建议在本次登录期间保留，可由本人提前清理或主动另存。具体期限待定，不承诺永久保存或退出应用后继续运行。

## 服务通信与 AI 边界

文件服务建议通过独立于页面 SDK 的桌面受控通道接收 `run`、`cancel`，上报 `ready`、`progress`、`result` 或 `error`。宿主核对实例与任务，限制输入输出大小、超时和并发，拒绝额外路径与任意命令。旧实例的迟到回包不能交给重启后的新任务。完整 Web 应用由桌面在就绪后隔离加载，见[桌面服务](services.md)。

无网络需求的包内页面默认禁止外部网络与导航。接触本机文件或差异的页面和服务不得自行外发。首版建议不开放通用的 `execute(command)`、`fetch(url)`、`getChatHistory()` 或可绕过确认的 `tools.call()`。

AI 使用插件声明的技能或绑定工具仍遵循[逐次确认](permissions.md)。本人先逐项启用工具，执行前确认目标和参数，结果交给模型前另行确认内容与接收方。插件不能伪造助手消息、工具完成事件或用户确认。`document-compare` 完整清单没有声明让 AI 解读差异的能力，页面不显示该操作。

## 验收预期

1. Web 可打开已部署应用，独立打开时没有 SDK。点击本机入口不访问回环地址、不启动程序。在线页复用本地请求应被拒绝。
2. 取消选取不建任务。选择中停用插件，旧页面收不到引用。双击开始只建一项，丢失回执后按原标识查询仍指向同一任务。未获观察权限时查询被拒绝。
3. 受理前关闭不执行，受理后关闭继续。需要新增授权时等待本人。重开、缺序或乱序不回退进度，也不重放对比。
4. 停止或撤权后不交付迟到结果。换号、换设备或更换修订不能凭原标识读取结果。重启应用不自动恢复执行。
5. 原服务退出后仍能分页读取有效结果。结果已清理时提示过期，不重新启动服务。

以上是设计验收条件，尚未进行 SDK 运行验收。
