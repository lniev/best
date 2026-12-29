# 桌面本机后端插件

在 macOS 桌面端，选择 **插件 → 插件 → 本机后端 → 导入目录**。选择包含 `plugin.json` 的文件夹。预览只读取声明的文件，确认安装会保存这一次的快照，默认停用。预览票据限当前账号使用一次，五分钟后过期。原始目录改动不会自动生效。

## 试用两个示例

先在聊天里添加并授权项目。安装示例，打开插件开关，点盾牌，选择项目、工具和所需权限，保存。首次授权和扩大范围时由桌面端确认。在该项目的下一轮本机聊天中试用。

| 导入的文件夹 | 勾选项 | 可以发给 Agent 的消息 |
| --- | --- | --- |
| [node-report](backend-examples/node-report) | `readme_report`、读取项目文件 | 请用插件工具 readme_report 告诉我当前项目根目录 README.md 的字节数。 |
| [python-stats](backend-examples/python-stats) | 只勾选 `text_stats` | 请用插件工具 text_stats 统计“你好，Best”的字符数和行数。 |

第一个示例要求所选项目有 README.md。第二个只处理传入的文本。桌面端会把工具结果交给所选 Agent，结果可能发送给模型。插件本身没有联网权限时，这条结果通道仍然存在。

## 开发约定

- 使用 [v1 契约](../../../packages/contracts/src/agent/backend-plugin.ts)。每个目录有唯一的小写短横线分隔 ID、三段数字版本号、一个后端入口和 1 至 32 个工具。额外源码或数据文件逐个写入 `backend.files`，最多 31 个。只接受相对路径和 UTF-8 普通文本文件，不接受隐藏文件、软链接或硬链接。
- Node.js 用 `.mjs` 或 `.cjs` 导出函数，Python 用 `.py` 定义函数。函数名与工具名相同，参数依次为 `args` 和 `context`。读取项目根路径用 `context.projectRoot` 或 Python 的 `context["projectRoot"]`。没有文件权限时这个值为空。函数直接返回可 JSON 序列化的结果。不要向标准输出写日志。
- `inputSchema` 为单层对象，只支持字符串、布尔值、整数和数值。列出 `properties`，按需设置 `required`，并指定 `additionalProperties: false`。最多 32 个参数，字符串最长 8192 个 UTF-16 码元。宿主还会检查 MCP 请求总大小。
- 每个包最多 512 KiB，清单最多 32 KiB，单个源码文件最多 256 KiB，单账号最多安装 24 个后端。单次调用超时 20 秒，标准输出最多 64 KiB，最终结果文本最多 8000 个 UTF-16 码元。
- 需要可用的系统 Node.js 或 Apple Command Line Tools 中的 Python 3。Node.js 查找范围包括 PATH、Homebrew 和 NVM，排除项目内运行时。Python 以隔离模式启动。当前不自动安装依赖，不支持常驻服务或原生 Node.js 扩展。运行时或沙箱不可用时拒绝执行。

## 授权与撤销

| 控制项 | 实际效果 |
| --- | --- |
| 工具 | 逐个选择。未选中或所需权限不完整的工具不会列出，也无法调用。 |
| `project.read` | 读取所选项目文件。写权限需要另行勾选。 |
| `project.write` | 允许创建、覆盖和删除项目文件。已完成的写入不会随撤权自动回滚。 |
| `network` | 允许对外建立 TCP 连接，包括访问本机服务。没有按域名过滤。 |

每个工具进程只获得自己声明的权限。即使另一个工具有写权限，读取工具仍不能写文件。Agent 处于只读模式时隐藏需要写文件或联网的本机工具。沙箱限制项目外访问，并限制访问 .git、.env 和部分常用凭据文件，不能据此假定项目内所有敏感内容都能被识别。文件读写权限覆盖项目范围，请只授权可信插件。

在盾牌菜单里可以清除此项目授权。停用插件会清除所有项目授权，升级要求更高版本并重置启用和授权状态。项目撤权、升级、停用或卸载时，旧链接失效，对应运行中调用会被取消。卸载保留原始文件。已有目录插件的页面 SDK 继续使用独立的项目授权，终端权限可能访问项目外文件。

## 执行链路

[主进程注册表](../../../desktop/src/main/backend-plugins/registry.ts) 管理本机快照和授权。它们按账号保存在现有加密 SQLite 的独立记录中，不经云端安装接口。渲染进程只收到清单、摘要和权限状态。新版本可以读取尚无本机插件记录的旧资料。要切回旧版客户端，建议先卸载本机后端，旧版可能无法识别新增的索引字段。

[工具绑定](../../../desktop/src/main/backend-plugins/bindings.ts) 参考了 [DeepSeek Harness 的工具注册和注销](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/tools/src/index.ts#L162-L190) 及 [MCP 管理器](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-manager/src/index.ts)。Best 沿用自有的任务生命周期和回环 MCP 服务，没有引入 Cordis 运行时。

主聊天和侧边聊天的本机任务共用 `best-plugins`。Codex、Kimi 等支持 HTTP MCP 的 Agent 用 `plugin_tool` 的 `op=list` 获取本轮的 `linkId`，再用 `op=call`、`linkId` 和 `args` 调用。无参数工具可以省略 `args`，桌面端会补成 `{}`。需要参数的工具仍会检查必填字段。主进程校验账号、项目身份、工具、快照和参数，在 [macOS 沙箱](../../../desktop/src/main/backend-plugins/sandbox.ts) 中为单次调用启动独立进程，完成后清理临时目录。Web 和 Best Cloud 不接入本机后端。
