# Everon Web

Everon 的用户端前端工程，基于 Next.js（App Router）、React、TypeScript 和 Tailwind CSS。平台管理后台是同级独立工程 [`../admin`](../admin/README.md)（Vite + React + Ant Design），不在本工程的页面路由内。

## 快速开始

在仓库根目录执行：

```sh
pnpm dev:web      # 启动 web 开发服务器
pnpm build:web    # 构建 web
pnpm api:generate # 先刷新 server/openapi.json，再生成并构建共享 API 客户端
```

在 `web/` 目录执行：

```sh
pnpm dev
pnpm build
pnpm start
pnpm lint
pnpm api:generate # 使用已有的 server/openapi.json，转发给 @best/api-client
```

开发和 `next start` 默认访问 [Web 首页](http://web.localhost:4311/) 或 [登录页](http://web.localhost:4311/login)。首页保持公开，登录后显示当前账号、进入聊天和退出按钮。`/login?returnTo=…` 接受首页路径（可带查询参数或锚点）、`/chat` 和 `/chat/<会话 UUID>`，其他值回到 `/`。

### 工作区与个人技能

- 登录后直达 `/chat` 或 `/chat/[id]` 默认打开「会话」。左侧一级栏可切换「会话」和「技能」，点击左下角头像，选择「设置」，在「通用 → 外观」中可切换浅色、深色或跟随系统。头像菜单也可查看当前账号并退出登录。「Agent 管理」可查看和刷新 Everon Cloud 平台模型，或新建云端会话。安装检测、路径管理和本机 Agent 需要桌面端。可用 Tab 聚焦图标查看提示，用 Enter 或空格操作。窄屏时从内容顶部打开对应列表。
- 模块切换只改变工作区视图，保留聊天地址、选中会话、搜索、模型和未发送的草稿。正在生成的回复继续接收，切回「会话」可停止。切换会话、离开工作区或退出仍会取消当前请求。刷新后回到会话视图。外观偏好按账号保存在当前浏览器本地，存储受限时只在当前工作区有效。聊天和技能未保存的编辑在退出或换号时清空。
- 在「技能」中新建、编辑和删除的技能保存在当前登录账号中。列表按游标分页，搜索匹配本人全部技能的名称、标识和描述，选中时才读取 Markdown 指令。修改和删除会校验版本。如果另一页面已更改或删除该技能，请先复制未保存的内容，再重新加载。
- 「启用技能」和「允许自动匹配」相互独立。已有技能的开关立即生效，不会提交正在修改的表单内容。新建时随表单保存，新建和导入的技能默认关闭自动匹配。启用后可手动选择。未手选时，只有已启用并允许自动匹配的技能会参与候选。需要 Zev 筛选时，会发送本轮必要的脱敏文本、候选技能名称与短描述。当前会话模型可决定不使用技能，选中时会收到对应技能的指令正文。请勿在技能中填写密钥等敏感信息。
- 如果浏览器中有当前账号的旧版技能，可点击「导入本地技能」，核对名称和标识后确认上传。取消确认不会上传，停止导入无法撤回已发出的请求。导入按条创建，标识冲突不覆盖，失败后可核对再重试。浏览器保留旧版原件和已成功导入的记录标记，不再写入技能正文。若存储权限受限或标记被清除，请先核对账号中的技能，避免重复导入。

### 聊天

- **「+」菜单**。从「选择技能」或「选择工具」打开本轮选择器，也可以直接输入 `/skills` 或 `/mcp`。工具入口只在当前会话支持时提供。选中的技能和工具显示在输入框内，点击标签上的叉号可单独移除。
- **命令面板**。输入 `/` 查看代码审查、使用情况、个人技能、新建聊天、快捷提问、模型和 MCP 工具等当前可用的操作。继续输入可筛选。用上下键移动，回车或 Tab 选择，向右展开子菜单，向左或 Esc 返回。代码审查只填入提示，发送前仍可修改。
- **文件与图片**。点「+」选择附件或本地文件夹，也可以粘贴截图或拖入文件。文件夹索引只保留在当前页面，输入 `@` 可检索名字。单独选择文件才读取内容，目录引用只传递相对路径。浏览器不能核验硬链接身份，发送前请检查预览。在回答的代码块里选中文字后点「加入对话」，可带上代码语言和行号，无选区时引用整段。
- **发送边界**。每轮最多 10 项。支持 PNG、JPEG、WebP，单图最多 4 MiB、2400 万像素，图片合计 8 MiB。单份 UTF-8 文本最多 32768 个字符，文本总计 60000 个字符。选择支持图片的模型。附件可与已启用技能一起使用，不能和工具或插件同发。普通聊天自动保存附件，点左侧「文件库」选择「全部文件」或「当前对话」，也可通过「+」复用。同一对话可以直接追问，Agent 会按需查找原文。右侧栏「摘要」展示来源、工具调用次数和生成产物。回复下的文件卡片支持预览、下载和加入草稿，文件库可按「上传」「生成」筛选。普通附件支持转入后台。临时聊天不写入消息历史和文件库。详见[云端文件工作区](../docs/design/16-cloud-file-workspace.md)。回答仍可能引用附件中的内容。
- **排队和用量**。普通文字对话生成时可排队最多 10 条文字，按顺序处理。只有上一条回复完成且历史核对一致后才继续。停止、换会话、切换工作区、退出或失败会取消后续队列。技能、工具、插件、重试和带附件的请求不自动排队。点击输入框圆环或选择 `/usage` 查看用量。供应商完整上报时显示本轮 Token 消耗，按最后一次主请求输入和服务端配置的窗口估算占用，有计时数据时显示平均输出速度（tok/s）。Everon Cloud 由服务端管理压缩。
- **部署**。按序应用服务端迁移直至[云文件来源](../server/prisma/migrations/20261227030000_cloud_file_origins/migration.sql)，更新服务端和共享包。普通聊天 JSON 上限为 12 MiB，外部反向代理也需允许对应大小。桌面本机 Codex 的项目权限、原生指令补充和线程压缩不由浏览器执行。

- 登录后打开 [新对话](http://web.localhost:4311/chat)，可在输入框右下角选择模型。列表仅展示本人有权使用且已启用的模型名称。只有平台默认模型在列表中时才预选，否则即使只有一个也需手动选择。无可用模型时请联系管理员，加载失败时可重试。
- 选择模型不会创建会话。首次提交有效消息时，Web 将选中的平台模型 UUID 作为 `modelId` 传给 `createConversation`，随后切换到 `/chat/[id]`。继续对话时，点击右下角的模型名称或使用 `/model` 可选择下一轮的模型。新问题携带所选 `modelId`，新模型可收到允许共享的历史。切换不改变已发送或已排队消息的选择，重试由服务端沿用原回复的模型。会话和消息按游标加载，草稿只保存在当前聊天工作区的内存中，按身份和会话隔离。
- 通过同源 `listAvailableModels` 按用户读取可用列表，进入对话、窗口重新聚焦或创建、发送、重试收到 403 时重新确认。403 不自动重发，保留消息草稿。手选的模型失效后需重新选择，已有对话的模型停用或撤权后仍可查看和管理历史，可手选其他获准模型继续提问。原模型不可用时不能重试原回复。已开始的回答仍可完成或停止。
- 点击聊天页右上角的侧栏图标可查看「会话信息」和「执行进度」。会话信息区分本轮或上轮模型与下一轮选择，只有收到用量数据时才显示用量。进度显示最近一次执行的状态、可见步骤和排队情况。窄屏下以抽屉打开，可按 Esc 关闭。Web 不读取桌面项目文件。
- 右键点击云端会话、聚焦后按 `Shift+F10` 或使用「…」，均可打开置顶、重命名和删除菜单。打开菜单不会切换当前会话。
- 左侧栏按服务端顺序显示「置顶」和「最近」。搜索框按原值显示，去除首尾空白后防抖 250 毫秒，清空立即恢复普通列表。服务端在本人未删除的非空会话中匹配标题和消息正文。列表按用户和搜索词隔离，切换条件取消旧请求并从第一页开始。直接访问较早的会话或搜索未命中时，按会话 ID 读取标题和当前模型。
- 重命名、置顶和取消置顶通过 `updateConversation` 单独提交标题或置顶状态，不改变最后对话时间。确认删除后调用 `deleteConversation` 软删除，清理该会话的查询和草稿。删除当前会话会回到 `/chat`，生成中的会话需要先停止。写请求均禁用自动重放，排序和搜索成员在写入后由服务端重新确认。
- 共享布局中的客户端使用 React Query 读取历史，通过 AI SDK `useChat` 订阅单次生成。生成走当前 Web 身份的同源流式请求，不自动重放。刷新、切换或断线后通过历史确认结果，对仍在生成的回答只做有限次数的回查。
- 用户消息保持纯文本。助手回复用 Streamdown 渲染 Markdown，生成中临时补全未闭合标记，结束、停止或失败后按原文静态展示。复制始终使用原始回复。围栏代码通过 `@streamdown/code` 在本地按需高亮，跟随聊天主题，语言未知或未加载时显示等宽原文。回复跳过原始 HTML，图片只显示替代文字，链接仅允许显式 HTTP(S) 地址。
- 停止会取消本地请求。服务端确认最新回答已停止或失败后，可以手动重试。重试保留原问题和历史回答，使用新的 `clientMessageId` 和原助手消息的 `retryOf`。模型配置仅在服务端提供。

### 本地认证和同源代理

- 请先启动 Nest。Web 的 `src/proxy.ts` 将 `/api` 及子路径转给 `API_BASE_URL`，默认 `http://127.0.0.1:4310`。它是服务端源地址，不带 `/api`。例如，后端使用 4315 时，在 `web/` 执行 `API_BASE_URL=http://127.0.0.1:4315 node --run dev`。覆盖 Web 监听端口可在命令末尾追加 `-- -p 4316`。浏览器端保留相对路径，勿用 `NEXT_PUBLIC_API_BASE_URL` 指向后端绕过同源代理。
- Web 和管理端分别使用 `web.localhost`、`admin.localhost`。Cookie 不按端口隔离，不能统一用 `localhost`。错误的 Host 返回 421。代理校验写请求的 Origin，保留 `Sec-Fetch-Site` 供 Nest 执行 CSRF 校验。仅在浏览器缺少该头且 Origin 精确匹配时，才同步调整 Origin 以匹配 Next 转发后的 Host。
- 部署时为两个应用分配不同的 HTTPS 主机，在 Next 运行环境将 `WEB_ORIGIN` 设为用户端完整对外源地址，入口网关须保留真实 Host、Origin 和 Fetch Metadata。转发时保持后端设置的 Host-only、HttpOnly、SameSite 和 Cookie 路径不变。使用支持 Web Locks 和本地存储的浏览器。页面使用本地系统无衬线和等宽字体栈，不依赖 Google Fonts 等远程字体。

### 独立应用与 Web 嵌入

本人登记、启用或固定网址时不访问应用。每次打开和本人点击「独立打开」时，工作台重新向服务端核验账号、安装版本和精确目标，服务端负责公开地址解析。Web 在交接前再验证规范地址、当前视图和受保护域。浏览器无法固定 DNS 结果，须在部署网络防范分流、重绑定和内网访问。

- 在 Web 构建时设置 `NEXT_PUBLIC_PLUGIN_PROTECTED_DOMAINS`，与服务端 `PLUGIN_PROTECTED_DOMAINS` 保持一致。用逗号分隔 Everon 的主站、代理、管理端、别名及共享凭据根域。当前 Web 主机及其父子域自动受保护。请使用专属域及 Host-only Cookie。
- 个人应用无需预先配置即可登记，符合安全规则但未配置嵌入的应用可由本人独立打开。弹窗被拦截或核验耗时过长导致浏览器用户激活失效时，需要本人重新点击。仅交接核准的初始地址，新标签页没有 opener 和来源链接，后续跳转、网站自己的 Cookie、登录及关闭由外部浏览器管理。
- 仅为经审核的公开、自包含、无需登录的单页 HTML 设置 `NEXT_PUBLIC_PLUGIN_EMBEDS`。该公开 JSON 对象以完整规范 URL 为键，以响应解压后原始字节的 SHA-256 小写十六进制摘要为值。两个 `NEXT_PUBLIC_` 配置都会进入客户端产物，修改后需重新构建，不得包含秘密。用已核验的本地发布文件计算示例配置，切勿自动信任实时返回的摘要。

```sh
digest=$(shasum -a 256 calendar.html | cut -d ' ' -f 1)
export NEXT_PUBLIC_PLUGIN_EMBEDS="{\"https://calendar.example.org/month\":\"$digest\"}"
```

日历示例仅说明格式。假设 Web 来源为 `https://web.example.net`，受控应用须直接返回 HTTP 200 和下列响应头，不得同时设置 X-Frame-Options。这里仅接受精确的单条 frame-ancestors 策略，避免重建页面时丢弃应用自身的额外限制。

```http
Content-Type: text/html; charset=utf-8
Access-Control-Allow-Origin: https://web.example.net
Access-Control-Expose-Headers: Content-Security-Policy, X-Frame-Options
Content-Security-Policy: frame-ancestors https://web.example.net
```

Web 仅在主动打开时由浏览器发起无凭据、无 Referer 的 CORS 请求，仍会发送 Web 的 Origin。禁止跟随重定向。为限制内存占用，解压后超过 2 MiB 的内容会被阻止。校验通过后仅在独立的沙箱 srcdoc 中运行，受可信父层 CSP 约束，允许内联脚本与样式，不提供同源、外部资源、子导航、表单、弹窗、下载、Everon 数据或 SDK。宿主只报告容器已显示，无法确认应用业务成功。超时约 10 秒，不等同于拒嵌。目标、跳转和摘要异常或失败原因不明时不提供独立打开。

上线前审查文档中的动态代码、用户输入、文件选择、网络能力和导航行为。浏览器沙箱和 CSP 不能证明任意脚本没有旁路通信或无法消耗过多资源。不要配置不受控来源，不要为嵌入放宽主站安全策略。依赖外站登录、子请求或跨页导航的应用请保留独立打开方式。

## 当前目录结构

省略 `.gitignore`、`next-env.d.ts`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`node_modules/`、`.next/` 等文件与目录：

```text
web/
├── AGENTS.md                      # Next.js agent 约定，写代码前先读
├── README.md
├── package.json                   # 脚本与依赖
├── next.config.ts
├── tsconfig.json                  # strict；@/* 指向 src/*
├── eslint.config.mjs
├── public/                        # 静态资源（当前为起始模板文件）
└── src/
    ├── proxy.ts                   # 主机校验与同源 API 代理
    ├── api/
    │   ├── fetch.ts               # 为共享请求注入 Web 会话和服务端基址
    │   ├── index.ts               # request、apiFetch、raw、错误与类型
    │   ├── generated/             # 共享生成接口的 Web 适配层
    │   │   ├── client.ts          # 绑定 apiFetch
    │   │   ├── hooks.ts           # 在客户端绑定 Web 的 React Query
    │   │   └── index.ts           # getHello、useGetHello、查询选项等
    │   └── stream/.gitkeep        # 预留：流式请求封装
    ├── app/
    │   ├── layout.tsx             # 根布局，挂载 QueryProvider
    │   ├── query-provider.tsx     # React Query Provider
    │   ├── page.tsx               # 公开首页
    │   ├── _components/account.tsx # 当前账号和登录、退出入口
    │   ├── globals.css
    │   ├── favicon.ico
    │   ├── (auth)/
    │   │   └── login/
    │   │       ├── page.tsx
    │   │       └── _components/login-form.tsx
    │   └── (workspace)/           # 工作区路由分组
    │       ├── _components/       # 一级导航、工作区布局和 skills/ 个人技能视图
    │       ├── _hooks/            # 共享视图和主题状态
    │       ├── _lib/skills.ts     # 个人技能表单校验与旧版数据导入
    │       ├── agents/.gitkeep
    │       ├── chat/              # 新对话和历史会话共用布局
    │       │   ├── layout.tsx、chat-client.tsx
    │       │   ├── page.tsx、[id]/page.tsx
    │       │   └── _components/、_hooks/、_lib/
    │       ├── knowledge/.gitkeep
    │       └── settings/devices/.gitkeep
    ├── components/                # 跨页面复用组件
    │   ├── common/.gitkeep
    │   ├── layout/.gitkeep
    │   └── ui/                    # 包含消息、滚动容器和输入组件
    ├── config/.gitkeep            # 以下均为预留目录
    ├── constants/.gitkeep
    ├── hooks/.gitkeep
    ├── lib/clients.ts             # 浏览器会话和 QueryClient
    ├── stores/.gitkeep
    └── types/.gitkeep
```

## 路由与目录分工

### App Router 分组与页面私有目录

- 全部路由位于 `src/app/`。`(auth)` 和 `(workspace)` 是路由分组，不出现在 URL 中。`(auth)/login` 对应 `/login`，`(workspace)/chat` 对应 `/chat`。
- 页面专属的业务组件、Hooks、局部状态和校验等直接放在 `src/app/` 下对应页面目录，跟随页面就近组织，不另设集中存放各页面业务代码的目录。路由目录里以下划线开头的目录是私有目录，不参与路由，可按需使用 `_components/`、`_hooks/` 以及 `_schemas/`、`_store/` 等命名。
- 私有目录按需创建，不要按示例在磁盘上新增空目录或示例文件。只有跨页面或跨路由复用时，才上移到 `src/components/`、`src/hooks/`、`src/lib/` 等公共位置。
- 平台管理后台是仓库根的同级独立工程 [`../admin`](../admin/README.md)，不在本工程的 `src/app/` 路由内；本工程只承载用户端页面，不要在这里补管理页面。

### 共享通用能力

- `src/components/` 放跨页面复用组件：`ui/` 为基础组件，`layout/` 为布局外壳，`common/` 为通用封装。
- 跨页面的非 UI 共享代码保留现有公共位置：Hooks 放 `src/hooks`，工具与封装放 `src/lib`，类型放 `src/types`，配置放 `src/config`，常量放 `src/constants`；跨页面全局客户端状态放 `src/stores`。
- 页面局部状态不要提前上移到全局。

## API 边界与 Orval

### 请求与返回值

从 `@/api` 导入 `request`。标准 JSON 响应需要 HTTP 2xx 且 `code === 0` 才算成功。`request<T>` 的 `T` 是业务数据类型，默认返回 `data`，保留 `null`、`false`、`0` 和空字符串。传入 `returnResponse: true` 可取得完整的 `SuccessResponse<T>`。如需运行时校验，给 `schema` 传入**完整成功响应**的 Zod schema，类型会从中推导。

下面的分页路径仅作示例，`GET /api` 是当前已有的文本接口。

```ts
import { pageDataSchema, successResponseSchema } from "@best/contracts";
import { z } from "zod";
import { ApiError, request } from "@/api";
import { getHello } from "@/api/generated";

const schema = successResponseSchema(pageDataSchema(z.object({ id: z.number() })));
const page = await request("/api/items", { schema, params: { page: 1 } });
// page.list、page.total、page.page、page.pageSize

try {
  const full = await request("/api/items", { schema, returnResponse: true });
  // full.code、full.message、full.data.list、full.requestId
} catch (error) {
  if (error instanceof ApiError) {
    // 可按 error.kind 区分错误，按需读取 status、code、message、requestId 和 errors。
  }
  throw error;
}

const greeting = await getHello({ auth: false }); // GET /api，返回 string
```

- 两种模式遇到 HTTP 或业务失败都会抛出 `ApiError`。非 2xx 仍可用 `instanceof HttpError` 判断。网络、超时、主动取消、解析和响应校验失败分别对应 `network`、`timeout`、`abort`、`parse` 和 `validation`。生成函数的入参校验可能抛出 `ZodError`，现有会话错误原样传递。
- 普通 JSON 对象仅含 `data` 时保持原样。明确不使用统一格式的 JSON 可指定 `responseType: "raw"`。文本、文件和流可分别使用 `"text"`、`"blob"` / `"arrayBuffer"`、`"stream"`。`HEAD`、204 和 205 空响应返回 `undefined`。这些特殊响应不使用完整模式或成功响应 schema。
- 浏览器仅对同源 `/api` 业务请求注入 Web 的 `auth.fetch`，`auth: false` 跳过认证注入和续期。登录、刷新和退出只调用本端 `@best/auth-client`。服务端每次调用都创建新的请求客户端，不读取浏览器会话，使用 `API_BASE_URL` 作为可信源，未配置时回退到 `NEXT_PUBLIC_API_BASE_URL`。单次 `baseUrl` 只能解析地址，不能扩大可信范围。外站仅允许无凭据、无自定义头和无参数的普通 GET / HEAD。
- 请求支持 `signal` 和 `timeoutMs`，默认超时 30 秒。需要自行处理状态和响应体时，从 `@/api` 调用 `raw(path, { signal, replay: false })` 获取未读取的原生 `Response`，包括 HTTP 错误响应。它与 `responseType: "raw"` 返回未解包 JSON 的行为不同。流式或不可重放的操作显式传 `replay: false`，保留取消信号，若使用 React Query 还需设置 `retry: false`。

### 手写与生成边界

- [共享生成器](../packages/api-client/orval.config.ts) 生成普通业务接口，包括会话的创建、读取、搜索、更新、删除和消息列表，排除认证操作和流式接口。请从契约或生成配置修改，勿手改 `packages/api-client/src/generated/`。Web 的 `src/api/generated/` 只将 `createGeneratedApi` 绑定到本端 `apiFetch`，并在客户端通过 `bindHooks` 注入本端 React Query。增加接口后按需从 Web 入口导出。
- 生成函数及 Hook 固定返回业务数据。若需要完整响应，请单独使用 `request`，缓存时使用独立的 query key。服务端预取使用当前请求内创建的 `createQueryClient()`，不能跨请求共享缓存。

```ts
"use client";

import { useGetHello } from "@/api/generated";

export function useGreetingLength() {
  return useGetHello({
    request: { auth: false },
    query: { select: text => text.length },
  }).data; // number | undefined，省略 select 时为 string | undefined
}
```

### 生成命令与执行位置

- 仓库根目录执行 `pnpm api:generate`，先刷新 `server/openapi.json`，再生成并构建 `@best/api-client`。
- 规格已更新时，在根目录执行 `pnpm --filter @best/api-client run api:generate`，或在 `web/` 下执行 `pnpm api:generate` 转发至同一命令。Web 和 Admin 共用一份生成结果。

### 请求层回归测试

在 `web/` 下使用 Node.js 22.19 或更高版本执行 `node --run test`（也可用 `pnpm run test`）。命令先用 `tsc -p test/tsconfig.json` 检查全部单测及类型断言，再用 Node 内置测试运行器执行 `test/unit/` 下的 `*.spec.ts`，跳过只做类型检查的 `*.types.spec.ts`。

测试用模拟 Fetch 验证 Web 入口、`getHello`、按需续期、异步校验期间退出、原生响应取消和 SSR 中的 Hook 与缓存隔离。测试不会重新生成客户端，也不需要启动后端或登录。

## 校验与状态职责

- **Zod**：当前仅安装 `zod`，未安装表单库或客户端状态管理库。接口入参与响应校验由 Orval 生成的 Zod schema 和 `apiFetch` 完成；页面专属的表单/领域 schema 放对应页面目录（如 `_schemas/`，按需创建，当前尚未定义实际 schema）。不要直接引用未安装的依赖。
- **React Query**：管理服务端状态（请求、缓存、加载/错误、mutation 与缓存失效）。`src/app/query-provider.tsx` 已挂载到根布局，默认 `staleTime: 60_000`，浏览器端复用单例 `QueryClient`，服务端每次请求新建。优先通过生成物或页面私有 `_hooks/` 中的 Query Hook 读写接口数据，不把服务端数据复制进客户端 store。
- **客户端状态**：只放纯客户端状态（弹窗、选中项、草稿、界面偏好等）。页面局部状态放对应页面目录（React 内置状态/Context 或页面私有 `_store/`），跨页面状态放 `src/stores/`；当前 `src/stores/` 只有 `.gitkeep` 且没有安装状态管理库，可先用 React 内置状态/Context，新增依赖前先确认。

## 会话生命周期

- 登录表单使用 `@best/contracts` 的 `loginSchema`。页面通过 `useSession()` 订阅本端 `@best/auth-client`，登录、续期、退出由它直接处理。访问令牌仅在内存中，刷新凭证由浏览器管理。SSR 不创建浏览器会话。
- 刷新或新开标签页时，根 Provider 调用 `restore()`。恢复期间显示加载状态，网络异常可重试。普通认证请求在访问令牌剩余不超过 60 秒时先续期，闲置不轮询。仅 HTTP 401 且业务码为 20003 时触发响应后的续期，可重放请求最多重试一次。`auth: false` 跳过会话注入和续期。
- 同端标签页通过 Web Locks 协调轮换，认证客户端仅在本地存储写入无凭据的变更标记。退出、切换身份或会话明确失效会清理本端 QueryClient，同一账号续期保留缓存。后端仍决定访问令牌 15 分钟和会话最长 7 天的期限。

## 参考

- 编写 Next.js 代码前遵循 [`AGENTS.md`](./AGENTS.md)，并查阅 `node_modules/next/dist/docs/` 中当前安装版本的文档。
- [Next.js 文档](https://nextjs.org/docs) · [Next.js 学习](https://nextjs.org/learn) · [部署文档](https://nextjs.org/docs/app/building-your-application/deploying)
