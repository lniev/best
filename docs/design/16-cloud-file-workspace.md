# 16 云端文件工作区

[模块索引](README.md) · [文件库与存储](15-cloud-files.md) · [模型上下文](05-context.md)

## 从一次上传开始

在 Web 或桌面端的 Best Cloud 发送一份迭代计划。下一轮可以直接说“从之前的计划里找到验收编号，生成一份 Markdown 报告”。报告出现在回答下方和右侧摘要中，可以继续问“报告里的编号是多少”。打开摘要或文件库都不会给模型新增文件权限。

| 位置 | 能做什么 |
| --- | --- |
| 输入框 | 通过「+」上传或从个人文件库选取。选入草稿后发送才建立关联。追问无需重新选择 |
| 回复下方 | 预览、下载、加入草稿。只显示已保存成功的生成文件 |
| 右侧「摘要」 | 「来源」列出本对话中发给 Agent 的附件和可见工具活动。「产物」列出本对话中生成的文件。每组先显示 3 个文件，可展开、翻页、在侧栏预览和下载 |
| 左侧「文件库」 | 按文件名、首次入库来源和对话范围筛选，支持跨会话引用。删除原件会清除所有关联，已发出的文字内容可能仍含摘录 |

工具统计来自已经加载并通过服务端权限检查的助手消息。按消息和活动 ID 排重，只计入完成回答中成功的调用。MCP 按服务标签、连接类型和操作统计。网页搜索和打开网页只识别明确的网页动作，次数表示调用次数。若还有更早消息，界面标明范围并提供加载入口。统计不解析回答正文，不显示参数、密钥、网址或工具结果。没有相关工具记录时不生成示例数据。

## 目录与工具

普通会话仍将主动附加的文件直接交给当轮模型。以后的问题由服务端根据当前用户、会话、正在生成的助手消息及消息序号查询可用文件。最近引用在前，首批最多 10 条元数据。不会自动把个人库或全部历史文件正文塞入每次请求。文件名与内容按外部数据处理。

| 工具 | 行为与限制 |
| --- | --- |
| `list_chat_files` | 按 `offset` 每页读取 10 条元数据，通过文件 ID 区分重名文件 |
| `search_chat_files` | 按字面搜索文件名和文本，可限定文件 ID。每页最多 5 个文件，每个最多 2 条带行列的摘录，超出返回截断标记或下一页 |
| `read_chat_file` | 从 1 开始的行号和列号定位。默认 100 行，最多 300 行，按 JSON 转义后的 8000 字节限制分段。超长行也能按 `next` 接续。图片作为模型图像输入，本轮工具最多追加 2 张不同图片，需模型支持 |
| `create_chat_file` | 暂存 UTF-8 文本，支持 Markdown、CSV、JSON、代码等允许的扩展名。单件最多 32768 个 UTF-16 码元，每轮最多 10 件、合计 60000 个码元，同时受模型输出和工具预算限制。拒绝同轮同名覆盖 |

文件工具由 [TurnFiles](../../server/src/modules/agent/files/turn-files.ts) 注入，不能由外部工具冒名注册。[目录](../../server/src/modules/agent/files/turn-file-catalog.ts)每次读取都校验原件属于当前用户且确实与当前会话关联。跨会话即使知道文件 ID 也不能读取，须先由用户在目标聊天发送。预览按纯文本或已支持的图片处理，生成工具不执行文件，不写桌面项目。临时聊天和私有插件专用流程不挂载工作区。

## 数据、接口与并发

同一份报告可在会话 A 作为产物，在会话 B 作为来源。个人文件库记录首次入库方式，会话摘要按实际引用关系归类。两者共用不可变的文件 ID。

| 位置 | 职责 |
| --- | --- |
| `cloud_files.origin` | [迁移](../../server/prisma/migrations/20261227030000_cloud_file_origins/migration.sql)把已有文件标记为 uploaded，新增 generated 与索引。复用时保留首次来源，内容变更会生成新 ID |
| `message_files` | 用户消息关联输入附件，已完成助手消息关联输出文件。沿用账号、会话、消息和文件的组合外键和位置顺序 |
| [文件列表](../../server/src/modules/agent/files/cloud-file.service.ts) | `GET /api/agent/files` 支持普通库查询，传 `conversationId` 和 `group=source` 或 `group=artifact` 时按消息角色分组。组内按最近引用排重，每页 30 项。分组游标绑定用户、会话和分组，不能与普通列表混用。列表不读正文 |
| [消息契约](../../packages/contracts/src/agent/message.ts) | `generatedFiles` 只含文件 ID、名称、类型和字节数。回读历史及重复提交可取得同一份元数据。权限隐藏、失败或终止的回复不返回生成卡片 |
| [共享工作台](../../packages/workspace/src/chat/_components/file-library/) | 侧栏只在用户打开时请求元数据，消息状态变化或删除后刷新。Web 使用 Blob 下载，桌面由主进程按 ID 获取文件并让用户选择保存位置 |

[完成回答](../../server/src/modules/agent/conversation/generation.ts)时，服务端在[同一事务](../../server/src/modules/agent/files/publish-files.ts)检查登录、账号、租约、持久化进度和受保护来源，更新消息状态，校验个人库 256 MiB 配额，保存原件和有序关联。停止、失去执行权、超额或写关联失败不会发布半份结果。受保护的工具或 MCP 历史不允许在该轮发布独立文件。

[后台恢复](../../server/src/modules/agent/runtime/turn-recovery.ts)校验登录、模型目的地和检查点。读取结果以占位符进入图状态，恢复时在当前权限下重读。生成草稿的调用参数可能留在检查点中供重建，不能把它当作只含元数据的日志。旧纯文本任务缺少目的地指纹时继续按原权限恢复。删除文件不会擦除已经输出的答案或历史检查点，备份和检查点均需按敏感数据管理。

## 取舍与参考

小附件继续使用 PostgreSQL 存原件。当前是有界的文本检索，未实现 PDF、Office 解析、OCR、向量检索或二进制文档生成。大文件场景需另行引入对象存储、提取任务和可撤销的分段索引。

交互参考 [ChatGPT 文件库](https://help.openai.com/en/articles/20001052-using-library-to-manage-files-in-chatgpt)及 [Codex 项目上下文](https://learn.chatgpt.com/docs/projects?surface=app)。按需列举、搜索与分段读取借鉴 [Open WebUI](https://docs.openwebui.com/features/knowledge/) 和 [Deep Agents 文件后端](https://docs.langchain.com/oss/javascript/deepagents/backends)。这里的权限与数据模型由 Best 实现。
