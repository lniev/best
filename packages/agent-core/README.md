# @best/agent-core

[包根](src/index.ts)导出 `AgentAdapter`、`AgentTurn` 等类型。桌面端注册适配器时提供安装状态、可用模型和本轮执行方法。主进程核对项目、会话和身份，适配器只绑定服务提供方返回的原生会话标识。

本包仅共享第三方 Agent 适配接口，供桌面端以协议类型对接外部 Agent。云端对话由服务端驱动，不在本包内执行。本包以 TypeScript 源码接入桌面构建。

[桌面架构与验收](../../docs/design/13-desktop-architecture.md)
