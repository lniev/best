# 插件清单与包结构

[模块索引](../README.md) · [插件总览](README.md) · [安装与升级](lifecycle.md)

**v1 契约与校验已合入，细节以代码为准。** Best 在打开页面或运行程序之前，说明插件来源、可用平台、界面位置及权限范围。包结构与清单校验已通过 `@best/contracts` 的 `validatePluginPackage` 提供，服务端包上传（`server/src/modules/agent/plugin/plugin-package.ts`）与桌面本地安装（`desktop/src/main/local-plugins/manifest.ts`）均调用它。下文字段细节如有出入，以 `packages/contracts/src/agent/plugin-package/` 下的现行定义为准。

## 选择接入方式

| 已有应用          | 需要提供                                                     | 打开方式                                                               |
| ----------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 已部署的网页      | 在扩展中心登记名称、HTTPS 网址和可选图标，无须打包或新建服务 | Web 和桌面可打开。无法安全嵌入时，由本人选择独立打开                   |
| 纯静态应用        | 根目录的 `plugin.json` 和 `ui/` 资源                         | 隔离加载页面，可按需接入 SDK                                           |
| 原生文件处理程序  | 清单、界面和对应平台的受信程序                               | 仅受信桌面经本人确认启动，处理本次选定的文件                           |
| 完整本地 Web 应用 | 清单和自带界面的受信程序                                     | 仅受信桌面经本人确认启动，检查就绪后隔离加载服务页面，无须另做静态页面 |

轻量登记由 Best 保存来源绑定，默认不授予 SDK、会话或 AI 权限。需要宿主能力的网页必须在受控环境验证最终来源与页面实例，完成[握手](sdk.md)并获准。独立打开的页面没有 SDK 通道。只有技能或工具时，直接使用对应模块即可。

## 最小清单

将这份 `plugin.json` 和 `ui/index.html` 放入包中即可描述一个纯前端插件。它只声明工作区页面，省略 `permissions` 表示没有宿主权限。

```json
{
  "schemaVersion": 1,
  "id": "text-counter",
  "name": "字数统计",
  "packageVersion": "1.0.0",
  "views": [
    {
      "id": "main",
      "surface": "workspace",
      "kind": "page",
      "source": {
        "type": "bundle",
        "path": "ui/index.html"
      }
    }
  ]
}
```

## 标准文件和可选扩展

| 建议位置               | 何时需要       | 内容边界                                                                                      |
| ---------------------- | -------------- | --------------------------------------------------------------------------------------------- |
| `plugin.json`          | 必需，包根唯一 | 标识、版本、至少一个视图、可选入口、权限上限及可选扩展声明                                    |
| `ui/`                  | 自带静态页面时 | 隔离加载的页面与静态资源。声明式卡片可直接写在清单中                                          |
| `services/`            | 随包服务时     | 按目标平台明确列出的程序和只读资源，只能由桌面受控启动                                        |
| `skills/<目录>/`       | 附带技能时     | 每项按[技能包规则](../06-skills.md)校验 `SKILL.md` 及可选元数据、引用。技能文件不承担安装逻辑 |
| `README.md`、`assets/` | 可选           | 使用说明、图标等展示资源，不能替代权限声明                                                    |

工具和 MCP 可以只存逻辑引用，由用户另行绑定。插件清单与技能包的 `best.json` 分工独立。不要扫描目录自动注册工具、查找默认启动文件或执行安装、更新、卸载脚本。

## 清单字段

| 字段                           | 必填条件           | 规则                                                                                                                      |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`                | 必填               | 本版固定整数 1。遇到不支持的清单主版本，拒绝激活并提示所需版本                                                            |
| `id`、`name`、`packageVersion` | 必填               | 稳定标识、展示名、包版本。建议 `id` 使用小写短横线格式，1–64 位，首字符为字母。可信来源与 `id` 一起识别插件，改名不改身份 |
| `views`                        | 必填               | 非空。每项有唯一 `id`、展示区域 `surface`（`message` 或 `workspace`）和类型 `kind`（`declarative` 或 `page`）             |
| `entrypoints`                  | 可选               | `sidebar` 指定主工作区首页，`chat` 引用聊天可用的工具、卡片或右侧面板。入口不声明资源或授予权限                           |
| `minHostVersion`、`sdkMajor`   | 按需               | 最低 Best 版本和所需桥接协议主版本。页面调用 SDK 时必须声明 `sdkMajor`。包和宿主版本首版按三段非负整数比较                |
| `description`、`icon`          | 可选               | 纯文本说明与包内静态图标。图标读取不触发联网                                                                              |
| `bindings`                     | 引用已部署应用时   | 按 `id` 关联由本人核对的 HTTPS 来源，路径限定在该来源内。清单中不含账号和令牌                                             |
| `services`                     | 要求启动本机服务时 | 明确服务 `id`、类型、目标平台和包内程序。文件服务列举操作。由宿主判断是否支持相应运行方式                                 |
| `fileScopes`                   | 使用文件选择器时   | 按 `id` 指定文件数量、只读方式和允许的扩展名。仍由宿主校验文件身份、实际大小与内容边界                                    |
| `permissions`                  | 申请宿主能力时     | 每条仅给一个视图、一种操作、一个目标。缺省拒绝，无通配符，不跨视图继承                                                    |
| `skills`、`tools`、`mcp`       | 接入 AI 时按需     | 声明技能包路径、可绑定工具和连接用途。只存逻辑引用，安装和发现均不等于启用                                                |

各命名空间内 `id` 唯一。视图、服务、绑定和操作的 `id` 建议用字母开头的短标识，包含字母、数字、短横线或下划线，不能含点。引用服务操作时用点组合两个标识，如 `reader.compare`。首版拒绝未知核心字段、重复键和未解析引用。清单不能写入用户身份、连接密钥或直接当作可信定义的工具描述。

## 独立应用与聊天入口

**建议的 v1 语法。** `views` 描述可展示的内容，`entrypoints` 指定用户从哪里进入。主工作区和聊天右侧面板都可使用 `workspace` 视图。不能仅凭 `surface` 判断入口，也无须增加插件类型字段。声明 `entrypoints` 时至少提供以下一项，所有引用均按同一清单内的 `id` 解析。

- `entrypoints.sidebar.view` 指向一个 `surface` 为 `workspace` 的视图。仅声明此项为独立应用 App。例如将片段 `{"entrypoints":{"sidebar":{"view":"main"}}}` 合并到上面的字数统计清单顶层，即可指定首页。固定状态与顺序由宿主按用户保存，清单不能指定。
- `entrypoints.chat` 可按需列出 `tools`、`cards`、`panels` 三个 ID 数组，至少引用一个对象。`tools` 引用顶层 `tools[].id`，不能填远端工具名。`cards` 引用 `message` 视图，`panels` 引用 `workspace` 视图。卡片若有 `openView`，目标须列入 `panels`，点击时另核对 `views.open` 和目标视图权限。仅声明此项为对话型 Chat。
- 两项同时声明为混合 Hybrid。两处共用同一安装，入口引用不能替代工具绑定、启用或[逐次确认](permissions.md)。缺失引用或展示区域不匹配时拒绝安装。

**兼容早期 v1。** 省略整个 `entrypoints` 时，仍按原有视图、操作关联和授权处理。上面的字数统计仍可从扩展中心打开，下文“文档对比”的进度卡仍按 `progressView` 和 `openView` 工作。两例都不自动生成左侧入口，也不额外启用工具。旧宿主若不认识新字段，仍按未知核心字段拒绝，提示升级。

**日历示例。** 以下是同一份日历清单的顶层片段，省略插件标识、名称和版本。示例假设宿主已登记摘要组件 `summaryCard`。两个页面使用同一 HTTPS 绑定，查询工具由本人另行绑定到有权读取同一日历的个人 MCP 连接。去掉 `sidebar` 即为纯 Chat，保留 `month` 视图也不会产生独立应用入口。

```json
{
  "entrypoints": {
    "sidebar": { "view": "month" },
    "chat": {
      "tools": ["listEvents"],
      "cards": ["agenda"],
      "panels": ["eventDetail"]
    }
  },
  "bindings": [{ "id": "calendarSite", "kind": "page", "label": "日历" }],
  "views": [
    {
      "id": "month",
      "surface": "workspace",
      "kind": "page",
      "source": {
        "type": "deployed",
        "binding": "calendarSite",
        "path": "/month"
      }
    },
    {
      "id": "agenda",
      "surface": "message",
      "kind": "declarative",
      "component": "summaryCard",
      "openView": "eventDetail"
    },
    {
      "id": "eventDetail",
      "surface": "workspace",
      "kind": "page",
      "source": {
        "type": "deployed",
        "binding": "calendarSite",
        "path": "/events"
      }
    }
  ],
  "mcp": [{ "id": "calendarData", "label": "日程查询", "transport": "remote" }],
  "tools": [
    { "id": "listEvents", "binding": "calendarData", "name": "list_events" }
  ],
  "permissions": [
    { "view": "month", "action": "pages.open", "target": "calendarSite" },
    { "view": "agenda", "action": "views.open", "target": "eventDetail" },
    { "view": "eventDetail", "action": "pages.open", "target": "calendarSite" }
  ]
}
```

## 一个混合界面示例

`document-compare` 用同一份清单声明在线页、本地页和聊天进度卡。这里混用的是页面和声明式卡片，原清单未声明 `entrypoints`，不归为 Hybrid。示例仅说明契约，未附实际程序、签名或网址。`darwin-arm64` 只是本例的目标平台，首批支持平台待定。

```json
{
  "schemaVersion": 1,
  "id": "document-compare",
  "name": "文档对比",
  "packageVersion": "1.0.0",
  "minHostVersion": "1.0.0",
  "sdkMajor": 1,
  "bindings": [
    {
      "id": "online",
      "kind": "page",
      "label": "在线对比应用"
    }
  ],
  "views": [
    {
      "id": "onlineDetail",
      "surface": "workspace",
      "kind": "page",
      "source": {
        "type": "deployed",
        "binding": "online",
        "path": "/compare"
      }
    },
    {
      "id": "local",
      "surface": "workspace",
      "kind": "page",
      "source": {
        "type": "bundle",
        "path": "ui/index.html"
      },
      "requiresService": "reader"
    },
    {
      "id": "progress",
      "surface": "message",
      "kind": "declarative",
      "component": "taskCard",
      "openView": "local"
    }
  ],
  "fileScopes": [
    {
      "id": "pair",
      "count": 2,
      "mode": "read",
      "extensions": [
        ".txt",
        ".md"
      ]
    }
  ],
  "services": [
    {
      "id": "reader",
      "kind": "file",
      "target": "darwin-arm64",
      "entry": "services/reader",
      "operations": [
        {
          "id": "compare",
          "inputScope": "pair",
          "mode": "task",
          "result": "localRef",
          "progressView": "progress"
        }
      ]
    }
  ],
  "permissions": [
    {
      "view": "onlineDetail",
      "action": "pages.open",
      "target": "online"
    },
    {
      "view": "progress",
      "action": "views.open",
      "target": "local"
    },
    {
      "view": "local",
      "action": "services.start",
      "target": "reader"
    },
    {
      "view": "local",
      "action": "files.selectRead",
      "target": "pair"
    },
    {
      "view": "local",
      "action": "services.call",
      "target": "reader.compare"
    },
    {
      "view": "local",
      "action": "tasks.observe",
      "target": "reader.compare"
    },
    {
      "view": "local",
      "action": "tasks.cancel",
      "target": "reader.compare"
    },
    {
      "view": "local",
      "action": "tasks.readResult",
      "target": "reader.compare"
    }
  ]
}
```

- **在线页 `onlineDetail`。** 宿主按 `pages.open` 打开本人核对过的 `online` 来源下的 `/compare`。未绑定时只将该入口标为“待配置”。在线页不能使用本地选中的文件或读取本地结果。
- **本地页 `local`。** 新建对比时，宿主按 `services.start` 确认并启动匹配修订的文件服务 `reader`。页面使用[宿主 SDK](sdk.md)申请 `pair`，由本人选定两份只读的 `.txt` 或 `.md` 文档。Web 或不匹配的平台提示桌面要求，保留已配置的在线入口，不探测本机地址、不启动程序、不自动改送在线处理。
- **进度卡 `progress`。** 在聊天中发起且仍有权限时，Best 按实际任务绘制 `taskCard`，只显示允许的状态和进度。点击才按 `views.open` 打开 `local` 查看原任务。没有关联会话的任务只出现在任务列表。默认不展示路径、文件名或差异正文，不把文件或结果加入模型上下文。

`operations` 只接受对象列表。`reader.compare` 将操作 `compare` 与输入范围 `pair`、任务模式 `task`、本机结果 `localRef` 和进度卡 `progress` 关联。调用、观察、取消、读取结果各自核权。卡片的跳转权限不含查询任务或读取结果的权限。关闭最后一个面板后，宿主已受理的任务默认继续到结束。

### 换成完整本地 Web 应用

若由服务同时提供页面和业务逻辑，可改用[服务页的替换片段](services.md)。`local` 的 `source` 改为 `{"type":"service","service":"app","path":"/"}`，并将 `requiresService` 设为 `app`。服务声明为 `{"id":"app","kind":"web","target":"darwin-arm64","entry":"services/app"}`。只为此视图申请目标为 `app` 的 `services.start` 和 `pages.open`，不沿用文件对比权限。宿主只加载经校验的就绪实例，页面不能指定本机地址或端口。

## 可选的 Skill、工具与 MCP 绑定

以下是独立的清单片段，未包含在上面的文档对比示例中。技能 `explain` 依赖逻辑工具 `readSummary`，后者通过 `reports` 引用待绑定的个人连接。

```json
{
  "skills": [
    {
      "id": "explain",
      "path": "skills/explain",
      "requiresTools": [
        "readSummary"
      ]
    }
  ],
  "mcp": [
    {
      "id": "reports",
      "label": "用户选择的报告服务",
      "transport": "remote"
    }
  ],
  "tools": [
    {
      "id": "readSummary",
      "binding": "reports",
      "name": "get_summary"
    }
  ]
}
```

本人选择[个人 MCP](../09-mcp.md) 连接、核对并逐项启用工具，宿主保存实际来源、工具标识及修订。`get_summary` 只用于提示候选，禁止按名称自动绑定。技能只能使用已解析且获准的逻辑 ID。未绑定、未启用或工具定义变化时，仅依赖该工具的动作不可用。

执行前由本人确认本次调用的参数和目标，结果交给模型前再单独确认发送内容和接收方。声明、发现、安装或启用都不能代替这两次确认，也不授予读取 `pair` 或本地差异的权限。

## 解析规则与安装校验

1. **只读预览。** 只解析清单和资源目录，不联网、不启动程序。建议限制包体积、展开总量、文件数和嵌套深度。拒绝绝对文件路径、越界引用、符号链接、规范化后重名、缺文件、未知执行方式、任意命令行和启动钩子。页面路由 `/compare` 只在绑定来源内解析，不能替换协议或主机。
2. **检查兼容性。** 未知清单主版本或宿主低于 `minHostVersion` 时拒绝激活并提示所需版本。SDK 主版本不匹配只限制依赖 SDK 的入口。包版本号不能作为信任凭据或并发条件。
3. **解析引用。** 核对来源、视图、按钮、服务、操作、输入范围、进度卡、工具和权限目标。声明式卡片只能使用宿主登记的组件与动作。拒绝未声明的目标、循环打开链和宿主不认识的执行方式。已声明但本人尚未绑定、授权或当前设备不支持时，只限制关联入口或动作。
4. **确认安装。** 展示来源、版本、可用入口与[权限差异](permissions.md)。确认后保存不可变修订，不自动打开页面或启动服务。运行时按当前用户、设备、安装修订、视图、动作、目标和实际授权复核。
5. **升级与移除。** 同版本内容变化不能覆盖原修订。新增权限、更换来源、程序或工具定义需重新确认。普通升级建议等原修订任务结束再切换。撤权或停用优先停止受影响任务，停用撤销入口和执行权限。卸载清理插件专属资源，保留本人独立创建的技能、MCP 连接和仍有权回看的聊天历史。

封装格式、来源校验及签名发布方式、资源限额和首批平台待定。首版不引入插件市场、企业分发或业务审批流程。

**验收预期。** 将 `openView` 指向不存在的视图、把 `entry` 指向包外或把操作对象换成字符串，均应拒绝安装。提高最低宿主版本后应提示升级。原清单在 Web 上可打开已绑定的在线页，不能运行 `reader`。
