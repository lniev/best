# 13 Best 桌面端架构设计

[项目目录与实施顺序](../../README.md) · [设计索引](README.md) · [桌面构建](../../desktop/README.md) · [会话执行端](12-local-agent.md)

**目标**是让用户选择一个本机项目，交给 Best 连续完成任务，随时查看进度、停止执行、审阅和撤销修改。代码仓库和普通办公文件夹都应可用。

**已确认的产品规则**见[会话执行端](12-local-agent.md)。一段会话由选定的执行端持续处理。换设备或切回服务端时新建会话，原会话保留原归属。

## 多 Agent 接入顺序

Best Cloud → Codex App Server → ACP → Claude Agent SDK → 多 Agent 交接和调度。第一步先统一引擎注册、能力发现、身份隔离和会话事件。详见[开发顺序](../../README.md#桌面端实施顺序)。

| 引擎 | 谁驱动会话 | 模型与数据归属 |
| --- | --- | --- |
| Best Cloud | 原有 Nest 运行时，工作台通过聊天传输适配 | 平台模型与服务端历史，Web 继续可用 |
| Codex | 本机 Codex App Server，按线程和轮次通信 | 本机 Codex 账户和原生线程 |
| ACP | 通过标准输入输出连接受信 ACP 程序 | 按程序自身的模型和会话能力协商 |
| Claude Code | Claude Agent SDK 驱动本机 CLI | 本机 Claude 登录与会话标识 |

本机会话固定用户、设备和项目，每轮任务绑定提交时的引擎、模型和权限。主聊天和侧边聊天共用这套规则。切换第三方 Agent 时，每个引擎按会话 ID 与 Agent ID 的组合保存自己的原生会话标识，并核验启动程序。无法恢复时不自动重发。

[问答交接](../../desktop/src/main/tasks/agent-handoff.ts)在真正派发时读取该项目、该会话内最近已完成的问答，最多 5 轮，背景段预算 16000 个 UTF-16 码元。切回时仅补上目标 Agent 上次成功之后的其他 Agent 问答。仅把用户提问和最终回答作为外部数据，原始工具结果、授权、附件、失败或待执行的任务不参与交接。原问题仍按原文保存。每个 Agent 的会话级授权只在当前登录的内存中生效。

[增量传输](../../desktop/src/main/tasks/stream-updates.ts)按版本保留最近的连续变更，最多 256 帧和 256 Ki 个 UTF-16 码元。初始读取、结构变化、文本偏移不符或版本缺口使用完整快照。正常流式阶段只更新受影响的任务，保留历史行引用。[渲染调度](../../desktop/src/renderer/src/agent/stream-reveal.ts)只更新当前回答的末尾文本块。连续到达的小批次合并至下一显示帧，稀疏到达的大批次按到达间隔平滑展示，最长 72 毫秒。完成、停止、切换会话或开启减少动态效果时立即同步，复制仍使用真实回答。正在生成的未闭合代码块先显示源码，闭合后再着色。

第三方程序使用自己的账户、网络、项目权限和本地存储。首次调用前说明这些差异，禁止向它们传递 Best 凭证或默认继承企业工具。外部程序的权限请求经适配器映射给用户，无法表达的请求默认拒绝。第三方编辑的撤销另由主进程核实本地文件版本。

### 已落地的接入点

- [注册与检测](../../desktop/src/main/agent/registry.ts)根据本机配置构造适配器。Codex 通过 App Server 和 JSON-RPC 交互。Claude Code 使用官方 SDK。ACP 使用官方 TypeScript SDK 和本机命令配置。安装与运行限制见[桌面说明](../../desktop/README.md#多-agent-使用说明)。
- [任务管理器](../../desktop/src/main/tasks/manager.ts)按本机或账号身份托管项目、原生会话标识、事件、审批与取消。Best Cloud 直接沿用[原有聊天传输](../../packages/workspace/src/chat/_lib/chat-transport.ts)，保持身份、技能、审批和流式消息兼容。
- 移植了 Orca 1.4.214 的 [NDJSON 分帧](../../desktop/src/main/agent/adapters/codex/orca/json-stream/main-process-ndjson-framer.ts)、文本处理和 Codex 字段读取，沿用其部分 ACP 启动参数。相关[来源声明](../../desktop/third-party/orca-LICENSE.txt)随应用打包。Best 自行管理用户身份与任务，不依赖 Orca 常驻运行。
- 本机面板支持把已完成回答放入另一引擎的新会话草稿，以及一次性延迟启动。支持重启后读取历史、核验已记住的项目授权和续接原生会话。支持不同项目和独立工作树并行执行。未提供跨电脑接管、常驻守护进程或周期调度。

### 共享设置和 Agent 管理

[工作区导航](../../packages/workspace/src/_components/workspace.tsx)使用同一个 settings 视图。Web 和桌面复用[设置页](../../packages/workspace/src/_components/settings/settings.tsx)，保留原聊天地址、会话订阅、草稿及工作台实例。切换设置经过现有插件离开检查，返回时恢复上一次选择的云端或本机会话。[外观偏好](../../packages/workspace/src/_hooks/use-appearance.ts)按账号保存在各端本地，跟随系统时订阅系统明暗模式变化。

工作台的 [ChatView](../../packages/workspace/src/chat/_components/chat-view.tsx) 将本机项目与云端历史放在同一侧栏。[桌面接入层](../../desktop/src/renderer/src/agent/panel.tsx) 注入 Agent 选择器和本机记录，云端与本机复用 [ChatInput](../../packages/workspace/src/chat/_components/chat-input.tsx)、Markdown 回答、复制和代码展示。模型、输入草稿和执行事件各自归属原会话。当前在本机对话时搜索词只在设备上使用，切回云端恢复云端查询。Web 未注入桌面能力时仍使用原有聊天流程。

[Agent 管理](../../packages/workspace/src/_components/settings/agents/index.tsx)复用当前用户的平台模型目录，Web 展示 Best Cloud。[桌面适配器](../../desktop/src/renderer/src/agent/management/index.tsx)注入本机目录、图标、搜索和命令，区分内置、已安装和未检测到的程序。程序可执行不代表用户已登录。程序定位和模型发现分开。桌面登录恢复后自动准备可用预置 Agent 的全局模型目录，菜单只展示已同步的列表。通用 ACP、自选路径或环境变量指定的程序需显式刷新并确认，版本与登录检测仍需确认。主进程只接受原生文件选择器返回的路径。版本、登录状态和模型选项分别核验，诊断数据不含账号原文。

[AgentSettings](../../desktop/src/main/tasks/agent-settings.ts) 将启停、默认 Agent、默认模型与用户选定的路径写入原 SQLite v1 加密索引的可选字段。更换程序或停用时同时中断不再适用的预约。设置只影响新会话。旧记录按原引擎和启动配置核验，带有程序文件指纹的会话还须匹配文件身份，失败时可查看历史。

移植自 Orca 1.4.214 的代码包括 Agent 搜索评分、图标与目录分组、启动偏好、版本解析、登录探测、Codex 分页及 Claude 模型列表控制消息。原始来源标在对应文件内，许可随应用一同打包。

[本机输入工具栏](../../desktop/src/renderer/src/agent/composer-tools.tsx)使用 Base UI 弹层复用已授权的文件树和模型目录。正文和工具分行排列，较窄的内容区折叠权限说明文字。Web、桌面 Best Cloud 和本机 Agent 共用[命令面板与输入处理](../../packages/workspace/src/chat/_components/cloud-context/)，菜单对齐输入框两侧，向上展开。各端按实际能力提供命令和子菜单。模型菜单与 `/model` 都可以在已有会话内切换下一轮使用的模型。

### 上下文、用量与队列

[本机搜索](../../desktop/src/main/filesystem/mentions.ts)沿用文件树路径检查，复用 Orca 1.4.214 quick-open 模糊排序和输入触发规则。短期缓存绑定已授权的项目对象。[上下文准备](../../desktop/src/main/agent/context.ts)核验文件与目录身份、图片格式、数量和大小。编辑选区取 CodeMirror 当前文本及行号。任务接收时固定本轮输入，原始附件由[内存任务输入](../../desktop/src/main/tasks/turn-input.ts)保管，任务释放、撤权或退出时清理。待执行快照合计上限 64 MiB。任务日志仅增加标签、运行参数、公开执行事件和用量。模型输出仍可能自行引用原文。

[Codex 适配器](../../desktop/src/main/agent/adapters/codex/index.ts)按请求将文本和图片传入 `turn/start`。主聊和侧聊复用发送入口，当前配置下的纯文字补充只对运行中的同一线程、同一回合调用 `turn/steer`。只读配置需要核对程序应答，拒绝提升权限。[通知处理](../../desktop/src/main/agent/adapters/codex/events.ts)只使用公开摘要，区分累计用量和最近一次上下文占用。压缩调用 `thread/compact/start`，以匹配的实际完成通知为准。排队消息在上一轮成功后直接派发，失败、取消、中断时不重放。Claude SDK 支持图文，其他文本引擎拒绝不支持的图片输入。

[会话占用提示](../../desktop/src/renderer/src/agent/codex-thread.tsx)只检测可见且已授权的本机 Codex 会话。打开或聚焦时立即查询，空闲时每 5 秒、已占用时每 2 秒检查。输入框继续接收草稿。主进程从本机历史解析线程，渲染端仅传项目和会话 ID。发送前再次检查，明确被占用时不创建任务。探测和发送之间仍可能发生竞争，最终由 Codex 决定能否续接，不替换线程或自动重发。

[写锁检测](../../desktop/src/main/tasks/codex-thread-state.ts)在 macOS 上只读、非阻塞地检查原生写锁，在 Linux 上比对设备和 inode。没有可靠探测结果时（包括 Windows 上已有锁文件的情况）保留 Codex 的实际拒绝反馈。不会创建或删除锁文件。[进程协调](../../desktop/src/main/agent/adapters/codex/writer-lifecycle.ts)按 Codex 主目录与原生线程隔离，续聊时取消上一轮的输入预测并等待旧进程退出。其它会话不互相等待。

[Kimi Code 的 ACP 上下文处理](../../desktop/src/main/agent/adapters/kimi-context.ts)沿用 Orca 的会话命令识别和压缩回合处理。普通回答结束后仍短暂接收同会话的 `usage_update`。Kimi 已明确声明内置 `/usage` 时，在本轮结束后读取当前窗口和会话累计量。此过程不再接受工具权限请求，命令原文不进入消息，采集失败不影响已完成的回答。

[Kimi 计量](../../desktop/src/main/agent/adapters/kimi-meter.ts)仅由主进程按项目工作目录和原生会话 ID 定位 Kimi Code 2.11 的主 Agent 记录。按字节跳过正文和工具内容，仅解析 `usage.record`、`step.end` 与 `turn.ended` 的计量信息。普通轮次核对累计输入和输出后才补充缓存，缓存写入不算命中。后台通知不插入额外的 `/usage`，只使用具备有效时间边界的原生计量。打开旧记录时仅按需核对当前会话最后一条已完成的用量。数据缺失、总量不一致、文件不安全或采集超出预算时保留原读数。

[本机实时速度](../../desktop/src/main/tasks/output-speed.ts)按任务单独采样，主进程只保留数字和时间戳。瞬时估值和工具、审批状态通过 `liveOutputRate` 增量传递，独立于消耗计数，不随每次采样写入任务历史。工具和审批区间取并集。进入压缩、补充指令或后台唤醒时重置采样窗口。

Kimi 优先使用有输出的步骤的 `llmServerDecodeMs`，缺失时采用 `llmStreamDurationMs`。核对原生会话和本轮累计输出后按生成时长加权，短于 50ms 或不完整的计量不用于精确速度。计量文件延迟写入时只短暂补读文件尾，不重复调用 Agent。历史中的 `speedSource` 区分模型生成、请求净时长和流式估值，旧版 Kimi 的整轮耗时不会作为新口径展示。

压缩要求原生会话可以续接，且 Kimi 声明了内置 `/compact`。主进程仅发送这条命令，不切换模型、不附加图片、指令或工具。Kimi 2.11 的 `end_turn` 可能仅代表后台压缩已启动。只有当前会话明确报告完成才更新边界，并重新读取用量。等待超时、断连、失败或取消时不将排队的消息自动发出。Codex 和 Kimi 各自按本机账号保存开关，主聊和侧聊共享同一 Agent 的开关，按项目、会话和 Agent 独立判断用量。自动阈值为 90%，只接受有效且非估算的最新窗口读数，连续高位不重复派发。

[云端聊天](../../packages/workspace/src/chat/_components/chat-composer.tsx)通过浏览器提供的文件构造本地目录索引，发送时只包含实际选择的内容，不开放原生文件系统。云端正文和附件使用[消息契约](../../packages/contracts/src/agent/message.ts)，普通聊天请求上限 12 MiB。附件与 MCP、插件和重试请求互斥。服务端[校验图片和消息摘要](../../server/src/modules/agent/conversation/attachments.ts)，[模型绑定层](../../server/src/modules/agent/model/bound-chat-model.ts)只在本轮请求组装模型输入。新增的可空 `messages.attachment_meta` 仅包含名称、版本和校验摘要。用量可选帧 `data-usage` 仅在供应商完整报告时发送。共享工作台按登录身份和会话 ID 隔离纯文字队列，并为每个队列项记录选定的模型，核对 SSE 成功终态和历史末条后才取下一条。

### 聊天消息和产物

- **本机执行与展示**。任务继续负责执行、审批、取消及原生会话续接。[消息投影](../../desktop/src/shared/task-parts.ts)按事件序号构造用户和助手消息。用户中途补充会开启独立用户消息，后续回答保持原顺序。相同工具调用就地更新，文件变更只保留受控的变更集引用。IPC 沿用按 revision 传输的增量，普通文字只追加尾段，遇到边界重新投影，版本不连续时重新拉取快照。
- **交互预览**。已授权项目内的有效 HTML 在任务结束时读取并随加密历史保存。新版按任务 ID 和序号查快照，旧记录才回退至路径。访问时复核账号、任务和项目授权。[预览响应](../../desktop/src/main/visualization.ts)采用独立来源和沙箱。两端共用 [HTML 预览外框](../../packages/workspace/src/chat/_components/html-preview.tsx)，桌面项目通过独立 URL 载入，云端生成内容继续使用禁用脚本的嵌套文档。切换账号、撤权或文件快照不可访问时，不把原始内容注入主窗口。
- **共用展示**。主聊、侧聊与 Web 共用[片段渲染器](../../packages/workspace/src/chat/_components/message-parts.tsx)。云端活动和本机事件分别转换到[统一契约](../../packages/contracts/src/agent/message-part.ts)，宿主独立注入文件读取、图片查看、预览和变更操作。云端 HTML 静态展示，运行脚本仅适用于受控的本机交互预览。
- **增量交接**。[按轮记录](../../desktop/src/main/tasks/turn-memory.ts)在本机提取目标、用户要求、补充、决策、待办和结果。交接与分支按所属会话及截点合并适用记录，最近问答保留更完整的内容。工具参数、附件原文、隐藏推理与本机路径不直接进入交接摘要。第三方 Agent 的原生压缩机制保持独立。

### 选择模型与启动

Web 和桌面端的主聊天、侧边聊天共用[模型选择器](../../packages/workspace/src/chat/_components/model-picker/index.tsx)。桌面[模型适配器](../../desktop/src/renderer/src/agent/chat-model-picker.tsx)提供当前 Agent 的目录、刷新和切换回调。弹层定位到模型按钮，以所属会话面板为边界。强度排序和滑杆交互移植自 Orca 的 `effort-level-order.ts`、`native-chat-effort-levels.ts` 和 `NativeChatEffortSlider.tsx`。模型目录保存各自的强度档位、原生默认档和 Fast 能力。Kimi 通过临时 ACP 会话按需补查具体型号。相同探测合并，过期的结果不能覆盖手动刷新后的目录。

主进程在受理和派发时核验能力。Codex 使用 `turn/start` 的 `effort` 与实际 `serviceTier`，Claude SDK 在发送输入前设置会话选项，ACP 先确认模型再写入并核验 `thought_level` 等实际选择器。恢复默认时核对前一轮的显式设置，避免继承已关闭的 Fast 或思考强度。

[模型目录缓存](../../desktop/src/main/tasks/model-catalogs.ts)由当前桌面登录持有，按本机配置、服务、用户及 Agent 隔离，跨项目和工作树共用。主进程保存启动程序和账号配置的摘要、核验时间与模型元数据。旧缓存缺少输入摘要时不会直接展示，升级后需要一次后台核验。手动确认的程序、空目录和超过 64 KiB 的目录只保留在内存中。

- [输入变化检测](../../desktop/src/main/agent/inventory/catalog-inputs.ts)在恢复前、探测前后、窗口聚焦和每 5 秒检查一次。只为有效配置文件计算有界摘要，凭据文件只核对文件身份和时间等元数据。Claude 的模型发现和聊天使用相同的用户级设置来源，排除项目和目录级设置，保留禁用自定义钩子及严格 MCP 隔离。不持久化凭据内容或文件原文。Codex、Claude、Kimi、Gemini、Qwen、DSH 根据实际启动环境选择各自的本机文件。Kiro、只在钥匙串内变化或只有远端服务状态变化的情形无法通过本机文件立即发现。
- 参考 Orca 的输入失效逻辑，配置或账号变化会取消旧探测，清除退避及旧目录，拒收过期结果。自动发现只对已启用且允许自动探测的预置程序生效。主进程在独立临时目录启动 CLI，最多同时运行两个后台探测。ACP 可能创建临时会话，按程序支持情况清理。探测不发送提问，不批准工具请求。
- [过期和重试策略](../../desktop/src/main/tasks/catalog-policy.ts)沿用 Orca 的持久化缓存恢复时限、运行期更新规则与指数退避公式。持久化目录恢复时检查 6 小时上限。运行中 Codex、Claude 的目录在上次成功后 15 分钟到期。Kimi 等其他 Agent 依靠输入变化和手动刷新。时间到期不清空已核验的列表。
- 普通失败后在 30、60、120、240、480、900 秒后依次自动重试，之后保持 900 秒。明确未登录时撤下原列表，按 30 秒等待。手动刷新可跳过退避，同 Agent 的并发请求复用在途结果。成功或配置变化后重置退避。若程序在探测过程中重复改写凭据，首次允许立即复查，后续也进入退避。退出、锁屏或切换 Best 登录会清理定时器及旧请求。

模型选择随当前会话的草稿保存。点击发送、排队或预约时记录本轮模型，之后的选择不改变已提交的任务。新模型可能收到允许共享的上文。要隔开上下文，应另开会话。

- **Best Cloud** 由 Web 和桌面共用模型选择器。服务端在准入事务中校验模型权限，将本轮模型写入助手消息，更新会话的当前模型。重试沿用原回复模型。旧消息及重复创建请求按[创建时的模型](03-models.md)解释。
- **本机 Agent** 由[任务管理器](../../desktop/src/main/tasks/manager.ts)核对项目、引擎、程序身份和任务标识。[Codex](../../desktop/src/main/agent/adapters/codex/index.ts)恢复原线程，并为新一轮指定模型。切回默认时从配置或模型目录解析默认值。[Claude Code](../../desktop/src/main/agent/adapters/claude.ts)续接原生会话，并通过 SDK 设置模型。

[ACP 适配器](../../desktop/src/main/agent/adapters/acp.ts)在已授权项目发起临时 `session/new`，从 `configOptions` 里识别模型选择项，兼容平铺和分组选项。读取过程不发提示词，不批准工具请求，按协议能力关闭和清理本次创建的临时会话。新建或恢复对话时重新核对所选模型。如需切换，使用 `session/set_config_option` 并检查回传值。模型失效或切换未获确认时停止，不以默认模型重发。

选好 Agent 后，用户发送、排队或预约即表示同意将该轮交给该程序处理。任务管理器保留项目授权、程序身份、会话归属和调度检查，不在启动前再进入审批队列。切换本机权限模式适用于下一轮。用户在主聊天或侧边聊天选择完全访问后直接发送，不再额外打开授权窗口。

[会话权限](../../desktop/src/main/permissions/session.ts)绑定主进程登录生命周期、项目授权对象、会话、程序身份与操作范围。默认模式下相同请求 ID 和内容共用一次决策；不同参数复用相同 ID 时拒绝。重复的工具请求可以按用户选择在本会话内授权。ACP 对上游使用单次许可，避免把临时决定写入第三方全局配置。

选择「本项目始终允许」后，主进程在本机账号的加密记录中保存项目 ID、目录和程序身份摘要以及工具范围摘要。工具范围包含权限模式、操作类型、工具和适用的目标。记录不包含命令正文、令牌或原生句柄。下一次调用仍先检查项目授权、只读和压缩限制。项目范围的授权可跨会话复用，清除会话授权不会删除它。

[完全访问](../../desktop/src/main/permissions/full-access.ts)在同一账号下按项目和 Agent 保存。权限菜单和 `/permission` 通过 `setProjectFullAccess` 立即更新本机加密索引。主进程检查项目目录和当前 Agent 程序身份，向界面提供只含项目与 Agent 标识的 `projectFullAccess` 列表。主聊天、侧边聊天和空白会话共用该列表。普通任务继承完全访问时，主进程在提交时重新核验授权。显式只读、默认权限和上下文压缩不会因此提权。队列里的任务保留提交时的权限，执行时不回写项目偏好。

升级时，旧版 `fullAccessPermissions` 中同项目、同 Agent 的有效授权合并为一条，重新保存时去掉会话标识。普通任务历史不能生成授权。切回默认或只读、撤销项目访问或程序身份失效会清除对应的项目完全访问。清除会话工具授权、归档和删除会话不改变项目偏好。

服务管理器按已登记的目录和命令独立重启服务。它复用交互终端的 macOS 登录 Shell 配置，通过输出标记剔除启动文件的日志，重启时核验旧进程退出和新监听进程归属。

[审批队列](../../desktop/src/main/permissions/approval.ts)只向当前聊天提供有效请求。用户在输入框上方直接选择，[preload](../../desktop/src/preload/agent.ts)核对可信点击的请求 ID 和选项，主进程再核对活动任务、授权范围及取消状态。拒绝、超时、停止、撤权和重新登录后旧请求不再生效。Git、文件还原和应用启动等独立操作维持原有边界。

[图片产物](../../desktop/src/main/filesystem/task-images.ts)根据本轮输出提取候选路径，由主进程验证项目授权、目录身份和类型。仅允许将明确指向 `.temp/` 的图片作为受限附件读取，普通文件树与快捷打开的隐藏目录规则保持不变。渲染端通过图片标签展示缩略图和原图，不注入 SVG 标记。

### 项目列表和右侧栏

[项目列表](../../desktop/src/renderer/src/agent/project-history.tsx)按[项目与会话分组](../../desktop/src/renderer/src/agent/project-groups.ts)展示。主进程从 Best 已登记的 Git 公共目录匹配主仓库，快照可携带 `parentProjectId` 和 `isLinkedWorktree`。两个字段不写入项目存储，不向渲染层提供绝对路径。缺少可靠映射时独立列出。搜索只在本机处理。待确认、执行中的任务优先于同一会话后续的排队任务显示。

桌面由[共享 ChatView](../../packages/workspace/src/chat/_components/chat-view.tsx)提供可调宽的项目栏、主会话标题和正文，由[工作区](../../desktop/src/renderer/src/workbench/index.tsx)负责工具区、分隔线和底部终端。Web 沿用会话信息与执行进度侧栏，桌面把这两项作为独立工具复用已有视图。项目和工具宽度不足时，收起工具区可返回原会话。

[新标签页](../../desktop/src/renderer/src/workbench/new-tool.tsx)使用本机授权范围内的快速文件搜索。对网址只在显式提交后导航。主聊天中的外部网页链接和可验证的文件引用可以转到独立工具，下载仍由原有路径处理。桌面 Best Cloud 打开本机工具时可以绑定工具项目，不切走当前云端聊天。

### ACP 连接与后台通知

1. [连接池](../../desktop/src/main/agent/adapters/acp-sessions.ts) 归属于单次登录的 AgentManager，按项目、会话和 Agent 分开。复用前检查目录、程序身份、权限模式和原生会话标识。兼容时复用传输进程，每轮按原生 ID 和新的工具授权重连会话。常规空闲连接最多缓存四个，五分钟后回收。带未结束后台任务的连接保留最长三十分钟，不挤占普通缓存。
2. [Kimi 通知处理](../../desktop/src/main/agent/adapters/kimi-wakeup.ts) 区分原提示结束与后台回复结束。根据工具生命周期识别后台命令结束，跳过原回合的用量尾帧，等后续回复及对应的用量事件。等待人工批准时暂停空闲计时，普通静默和有工具运行的兜底时限分别为 20 秒和 120 秒。只在收到明确拒绝接收的 `turn.agent_busy` 时退避重试。
3. 原回答已经写入历史时，后续通知用 `backgroundOf` 关联到同一项目和会话内的已完成任务，只生成助手消息。保留原有摘要和分支引用。主聊天、侧边聊天和执行进度共用 `background` 活动状态。
4. [审批队列](../../desktop/src/main/permissions/approval.ts) 按任务暂停和恢复 30 分钟执行预算。只有队首请求开始五分钟倒计时。超时、授权未生效、终态错误和命令输出分开保留空间，避免大量工具日志吞掉最终回复。

### 侧栏浏览器

[网页标签](../../desktop/src/renderer/src/workbench/tab-strip.tsx)在标签栏内拖动时排序，拖离标签栏松手后独立成窗。网页分屏使用按钮或右键菜单，其他工具仍可拖入分屏区域。预载脚本只在对应标签的可信松手事件中接受一次离开标签栏的拖出请求。主进程要求主窗口可见且未最小化，失焦时还需核对系统指针已经离开主窗口。右键移出沿用前台用户操作校验。独立窗口的标签可以拖回主窗，或通过按钮接回原项目。

[独立窗口](../../desktop/src/main/browser/tab-window.ts)使用独立内存分区和受限的预载脚本加载[浏览器界面](../../desktop/src/renderer/src/tab-window.tsx)，复用工作台的地址栏和菜单。工具栏只加载本地静态资源，无法访问工作台接口。[标签管理](../../desktop/src/main/browser/detached-tabs.ts)记录本窗口的标签和来源项目，校验活动页、操作类型和无痕限制。每个窗口只在内存中保留最近关闭的 10 个普通页网址及其浏览器配置 ID。

[页面管理](../../desktop/src/main/browser/index.ts)把同一 `WebContentsView` 在两个宿主之间移动，保留页面 ID、分区和导航栈。独立期间忽略原标签卸载时的隐藏和释放请求，撤销页面控制，并从工作台 Agent 的候选列表排除。新建页和从聊天链接打开的独立页也能接回来源项目。接回后等待工具组上报新位置再显示。引用、反馈和共享入口只提示用户在工作台继续操作。独立窗口加载失败时移回页面，关闭窗口、移除项目或结束当前登录时释放对应页面。

[侧栏地址栏](../../desktop/src/renderer/src/workbench/sidebar-browser.tsx)负责网址输入、前进后退、刷新、停止及错误提示。[浏览器宿主](../../desktop/src/main/browser/index.ts)负责网页和导航历史。Orca 使用工作区常驻的 `<webview>` 和位置锚点保留网页。Best 沿用主窗口禁用 `webviewTag` 的配置，由主进程把独立的 `WebContentsView` 放在右侧栏预留区域。

- 普通页面使用按服务地址和用户 ID 派生的独立持久分区。每个无痕标签分配单独的内存分区。主进程为每个分区注册一次网络策略和下载处理，页面按 WebContents ID 归属。渲染层监听尺寸、可见性和菜单遮挡，切换标签或收起工具区隐藏网页，关闭页面、注销、锁屏或退出会销毁页面实例。
- [菜单子窗口](../../desktop/src/main/browser/live-menu.ts)只为桌面受信页面和当前可见的网页标签开放同源空白子窗口。[菜单内容](../../desktop/src/renderer/src/workbench/live-menu.tsx)使用 React Portal 显示在独立窗口中，保留原生网页实时渲染。关闭和切换时清理子窗口。子窗口不可导航，菜单操作按类型和短时用户手势校验。无法创建时降级为临时静态帧，临时遮挡期间禁止 Agent 操作当前网页。
- [浏览器资料](../../desktop/src/main/browser/profile.ts)按账号在 userData 保存代理配置、历史、收藏、下载和已过滤的普通页面地址。布局只记录普通页的 UUID，恢复时由主进程查找已保存的地址。浏览器设置通过桌面插槽注入共享设置页面。Web 不显示本机浏览器管理。
- [浏览器契约](../../packages/contracts/src/agent/workbench.ts)和[桌面桥接](../../desktop/src/preload/agent.ts)按页面 ID 分发导航、布局、快捷键和选取事件。主进程核对登录、宿主窗口和主框架。网页不加载宿主预载脚本。用户主动选取时，在隔离环境中读取主文档元素的可见文字，单次最多 2000 个字符，预览确认后才追加到输入草稿。选取结果不进入页面状态查询和持久布局。
- [地址规则](../../desktop/src/main/browser/policy.ts)仅允许 HTTP 和 HTTPS 页面，拒绝携带账号密码的地址、宿主内部地址和文件协议。网页不能自动弹窗，用户打开的普通新窗口链接转为工具标签。指定名称或尺寸的窗口可使用隔离的子窗完成登录回调。网络权限、会话归属和导航检查继续生效。手动下载由本机保存框选址，页面受控时校验近期用户操作。
- [代理分流](../../desktop/src/main/browser/routing.ts)为直连与自定义代理模式生成 PAC，最长匹配优先，本地回环直连。系统模式使用操作系统原有设置。[开发服务](../../desktop/src/main/browser/services.ts)通过当前用户的监听套接字及工作目录识别 macOS 项目内进程，结合终端输出提取回环地址。用户选择候选地址后才会访问。
- [扩展管理](../../desktop/src/main/browser/extensions/index.ts)负责 MV3 快照、权限确认、启停和启动重载。[商店安装](../../desktop/src/main/browser/extensions/store.ts)使用独立下载分区，校验扩展 ID、CRX3 签名和商店发布者证明后再解包。扩展限普通浏览器分区，加载时禁用本地文件访问。Electron 只支持部分 Chrome 扩展 API。
- [网页操作](../../desktop/src/main/browser/control.ts)按本机任务、项目和当前可见普通网页绑定。分屏优先选择最近点击的同项目页面。页面导航清空旧元素标识，同一标签的新文档可以重新读取。普通 HTTP(S) 页面不需要预先授权，任务取消、关闭或切走会释放绑定，无痕页面不接入。只读任务继续限制有副作用的网页动作。浏览器工具只提供预定义操作，不接受任意脚本或自定截图文件路径。
- 第三方 Agent 通过[本轮 MCP 服务](../../desktop/src/main/browser/mcp.ts)接入，端点只监听本机回环，每轮使用独立令牌，结束即关闭。ACP 未声明 HTTP MCP 能力时只跳过此项集成。Kimi 图片由 ACP 握手中的 `promptCapabilities.image` 确认，按 MIME 类型与 Base64 内容构建图像块。
- Web 与桌面端共用[工具分发](../../server/src/modules/agent/tool/mcp-tool.ts)。服务端对本轮已选、已启用的远程 MCP 执行自动检查，调用和结果回传不再等待人工表决。设备工具也按已启用范围自动走完两阶段握手。账号、来源、版本、撤权、输出校验和原接收方绑定继续生效。
- [诊断](../../desktop/src/main/browser/diagnostics.ts)按普通页的 WebContents ID 在内存分别保留最近 200 条控制台与请求记录，无痕页不参与。不采集请求头、Cookie、请求体及响应体。URL 去除查询参数和片段，日志尽力过滤敏感信息。诊断工具只取近期错误摘要。
- [元素反馈](../../desktop/src/main/browser/feedback.ts)用隔离世界获取可见元素、位置、选择器、白名单样式和局部截图。复用本机主聊天的上下文附件，用户选择自动验证时按项目、会话、标签和任务 ID 一次性绑定。执行完成后等待页面更新，在原页面重新定位元素，核验预期文字并列出实际变化。图片沿用任务附件预览。

### 多标签、项目审阅与终端

[工具标签组](../../desktop/src/renderer/src/workbench/tool-groups.ts)以项目 ID 或云端空间隔离，保存工具顺序、当前选择、分屏伙伴和宽度比例。历史版本的聊天与工具混排布局只迁移文件、差异和已选工具，聊天仍由左侧历史管理。文件和差异按项目、相对路径、来源及 Git 分区或变更 ID 区分。分屏与重排保留独立页面和终端的实例标识。

[侧边聊天](../../desktop/src/renderer/src/workbench/side-chat.tsx)复用本机 Agent 任务和审批流程。发送时使用独立的会话 ID 和 `side` 标记，任务管理器不会把它写为当前主会话。主聊与侧聊可共享项目并行执行，账号和原生会话保持隔离。只有用户明确引用回答时才追加到主对话草稿。

[聊天快捷入口](../../desktop/src/renderer/src/workbench/chat-links.tsx)在各自的主聊天与侧边聊天中注入链接渲染器。共享 Markdown 组件只在回复结束后识别目标。Web 与桌面复用[网页标签](../../packages/workspace/src/chat/_components/web-link-label.ts)。Web 只打开没有嵌入凭据的显式 HTTP(S) 链接。桌面网页复用侧栏浏览器。本机预览按当前项目和文件版本缓存，离开项目即失效。工具布局只记文件、目录和行列位置，缩略图、图片原文和启动权限不落入布局。

[布局与通信契约](../../packages/contracts/src/agent/workbench.ts) 与 Agent 命令分开。受信页面通过 [preload](../../desktop/src/preload/agent.ts) 调用窄接口，[主进程](../../desktop/src/main/agent/index.ts) 校验登录、窗口、主框架和消息。项目路径只由主进程从授权中解析。

| 接口 | 职责与边界 |
| --- | --- |
| `saveLayout` | 在加密的本机布局中保存最多 40 个工具引用和分组。主进程过滤失效项目及变更记录。URL、网页标题、草稿、文件内容和终端数据不落入布局 |
| `chatLink` | [主进程](../../desktop/src/main/filesystem/chat-link.ts)核对授权和路径。`inspect` 只读元数据和受限缩略图。`open` 要求用户操作，重新验证目标，应用和可执行脚本另经原生确认 |
| `review` 的 `tree` 和 `file` | [目录读取](../../desktop/src/main/filesystem/explorer.ts)逐层进行，拒绝隐藏路径、链接和常见敏感项。复用原有文件身份核对，预览使用独立大小限制 |
| `review` 的 `status` 和 `diff` | [Git 读取通道](../../desktop/src/main/git/reader.ts) 在 macOS 沙箱中运行系统 Git，禁用可选锁、联网和辅助进程。主进程从当前状态解析对象 ID，使用 `diff` 生成补丁。已暂存比较 HEAD 和索引，未暂存比较索引和磁盘，未跟踪从空文件开始 |
| `branches` 和 `changeBranch` | [本地分支与工作树](../../desktop/src/main/git/branches.ts)管理分支信息、创建与切换、从当前提交创建独立工作树。写操作接收项目 ID、操作类型与分支名，由主进程决定 Git 参数、目标路径及沙箱范围 |
| `git` | [Git 操作契约](../../packages/contracts/src/agent/workbench.ts)仅接收具体操作、项目 ID、相对路径、分支名、解决方式或提交说明。主进程在用户确认后执行，返回快照和结果摘要 |
| `readDocument` 和 `saveDocument` | [代码编辑器](../../desktop/src/renderer/src/editor/index.tsx)使用 CodeMirror 6。读取返回正文和版本标识，保存需带回该版本。[保存前检查](../../desktop/src/main/filesystem/editor.ts)核对身份、展示差异，经用户确认后再次核验再写入 |
| `terminal` 和 `onTerminal` | [终端宿主](../../desktop/src/main/terminal/interactive/index.ts) 为已授权项目直接启动 macOS 登录 Shell，加载与新开终端一致的启动配置且不含旧终端手动 export，不弹二次确认，并校验项目授权。按项目和终端实例投递输出并限制缓冲区。输入由 [xterm.js](../../desktop/src/renderer/src/terminal/runtime.ts) 和 preload 校验当前焦点及用户输入事件。Agent、插件和模型没有终端输入接口，服务重启经登记授权后按登记目录和命令重新启动 |

[右侧面板](../../desktop/src/renderer/src/review/index.tsx) 与中间预览共用差异组件，异步读取按当前项目、请求和刷新版本匹配。任务结束或撤销后重新读取，外部写入可手动刷新。浏览差异不会写入仓库。暂存和提交使用独立的 Git 操作通道。主聊天和侧边聊天共用[本轮文件卡片](../../desktop/src/renderer/src/agent/turn-change-card.tsx)，预览按项目、任务、变更 ID 和路径核对，只列这一轮的差异。

[变更归集](../../desktop/src/main/filesystem/turn-changes.ts)在主进程接收 Codex 文件事件和整轮补丁、ACP 与 Claude 结构化编辑事件。按路径合并连续版本，使用 Orca 的补丁分段和 Git 引号路径解码逻辑。外部程序握手时[限时采集已有修改](../../desktop/src/main/filesystem/turn-baseline.ts)，仅用于核实程序明确上报的文件。缺少原文时核对补丁和 Git 索引，未经验证的补丁不能用于还原。

[任务日志](../../desktop/src/main/storage/task-journal.ts)持久化相对路径、差异和已撤销状态。还原所需的完整文件版本仅保留在当前登录的主进程内存中，按记录数和内容总量淘汰。主进程在项目写锁内[检查并还原文件](../../desktop/src/main/filesystem/turn-restore.ts)，单次确认覆盖全部待撤销文件，确认前后均核对目录与文件版本。中途失败按倒序回滚仍可核实的文件，不能安全还原时提示检查磁盘。

项目或工作树的「+」菜单列出独立终端和可用的本机 Agent。新建草稿和终端通过[会话列表](../../desktop/src/renderer/src/workbench/project-sessions.ts)共享标题、项目及活动状态。侧栏不接收终端句柄、输出或草稿正文。首次提交将草稿替换为真实会话，独立终端及未提交草稿均不写入历史。

独立终端启动时携带项目 ID 和临时会话 ID。底部终端省略会话 ID，按项目复用。主进程核验项目目录后，从该目录启动当前账号的 macOS 登录 Shell。关闭仍在运行的独立终端标签时会请求确认。主进程为每个进程生成独立终端 ID，后续命令逐次校验项目与进程归属。关闭单个终端会终止对应终端的进程组，撤销项目授权会终止该项目的全部终端。总计最多同时启动八个。

交互终端以当前系统用户权限运行，由 macOS 登录 Shell 加载个人配置文件，不含旧终端手动 export，支持联网和访问项目外文件。折叠保留终端，撤权、中断登录或退出时终止终端进程组。项目授权独立于布局进行核验，恢复布局不会启动 Shell。当前交互终端支持 macOS，文件读取、编辑和 Git 需要 macOS 11 或更高版本。

复用了 Orca 1.4.214 的标签顺序合并、滚轮和中键处理、目录排序和键盘导航、Git 状态解析、差异行统计、终端输入来源识别、尺寸同步和进程组回收逻辑。对应代码标明来源，沿用打包的 [Orca 许可](../../desktop/third-party/orca-LICENSE.txt)。

### 独立工作树、编辑和并发调度

- **Git 变更边界**。使用系统 Git 读取完整状态和本地分支。切换前检查暂存、未暂存、未跟踪文件、分支占用和进行中的 Git 操作。确认后重新核验源分支、提交和目标。禁止强制切换、覆盖冲突的忽略文件、自定义过滤器和网络访问。创建工作树时可以保留原项目未提交的内容，检出版本固定为确认的 HEAD。
- **工作树登记**。在同级目录创建独立 Git 工作树后，由[项目目录](../../desktop/src/main/projects/catalog.ts)接收创建时的引用并登记为单独项目。SQLite v1 的项目记录增加可选的公共目录及管理目录身份。[登记检查](../../desktop/src/main/git/metadata.ts)双向核验 gitfile、gitdir 和 commondir，单独提供一个指向外部目录的 `.git` 文件不能取得访问权限。重新授权核对同一工作树和共享 Git 元数据。移除本地项目记录不会调用 `git worktree remove`。
- **代码保存**。每个项目和相对路径拥有独立编辑状态，切换标签保留未保存内容、光标与撤销栈。版本包含目录、文件身份和内容摘要，写入使用同目录临时文件，经同步和再次校验后替换。遇到版本变化保留草稿并展示磁盘差异，用户可以放弃草稿或以最新内容为基准继续编辑。编辑器范围与文本预览一致。保存成功会刷新该项目的审阅视图。
- **任务与审批**。[任务管理器](../../desktop/src/main/tasks/manager.ts)按任务 ID 维护运行实例、停止信号和补充指令。每个会话串行派发，同一个项目的多个独立会话可以并行，窗口不设固定并行数量上限。[路径判断](../../desktop/src/main/tasks/project-scope.ts)保留父子项目、Git 写入、编辑器保存和撤销所需的互斥。[预约队列](../../desktop/src/main/automation/schedule.ts)跳过暂时不可用的目录。[审批队列](../../desktop/src/main/permissions/approval.ts)只暴露队首，按任务 ID 和审批 ID 处理。取消和撤权只移除对应任务的等待项。文件保存、分支切换与对应目录正在运行的任务互斥，切换分支还要求相关终端和预约已经结束。
- **隔离范围**。工作树各自拥有工作文件和索引，共享仓库的 Git 对象和引用。同一目录的并行会话共享工作文件。两个可写回合一旦重叠，撤销快照立即失效，此后这两轮只保留差异预览。终端命令、外部程序和第三方 Agent 可能自行修改其他资源。选择分支和发出任务前应核对当前项目，保存时仍须复核文件版本。

分支名检查、分支候选排序、工作树检出、编辑器换行识别和保存后的版本管理、目录包含判断等逻辑复用或改编自 Orca 1.4.214。桌面端保留对应来源标记。

### 暂存、合并和工作树回收

主进程在目录互斥之外，按仓库公共 Git 目录串行化写操作。操作期间核验用户登录、当前项目授权和文件系统身份。浏览状态、写入索引、创建提交、合并和删除工作树分别使用限定的系统 Git 参数及沙箱策略。界面或插件不能传入任意 Git 参数。命令失败后先重新读取磁盘状态，不自动重试。

| 用户操作 | 主进程行为 |
| --- | --- |
| [暂存和取消暂存](../../desktop/src/main/git/staging.ts) | 从本机状态定位文件和重命名前路径，用字面路径操作。确认前后对比原分支、文件版本、补丁与合并状态。冲突文件必须先走解决流程 |
| 本地提交 | 读取完整索引差异，拒绝不可完整审阅的内容。使用确认过的索引副本作为独立 `GIT_INDEX_FILE`，不替换原索引。提交作者和说明也进入确认窗口。首次提交和合并提交均可用。提交不签名、不推送，要求签名的仓库拒绝提交 |
| [合并和冲突](../../desktop/src/main/git/merge.ts) | 固定来源提交，核验接收方分支、工作区、索引和合并标识。使用 `--no-ff --no-commit` 停在待审阅状态。以未合并的索引项和 `MERGE_HEAD` 判断实际进度。用户可选择当前或传入版本，也可手工编辑、保存后标记解决。即使结果与当前树一致，仍可创建双亲提交 |
| 取消合并 | 展示可能丢失的处理结果和受影响路径，确认后重新核验操作身份与当前差异，再调用 `git merge --abort` |
| [回收独立工作树](../../desktop/src/main/git/recycle.ts) | 仅处理有 Best 登记且当前获授权的独立工作树。核验公共目录、双向登记、分支和提交，排除活动任务、终端、目录嵌套、锁、未提交内容、索引隐藏标记以及忽略文件。确认后重复检查，执行非强制 `git worktree remove`。确认目录和登记已移除后清理对应本机记录，保留 Git 分支与提交 |

沿用并适配 Orca 1.4.214 的文件暂存、提交上下文、合并操作身份检查、冲突记录解析、工作树回收前检查和提交说明行数计算。验证使用隔离临时仓库，覆盖分叉提交、真实文本冲突、双亲提交、取消、回收及拒绝路径。用户当前仓库不承载测试提交。

### 本机持久化和恢复

[设备历史库](../../desktop/src/main/storage/device-projects.ts)默认位于 `~/.everon/history.sqlite`，同一系统用户的本机项目和 Agent 会话共用一份历史。自定义 Electron 配置使用配置目录下的 `.everon/`。本机历史包括任务、会话标识、分支、归档、上下文摘要、预览和执行图片。续聊前主进程核验当前身份的目录许可、Agent 程序和原生会话标识。

[会话文件](../../desktop/src/main/storage/session-files.ts)采用按 UTC 日期划分的 `sessions/YYYY/MM/DD/rollout-<时间>-<会话ID>.jsonl`，侧边聊天及分支单独存放。归档会话及其子分支保存在 `archived_sessions/`。文件内包含一行加密元数据和按原顺序排列的加密任务记录，不写入目录授权、账号配置、设备密钥或原生句柄。索引 `session_index.jsonl` 校验记录签名。SQLite 先提交，新增轮次在原有内容不变时追加，历史发生变更时原子替换该会话文件。流式检查点合并写入，并在关闭时同步。索引或文件缺失可从数据库重建。

[目录迁移](../../desktop/src/main/storage/session-database.ts)以只读方式打开原设备库，换用新的密钥和路径绑定，在同一事务中写入记录和资产。只有明确标记的在线预迁移副本在新版首次接手时才会从旧库再同步一次，完成后即使新库清空也不会再次导入旧库。

[项目组织](../../desktop/src/main/projects/organization.ts)将逻辑项目与目录分别保存。设备库的 `workspaces` 数组按侧栏顺序记录项目，每个项目拥有独立 ID、可选名称和有序的 `folderIds`，首项是主目录。原 `projects` 记录继续保存已登记目录身份和 Git 工作树关系。旧版每个目录首次对应一个项目，按收藏及最近打开时间排序，迁移不修改任务、目录或原生会话 ID。渲染端收到的 `LocalProject.id` 和 `LocalTask.projectId` 仍为目录 ID，`LocalProject.workspaceId` 指向逻辑项目。会话 JSONL 的第二版元数据分别用 `projectId` 与 `folderId` 标识项目与目录，无项目时二者均为空。

[存储分工](../../desktop/src/main/storage/device-history.ts)将账号凭据、目录及工具授权、云端分组、工具区布局、模型设置和已退役平台引擎的会话留在对应私有库。合并项目不授予跨目录写入能力，主聊天可以显式引用同项目其他已授权目录的短文本。排队后会复核源目录和项目成员关系。无项目聊天只使用应用生成的临时工作目录，不继承项目授权，也不作为云端、自动化或资源空间的文件来源。

[移动会话](../../desktop/src/main/tasks/manager.ts)在主进程按根会话处理完整分支树。迁移同时更新分支和记忆的目录关联，保留归档标记和历史消息，清除原生句柄、旧会话许可及撤销能力。移入已授权目录后的首次发送通过受限的上下文交接启动新的原生会话。标为 `relocated` 的旧任务不再解析目标目录下的同名文件。

首次打开旧资料时，存储线程将本机记录、附件和迁移标记作为一次设备库事务提交。直接恢复登录也会导入旧的未登录资料。已经导入的资料不再重复导入。在线副本迁移按原记录 ID 补入旧版退出前新增的任务。数据库不可验证或超过存储上限时中止写入，保留原记录。Windows 只在同一应用进程内保留本机项目及会话。

[登录生命周期](../../desktop/src/main/agent/index.ts)在打开独立本机资料或完成登录并等待旧实例退出后按需建立[本机会话管理器](../../desktop/src/main/agent/session.ts)。[持久层](../../desktop/src/main/storage/persistence.ts)使用 Node.js 内置 SQLite，在同一 Electron 配置目录内，账号数据按 Best API 源与用户 ID 隔离。本机工作台使用独立的设备存储目录，保留的本机标识仅用于本机快照、偏好和存储，不能作为 Best 身份使用。数据库使用单写者事务，[存储线程](../../desktop/src/main/storage/history-worker.ts)独占 SQLite，在工作线程校验、序列化并只写入有变化的记录和索引。项目、任务和原生会话标识分别存储。流式文本每 200 毫秒合并活跃任务异步提交，保留一批写入中和一批待处理数据。绑定线程、授权、终态和退出时等待写入确认。异常退出可能丢失尚未刷盘的最后一段增量。

[SQLite 事务](../../desktop/src/main/storage/sqlite.ts)、[私有目录检查](../../desktop/src/main/storage/private-profile.ts)和 [Codex 恢复](../../desktop/src/main/agent/adapters/codex/index.ts)按 Orca 1.4.214 的实现适配。数据库和密钥文件各自限制为系统账号可读写。密钥与数据库同处私有目录，不提供针对该系统账号下其他程序的隔离。当前 Windows 仍使用内存模式。

1. 读取[项目目录](../../desktop/src/main/projects/catalog.ts)和[任务日志](../../desktop/src/main/storage/task-journal.ts)，还原显示名称、收藏、最近访问、上次所选项目和会话、消息、进度及变更预览。原生 ID、设备凭据和项目绝对路径只留在主进程。
2. 把上次未完的运行、待审批和预约标为中断。停止时未确认的操作由用户核对，禁止自动重发。不复用旧审批、文件句柄或撤销闭包。
3. 主进程从加密项目记录读取 `rememberAccess`。首次选中目录和创建受信工作树时记住授权。旧版未存撤权标志，缺省按首次授权处理，包含旧版曾经撤权的记录。新版撤权立即保存 `false` 后再等待任务和终端停止。锁屏、休眠及退出登录仅释放本次访问能力。
   - 只有当前配置、服务和用户的私有授权记录参与授权恢复。[目录访问检查](../../desktop/src/main/projects/access.ts)核对规范路径、设备、inode、创建时间以及目录类型。工作树额外核验 Git 公共目录、管理目录和双向登记，核验通过后创建新的访问对象。
   - 单个项目不可用不影响其他项目。核验失败或已撤权时保留只读历史。渲染端仅接收本次核验结果 `authorized`，不能指定持久授权或路径。授权成功后沿用原项目 ID。
4. 新消息使用新任务 ID。第三方适配器核对 Agent、程序路径与启动参数的指纹。Codex 用保存的原生 ID 调用 `thread/resume`，排除历史轮次，核对返回的线程后再发 `turn/start`。Claude 和 ACP 分别采用其原生恢复能力。恢复失败不降级为新会话。

## 桌面进程架构

工作台负责展示，Electron 主进程核对项目、账户和权限。第三方 Agent 驱动本机任务。Best Cloud 由服务端独立执行，详见[现有运行时](04-agent-runtime.md)与[自研方案](14-cloud-agent-harness.md)。

```mermaid
flowchart TB
  UI["桌面渲染进程 · 共享工作台"] -->|选择项目与任务操作| SDK["Desktop SDK 与 preload"]
  SDK -->|受限 IPC| Main["Electron 主进程"]
  Main -->|进度与审批请求| SDK
  SDK -->|订阅事件| UI
  Main --> Manager["Agent Manager"]
  Manager --> Codex["Codex App Server"]
  Manager --> ACP["ACP 进程"]
  Manager --> Claude["Claude Agent SDK"]
  Main --> Tasks["任务状态、日志与检查点"]
  Main --> Policy["身份、项目与操作授权"]
  Policy --> Files["文件读写与变更审阅"]
  Policy --> Process["受限进程与 Git"]
  Policy --> Apps["MCP、浏览器与系统操作"]
  Manager -->|按轮提供获准工具| Policy
  UI -->|Best Cloud| Server["Best 服务端"]
  Server --> Model["已授权的平台模型"]
  Web["Web 工作台"] -->|Best Cloud| Server
```

### 适配器与宿主

[agent-core](../../packages/agent-core/) 提供适配器类型。[主进程](../../desktop/src/main/agent/)管理第三方程序、项目授权和原生会话，向程序提供本轮可用的 MCP 工具。程序退出时由宿主结束本轮并保留已收到的事件。

### 界面与共享包

- **审批展示**。主聊天和侧边聊天从当前请求中选出唯一可见位置，复用 [ApprovalCard](../../packages/workspace/src/_components/approval-card.tsx)。本机操作的决策仍由预加载脚本核对可信点击和当前请求，主进程校验身份、焦点和有效期。Web 和桌面设计预览不生成这些本机标识。
- **隔离窗口**。[原生确认样式](../../desktop/src/preload/review.css)在构建时组合共享令牌和控件，随独立 preload 内嵌。插件使用封闭的 Shadow DOM 注入所需控件样式。[桌面构建](../../desktop/electron.vite.config.ts)检查预加载入口的依赖，避免沙箱在启动时加载额外的 JavaScript 分片。

- **工作台**沿用 `packages/workspace`。左侧组织项目和会话，主区域展示回答、执行步骤、命令输出、文件差异和审批。桌面专属控制与路由放在 `desktop/src/renderer`。
- **桌面接口**由桌面适配器注入。[desktop-sdk](../../packages/desktop-sdk/) 面向受信工作台。Web 未注入时保留原有云端对话。插件仍使用 [plugin-sdk](../../packages/plugin-sdk/)，不能继承工作台权限。
- **类型与传输**沿用 `packages/contracts` 管理对外类型、业务码和 Zod 校验，`desktop/src/shared` 仅放桌面内部通信定义。认证与普通 HTTP 继续使用 `auth-client`、`api-client`。新增普通接口同步更新契约和生成客户端，并核对桌面转发规则。流式生成保留取消能力，禁止自动重发。

## 旧版 Best Local 会话

- 原引擎标识 `best-local` 只用于兼容旧记录和识别待迁移偏好。原任务保留在本机，不把消息、模型或原生会话标识交给其他引擎。主聊天和侧边聊天均按只读历史处理，主进程拒绝启动与续接。
- [AgentSettings](../../desktop/src/main/tasks/agent-settings.ts) 仅迁移原默认项为 Best Local 的偏好，按[注册顺序](../../desktop/src/main/agent/registry.ts)选择首个已启用且可用的本机程序。没有候选时暂不设置有效默认项，重新检测或启用后再选。其他默认项沿用既有逻辑。
- 旧执行接口、独立执行进程和本机模型循环已移除。保留已发布的数据库迁移与历史表。桌面插件工具仍通过自己的私有接口验证设备，项目、终端、浏览器与全局技能继续由桌面宿主管理。

## 当前命令与数据归属

受信页面通过 [desktop-sdk](../../packages/desktop-sdk/src/index.ts) 的 `getLocalAgent()` 获取可选接口。命令由 [localCommandSchema](../../packages/contracts/src/agent/local-agent.ts) 校验，调用 `request(command)` 返回快照。通知不携带正文，面板凭用户与版本通过 `updates` 读取增量或回退快照。Agent 命令不接受程序路径、原生会话 ID 或任意 Shell 命令。用户交互终端使用独立通道。

| 命令 | 用途 |
| --- | --- |
| `pick`、`grant`、`revoke` | 选择项目、重新授权原目录、撤销授权并保留历史 |
| `select`、`selectAgent`、`rename`、`favorite` | 选择项目、会话及下一轮 Agent，更新本地别名和收藏 |
| `removeConversation`、`remove` | 确认后移除本机会话或整个项目的历史，不删除工作目录 |
| `rescan`、`probe` | 重新检测程序位置，或经确认查询版本和登录状态 |
| `agentPath`、`agentEnabled` | 选择或重置程序路径，启停本机引擎 |
| `defaultAgent`、`defaultModel` | 设置新会话默认引擎和模型 |
| `models` | 刷新当前账号下指定 Agent 的全局目录。无需项目，兼容旧版传来的项目引用并核验其授权 |
| `start` | 绑定项目、Agent、模型与可选的原会话，按任务 ID 去重，可携带延迟分钟数 |
| `snapshot`、`onChange` | 读取当前账号的项目、引擎、任务、事件和审批，订阅变更通知 |
| `setProjectFullAccess` | 为指定项目和 Agent 开启或撤销完全访问，并同步两个聊天窗口 |
| `decide`、`clearPermissions`、`forgetPermission`、`cancel` | 处理当前聊天审批、清除会话授权、逐项撤销项目工具授权或停止指定任务 |
| `undo`、`undoTurn` | 按任务 ID 和可选变更 ID 撤销单文件或整轮剩余编辑，拒绝从界面传入还原路径或内容 |

### 当前运行边界

- 主进程维护任务快照，面板切换不改变任务归属。退出、锁屏、休眠或者撤权时中止对应任务和待确认操作。模型或工具失败不会自动重发。
- 并行面板的进行中数量包括执行和等待审批的任务。预约到期后在会话和目录可用时启动，单个任务执行上限 30 分钟。取消等待进程结束，不自动回滚已保存文件。命令脚本的子进程使用进程组清理，主动脱离进程组的后台程序可能无法覆盖。

## 后续扩展设计

以下内容属于后续设计，已支持的能力以本页接入点和[桌面说明](../../desktop/README.md)为准。

建议默认只读，可按项目申请编辑权限，额外的网络、进程与外部操作单独配置。审批应说明谁发起、操作对象、影响范围和有效期。记录允许、拒绝和撤销结果。

| 能力 | 设计与限制 |
| --- | --- |
| 项目和文件 | 每次操作核对项目根目录和目标身份，拒绝软链接越界或根目录被替换。大文件分段读取，二进制文件按类型处理 |
| 命令和 Git | 控制工作目录、环境变量、网络、超时和进程树。项目测试脚本也会执行代码。并行写入优先使用独立工作树，合并前检查冲突 |
| 上下文和记忆 | 分开管理用户偏好、项目规则、会话摘要和任务检查点。支持查看来源、删除及授权后同步，长任务按预算压缩上下文 |
| 技能、MCP 与插件 | 区分本机与云端来源和版本。技能只提供指令，MCP 延续调用与结果外发的独立审批，插件页面使用各自获准的能力 |
| 浏览器与电脑操作 | 分开授予页面读取、窗口捕获、模拟输入和文件传输权限。显示当前操作对象，提供接管与紧急停止 |
| 文件成果 | 按需预览 Markdown、Office、PDF、图片和代码。可执行网页使用隔离预览，保存、覆盖与对外分享分别处理 |
| 自动化与通知 | 定时任务声明执行设备、项目及可用权限。设备离线时标明未执行，缺少授权时等待本人确认。锁屏通知避免展示敏感正文 |
| 原生系统与发布 | 主进程协调窗口、托盘、快捷键、剪贴板、深链接和休眠恢复。发布流程覆盖签名、公证、升级校验、失败回退及脱敏诊断 |

## 分期交付与验收

按[根 README](../../README.md#桌面端实施顺序)逐个接入。只使用最小化协议对端验证每个适配器的建连、续接、输出、审批与取消。原生客户端可用时额外核验真实握手。清楚区分协议模拟、真实进程和真实模型调用。项目工具用临时目录验证，不依赖完整示范插件。

多 Agent 交接应由用户选择要携带的内容，默认不复制文件、工具结果、私有检查点或授权。调度沿用相同的审批策略，退出或撤权后不再启动新任务。后续可增加行级暂存、远端同步、存活进程重新连接以及跨设备调度。
