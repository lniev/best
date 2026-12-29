# @best/desktop-sdk

受信桌面工作台通过 [getLocalAgent](src/index.ts) 获取可选接口。用 `request({ op: 'snapshot' })` 获取当前登录的引擎、项目与任务，用 `onChange` 订阅变化后重新读取快照，组件卸载时调用返回的退订函数。无原生接口时仍可使用云端聊天。

[契约](../contracts/src/agent/local-agent.ts)规定可用命令。[preload](../../desktop/src/preload/agent.ts) 限定调用入口，[主进程](../../desktop/src/main/agent/index.ts)核对窗口和登录。插件继续使用独立的 [plugin-sdk](../plugin-sdk/)，无法继承工作台的项目授权。

[桌面架构与验收](../../docs/design/13-desktop-architecture.md)
