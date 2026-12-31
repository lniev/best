# Everon 桌面自动化测试

从仓库根目录运行。需要 Node.js 22.12 或更高版本、项目指定的 pnpm 和可交互的图形桌面。首次使用先执行 `pnpm install`。首次构建可能需要下载 Electron 或准备本机运行时，无需单独安装 Playwright 的浏览器。

默认按改动选择相关流程。以下命令各自独立，已有最新构建时可以直接运行对应的文件或 JSON 场景。

```sh
# 首次运行或桌面端及其依赖发生变化时，只更新构建
pnpm --filter desktop... --if-present run build

# 按需选择聊天终端或文件变更流程
node --test test/desktop/specs/thread-terminal.e2e.mjs
node --test test/desktop/specs/turn-changes.e2e.mjs

# 只改 JSON 就能运行另一个场景，使用现有构建
pnpm test:desktop:scenario test/desktop/scenarios/conversation.json
pnpm test:desktop:scenario test/desktop/scenarios/interruptions.json
```

需要完整桌面回归时，运行 `pnpm test:desktop` 构建并串行执行全部用例，或用 `pnpm test:desktop:run` 复用最新构建。

运行时会打开真实窗口。用例串行执行，测试期间请保持桌面解锁，不要切换焦点。模拟 Agent 的用例依赖 Everon 的本机项目能力，仅在 macOS 11 及以上执行，其他平台会标记为跳过。根目录的 `pnpm test` 和 `desktop/test` 中原有的 Vitest 单测不启动这套验收。

## 直接用 JSON 验收

复制[正常对话](desktop/scenarios/conversation.json)或[异常中断](desktop/scenarios/interruptions.json)，编辑后运行 `pnpm test:desktop:scenario 文件路径.json`。文件路径相对于当前工作目录，也可使用绝对路径。每次启动时读取一次文件，改完重新运行即可。示例场景会在主聊天发送第一条消息，再到侧边聊天请求审批。

```json
{
  "turns": [
    {
      "prompt": "展示项目进度",
      "reply": "正在逐字展示今天的项目进度，第一项已经完成。",
      "stream": { "chunkSize": 1, "intervalMs": 70 }
    },
    {
      "chat": "side",
      "prompt": "检查侧栏功能",
      "approval": { "command": "pnpm check", "decision": "allow", "delayMs": 500 },
      "reply": "已完成 **侧栏检查**。",
      "expectText": "侧栏检查"
    }
  ]
}
```

运行器按 `turns` 的顺序在对应输入框发送消息，根据当前轮次核对状态、回复、用量与文件结果，自动保存截图。主侧聊天分别累计 Token，共用同一份临时项目。要模拟较慢审批，可以将 `delayMs` 改为 `30000`，运行器会等待 30 秒再检查任务仍处于「等待确认」并点击。

| 每轮配置 | 用法 |
| --- | --- |
| `chat`、`prompt` | 默认 `main`，也可指定 `side`。每轮用唯一的纯文本提问，主侧合计不可重复。去除父会话历史后精确匹配。`/compact` 和 `/usage` 留给适配器。 |
| `reply`、`expectText` | 默认核对回复全文。回复含 Markdown 时用 `expectText` 指定渲染后可见的文字片段。拒绝、失败和停止可省略 `reply`。 |
| `stream` | 省略时一次返回。传 `{}` 按 Unicode 码点逐字返回，默认每 60 毫秒一段。用 `chunkSize` 和 `intervalMs` 调整。首尾分片间隔达到 800 毫秒时，额外检查执行中已有可见回复并截图。 |
| `approval` | `command` 仅用于展示。运行器核对任务 ID、工具和命令后，按 `decision` 点击 `allow`（仅本次允许）或 `deny`（拒绝）。可选 `delayMs` 为 0 到 60000 毫秒。拒绝后返回 `deniedReply` 或默认拒绝提示，跳过写入。 |
| `edits` | 每项含项目内相对路径 `path` 和文本 `before`、`after`。同轮路径唯一。通过审批后真正写入临时文件，拒绝时核对文件未变。 |
| `usage` | 必填单轮 `input`、`output` 及当前窗口 `used`、`size`。可选 `cached` 已计入输入，默认 0。`decodeMs` 为本轮解码毫秒数，最小 50，用于核对输出速度。仅正常完成且未拒绝的轮次可配置。 |
| `compact` | 需同时配 `usage`。用 `mode` 选择触发方式，`usage.used` 是压缩前读数，`after` 是压缩后读数，须小于前者。可选 `messages` 默认 2，`delayMs` 默认 400。 |
| `outcome` | 默认 `complete`。用 `network` 返回模拟的连接重置错误，`disconnect` 让模拟进程退出，`cancel` 等待运行器点击「停止生成」。配置的 `reply` 会在中断前输出。前两项显示「失败」，主动停止显示「已停止」。 |

### 压缩和用量

- `auto` 模拟 Kimi 在回答过程中主动压缩。运行器核对本轮的压缩完成提示和更新后的窗口。
- `manual` 等回复结束后点击「上下文用量 → 立即压缩上下文」，由桌面端发送 `/compact`。
- `threshold` 开启应用的自动压缩并等待真实调度。用量须达到界面阈值，当前为 90%。同一会话再次触发前，先提供一轮低于阈值的读数。其他模式下，运行器会关闭隔离实例的阈值开关，避免重复触发。

模拟进程用 ACP 事件和 `/usage` 返回窗口与会话累计数，在隔离用户目录写入 [Kimi 计量记录](desktop/fixtures/kimi-usage.cjs)供应用核对缓存和解码速度。压缩只更新窗口占用，不重复计费。这里验证协议、调度与展示，不衡量真实模型的速度或摘要质量。

### 临时场景与长期回归

临时 JSON 放在 `test/desktop/artifacts/` 下本次单独创建的目录，用完清理。核心场景保存在 `test/desktop/scenarios/`，在 [scenarios.e2e.mjs](desktop/specs/scenarios.e2e.mjs) 注册后才会加入整套回归。文件格式、未知字段、重复提问、越界路径和不合理的用量会在 Electron 启动前由[场景校验](desktop/support/scenario.mjs)检查。

## 覆盖范围

| 用例 | 验证内容 |
| --- | --- |
| [设计规范](desktop/specs/design.e2e.mjs) | 主题切换、实际字重、会话选中态、文件预览、键盘焦点、示例撤销和窄栏同名文件 |
| [本机对话](desktop/specs/turn-changes.e2e.mjs) | 模拟 Agent 修改临时项目，主聊天展开文件并打开 Diff，侧边聊天修改另一份文件，通过真实确认窗口撤销主聊天修改，逐个核对磁盘内容 |
| [主侧聊天场景](desktop/scenarios/conversation.json) | 分片、审批允许与拒绝、缓存、输出速度、手动压缩、Agent 主动压缩和应用阈值压缩 |
| [异常中断场景](desktop/scenarios/interruptions.json) | 请求失败、进程断开、主动停止、保留部分回复、恢复后继续发送 |
| [聊天终端与 MCP](desktop/specs/thread-terminal.e2e.mjs) | 实际启动两个 PTY 和一个临时回环服务，模拟 ACP 客户端调用真实 MCP，校验命令、端口、服务 ID、按终端读取和跨聊天拒绝 |

单独验收终端可在已有最新构建时运行 `node --test test/desktop/specs/thread-terminal.e2e.mjs`。该用例在隔离的 Electron 实例里将 Shell 用户目录指向临时目录，键盘只输入测试中固定的命令。`terminalProbe` 是这条回归的内部探针，依赖已创建的真实终端和测试标记，普通 JSON 回放不需要配置。

每个用例使用独立的临时用户目录、会话数据和项目。启动器核对 Electron 的 `userData`、`sessionData`，显式屏蔽实际 Agent 的发现路径，不传入开发者的云端地址或模型凭据。无需启动服务端、数据库，也不会消耗模型额度。

测试替代系统文件夹选择器的返回值和 Kimi 的 ACP 进程。应用窗口、项目授权校验、IPC、文件写入、差异和撤销走真实实现。模拟 Agent 只响应场景中的纯文本提问，不执行审批中的命令，不验证实际模型的推理、登录或网络连接。失败场景会同时检查模拟进程的故障记录和界面结果，避免把其他启动错误算作通过。

控制台输出每个用例的截图目录 `test/desktop/artifacts/run-*/`。失败时会尝试保存当前窗口和弹窗的 `failure-*.png`。这些产物不纳入 Git，临时用户目录和项目会在退出后清理。遇到失焦或审批取消时，先查看截图和报错，再单独复跑相应用例。框架不会自动重放写操作。

## 新增用例

在 `test/desktop/specs/` 新建 `*.e2e.mjs`，根命令会自动发现。界面检查直接使用 `desktopTest(名称, 回调)`。已有 JSON 时可传入路径或文件 URL，使用 [replayScenario](desktop/support/replay.mjs) 自动操作，也可以在自定义回调中读取 `desktop.turns` 并自行发送。只传 `scenario` 和 `turns` 中的一项。

```js
import { desktopTest } from "../support/desktop.mjs";
import { replayScenario } from "../support/replay.mjs";

const scenario = new URL("../scenarios/conversation.json", import.meta.url);
desktopTest("主侧聊天", { scenario }, replayScenario);
```

原来的内联写法依然可用。以下示例建立临时项目，打开主聊天，发送提问，等待回复并截图。

```js
import { desktopTest } from "../support/desktop.mjs";
import { sendPrompt } from "../support/chat.mjs";

const turn = { prompt: "检查配置", reply: "已检查示例配置。" };
desktopTest("显示模拟回复", { turns: [turn] }, async desktop => {
  await desktop.selectProject();
  await sendPrompt(desktop, turn.prompt);
  await desktop.page.getByText(turn.reply, { exact: true }).first().waitFor();
  await desktop.screenshot("reply");
});
```

- [启动与截图](desktop/support/desktop.mjs)提供 `app`、`page`、`project`、`focus()`、`resize(宽, 高, 缩放)`、`selectProject()` 和 `screenshot(名称, 可选页面或元素)`。尽量按角色和可访问名称定位，等待可见状态或明确结果。
- [场景准备](desktop/support/sandbox.mjs)按每个文件首次出现的 `before` 建立项目。为一轮添加 `edits: [{ path: "src/a.ts", before: "原内容", after: "新内容" }]` 即可模拟文件编辑。路径使用项目内的相对路径和正斜线。多轮修改同一文件时，下一轮的 `before` 要与上一轮写入结果一致。
- [模拟 ACP](desktop/fixtures/mock-acp.cjs)按当前提问匹配唯一的 `prompt`，包含父会话上下文时只匹配本轮输入。未知提问、重复匹配、路径越界或文件原文不同会报错。不要在场景中放真实用户数据和密钥。
- [聊天操作](desktop/support/chat.mjs)提供 `openSideChat(desktop)`、`sendPrompt(desktop, text, { side: true })` 和 `undoChanges(desktop, card, paths)`。撤销辅助函数只确认当前临时项目中指定的已编辑文件，不处理其他授权。
