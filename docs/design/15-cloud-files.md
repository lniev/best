# 15 云端文件库与消息附件

[模块索引](README.md) · [Agent 运行时](04-agent-runtime.md) · [消息与历史](10-message.md)

## 用户看到的行为

在普通会话 A 把一张截图和一份说明一起发送。服务端受理消息后，两份文件出现在本人文件库。进入会话 B，通过输入框的「+」或左栏「文件库」选中说明，确认后它会出现在草稿里，点击发送才交给模型。两条消息指向同一份说明。会话 A 的「当前对话」列出两份文件，B 只列说明。

- **全部文件** 展示当前账号的已保存文件。按文件名搜索，按上传或生成来源筛选，支持预览、下载、多选和删除。文件库与模型、桌面本机项目无关。
- **当前对话** 在已创建的云端聊天中可用。按消息引用筛选并去重，只列仍可读取的原件。删除聊天不自动删除个人库中的文件。
- **普通聊天** 发送后自动入库。当轮选择的附件会直接发给模型。后续可通过[会话文件工具](16-cloud-file-workspace.md)按需读取，生成文件挂在对应回复下。后续聊天可以看到以前的文字回答，其中可能包含此前从文件摘录的信息。
- **临时聊天** 使用单独入口。新附件不入库，临时内容不进入普通历史、搜索、恢复任务或 LangGraph 检查点。只在当前界面保留多轮文字，关闭、离开或账号失效时清理。选用库中已有文件不会删除原件。消息和附件仍需发送到所选模型服务，供应商的保留策略独立于 Best。
- **后台任务** 普通消息允许将带附件的本轮任务转入后台。任务进行中拒绝删除当轮显式附件。已完成的任务不再占用活动引用保护。临时聊天、设备绑定和私有插件操作保留前台边界。

## 社区实现与取舍

| 实现 | 聊天如何关联文件 | 对 Best 的启发 |
| --- | --- | --- |
| [Dify 消息文件](https://github.com/langgenius/dify/blob/main/api/models/model.py#L1710-L1735) 与 [上传记录](https://github.com/langgenius/dify/blob/main/api/models/model.py#L2135-L2156) | 关联记录指向消息，上传记录另存租户、存储类型、对象键和名称。实际内容由[文件服务](https://github.com/langgenius/dify/blob/main/api/services/file_service.py#L228-L263)写入存储 | 把文件身份与消息分开，可以追溯到具体一轮 |
| [Open WebUI 会话文件](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/models/chats.py#L262-L274) | 聊天与文件组成唯一键，消息 ID 可以为空。文件本身有[独立记录](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/models/files.py#L15-L28)，支持[本地和对象存储](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/storage/provider.py) | 同一文件在一个会话中多次使用时，列表仍只出现一次 |
| [LibreChat 文件模型](https://github.com/LibreChat-AI/LibreChat/blob/main/packages/data-schemas/src/schema/file.ts#L45-L82) | 文件带有路径、文件 ID、会话 ID 和消息 ID 等元数据，可使用 [S3 存储](https://www.librechat.ai/docs/configuration/cdn/s3) | 原件存储、展示信息和模型上下文是不同职责 |

[ChatGPT 文件库](https://help.openai.com/en/articles/20001052-using-library-to-manage-files-in-chatgpt)用于对照用户体验。以下是 Best 的实现，不代表 ChatGPT 的内部数据库设计。

## 数据关系

```mermaid
erDiagram
    USERS ||--o{ CLOUD_FILES : owns
    USERS ||--o{ CONVERSATIONS : owns
    CONVERSATIONS ||--o{ MESSAGES : contains
    MESSAGES ||--o{ MESSAGE_FILES : references
    CLOUD_FILES ||--o{ MESSAGE_FILES : reused
    MESSAGES ||--o| CLOUD_TURN_JOBS : resumes
```

| 实体 | 职责 |
| --- | --- |
| [cloud_files](../../server/prisma/agent/cloud-file.prisma) | 按账号保存不可变的原件、名称、类型、字节数、摘要、创建和最近使用时间。相同账号、同名、同类型且字节相同复用 ID。同名内容变化得到新 ID，既有引用不漂移 |
| [message_files](../../server/prisma/agent/conversation.prisma) | 每行一个附件位置，主键为消息 ID 和位置。通过账号与会话、会话与消息、账号与文件三组外键阻止跨账号串联。列表按文件 ID 去重，原消息仍能保持发送顺序 |
| messages.attachment_meta | 不可变的历史快照，保存名称、摘要和有序 ID。引用请求另存请求摘要供幂等核对。旧版 v1 只有名称和摘要，无法补出原件 |
| [cloud_turn_jobs](../../server/prisma/agent/cloud-turn.prisma) | 绑定原助手消息及执行租约，带附件或启用文件工作区时另绑定模型服务目标的指纹。文件内容不重复写入任务表 |

## 后端与事务

1. [共享契约](../../packages/contracts/src/agent/cloud-files.ts)约束文件列表、详情、临时消息。[普通消息](../../packages/contracts/src/agent/message.ts)接受新附件和有序 `fileRefs`。复用时只提交 ID 和位置，服务端重新核验实际内容及合计限额。
2. [会话服务](../../server/src/modules/agent/conversation/conversation.service.ts)先检查会话所有权、重复请求、模型和当前登录，再在同一个 PostgreSQL 事务内保存文件、用户问题、顺序关联和助手占位。准入失败整批回滚。受理后模型失败会保留已保存的文件和失败历史。
3. [文件服务](../../server/src/modules/agent/files/cloud-file.service.ts)按账号串行处理配额、复用与删除。列表查询不取正文，按创建时间和 ID 分页，游标绑定账号、搜索词、来源和对话范围。预览、下载、显式引用和授权范围内的工具读取都会校验原件。删除文件清理活引用，保留已发送消息、文件名和已有回答。
4. [恢复入口](../../server/src/modules/agent/conversation/message-files.ts)核对原问题、关联数量、顺序、账号、文件摘要和名称。模型、登录、授权、文件或目的地不匹配时停止，不替换为同名文件，不向新目标发原文。临时聊天通过[独立服务](../../server/src/modules/agent/temporary/temporary-chat.service.ts)流式回答。
5. [工作台](../../packages/workspace/src/chat/_components/file-library/)由 Web 和桌面共用。Web 下载使用临时 Blob，桌面通过[受信主进程](../../desktop/src/main/agent/save-cloud-file.ts)按 ID 取回并让用户选择新路径。页面不能传入任意保存路径。

## 边界与部署

当前支持 UTF-8 文本、PNG、JPEG 和 WebP。每轮最多 10 项，单图最多 4 MiB 且不超过 2400 万像素，图片合计 8 MiB，单份文本 32768 个 UTF-16 码元，文本合计 60000 个码元。个人库配额为 256 MiB。删除为直接删除，当前没有回收站。

这一版在 PostgreSQL 的 `bytea` 字段保存原件。现有小附件能与消息一起提交或回滚，部署无需额外对象存储凭据。代价是数据库、备份和复制负担随文件增长。以后支持大文件时，可以把原件迁至私有对象存储，保留文件 ID 和消息关系，增加分段上传、待提交状态、读回校验与孤立对象回收。模型检索大文件时应单独核对授权和引用范围。

先应用[文件表迁移](../../server/prisma/migrations/20261227020000_add_cloud_files/migration.sql)、[关联与快照迁移](../../server/prisma/migrations/20261227021000_file_references/migration.sql)和[文件来源迁移](../../server/prisma/migrations/20261227030000_cloud_file_origins/migration.sql)，再升级服务端及工作台。多实例恢复须保持相同模型路由。数据库备份按含用户原件的敏感数据处理，恢复时需同时保留消息、文件、引用和任务记录。
