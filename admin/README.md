# Everon 平台管理

Everon 平台的管理后台是根 pnpm 工作区中的独立 SPA，基于 Vite、React、TypeScript 和 Ant Design。登录仅确认当前账号的会话状态，不授予管理权限。接口授权仍由服务端负责。

## 命令

在仓库根目录执行（工作区包名为 `admin`）：

```sh
pnpm --filter admin dev        # 启动 Vite 开发服务器
pnpm --filter admin typecheck  # tsc -b，类型检查，不生成 JS 产物
pnpm --filter admin lint       # oxlint
pnpm --filter admin build      # tsc -b && vite build，产物输出到 admin/dist
pnpm --filter admin preview    # vite preview，预览前需先执行 build
```

根目录还提供工作区级脚本：

```sh
pnpm dev     # pnpm -r --parallel run dev
pnpm lint    # pnpm -r run lint
pnpm build   # pnpm -r run build
```

根目录没有 `typecheck` 脚本，单独检查管理后台时使用 `pnpm --filter admin typecheck`。`admin` 当前没有测试脚本。

## 本地登录与接口代理

先确保 Nest 已启动。开发默认访问 `http://admin.localhost:4312/login`，预览默认访问 `http://admin.localhost:4313/login`，实际端口以终端为准。浏览器需将 `admin.localhost` 解析到本机回环地址。不要用裸 `localhost`、IP 或 Web 的 `web.localhost` 访问，开发和预览服务器会在代理前拒绝这些请求。Cookie 按主机隔离，端口不能区分会话。开发与预览同属管理端，避免在同一浏览器配置中同时用两者登录不同账号。

Vite 在开发和预览时将 `/api` 及其子路径同源转发至 `http://127.0.0.1:4310`。Nest 地址不同时，通过启动进程的 `API_BASE_URL` 指定可信的 HTTP(S) 源地址，不带 `/api`、凭据或查询参数。例如：

```sh
API_BASE_URL=http://127.0.0.1:4315 pnpm --filter admin dev
```

该值只供代理使用，不会编入浏览器代码。代理保留原始 Host、Origin、Sec-Fetch-Site 与 Cookie 属性，供 Nest 执行 CSRF 校验。

## 目录结构

不含生成或忽略的 `node_modules/`、`dist/`：

```text
admin/
├── index.html                     # HTML 入口
├── package.json                   # 包名、脚本与依赖
├── vite.config.ts                 # Vite 配置与 @ 别名
├── tsconfig.json                  # TypeScript 项目引用入口
├── tsconfig.app.json              # 应用代码 TS 配置（含 @/* 路径映射）
├── tsconfig.node.json             # 配置文件 TS 配置（vite.config.ts）
├── .oxlintrc.json                 # oxlint 配置
├── .gitignore                     # 忽略 node_modules、dist 等
├── README.md
└── src/
    ├── main.tsx                   # 应用入口：挂载 React
    ├── App.tsx                    # 全局 Provider 与 RouterProvider
    ├── vite-env.d.ts              # Vite 客户端类型声明
    ├── router/index.tsx           # React Router 路由表
    ├── router/SessionGate.tsx     # 会话恢复、重试与跳转
    ├── router/ModelsRoute.tsx     # 模型管理权限检查与按需加载
    ├── layouts/AdminLayout.tsx    # 管理后台布局
    ├── pages/
    │   ├── LoginPage.tsx          # 登录页
    │   ├── HomePage.tsx           # 首页
    │   ├── models/                # 模型管理请求、列表、表单和局部样式
    │   └── NotFoundPage.tsx       # 404 页面
    ├── stores/useLayoutStore.ts   # Zustand 布局状态
    ├── styles/global.css          # 全局样式与响应式布局
    ├── assets/landscape.svg       # 首页欢迎卡片背景图
    ├── api/client.ts              # 管理端会话、QueryClient 与请求入口
    ├── api/generated.ts           # 共享生成接口和 React Query Hook 的本端绑定
    ├── components/.gitkeep        # 预留目录：共享组件
    ├── config/.gitkeep            # 预留目录：配置
    ├── hooks/.gitkeep             # 预留目录：共享 Hooks
    ├── types/.gitkeep             # 预留目录：共享类型
    └── utils/.gitkeep             # 预留目录：工具函数
```

## 入口与关键文件

- `index.html`：HTML 入口，`lang="zh-CN"`，标题为“Everon 平台管理”，提供 `#root` 挂载点，并通过 `<script type="module" src="/src/main.tsx">` 加载应用入口；favicon 为内联 SVG。
- `src/main.tsx`：应用入口，引入 `src/styles/global.css`，使用 `createRoot` 将 `<App />` 挂载到 `#root`，外层包裹 `StrictMode`。
- `src/App.tsx`：组合 Ant Design `ConfigProvider`（`zh_CN` 语言包、主色 `#285bd8`）、管理端独立的 `QueryClientProvider` 和 `RouterProvider`。
- `src/router/index.tsx`：使用 `createBrowserRouter` 定义路由表。
- `src/layouts/AdminLayout.tsx`：管理后台整体布局，包含品牌区、顶栏、侧栏导航和 `<Outlet />` 内容区。
- `src/pages/HomePage.tsx`：首页页面代码，展示欢迎语和中文完整日期，并在本地午夜后更新日期。
- `src/pages/NotFoundPage.tsx`：404 页面，提供“返回首页”链接。
- `src/stores/useLayoutStore.ts`：Zustand store，保存侧栏折叠状态 `collapsed` 和切换方法 `toggleSidebar`。
- `src/styles/global.css`：全局布局、侧栏折叠、卡片和响应式样式；欢迎卡片通过 `url("../assets/landscape.svg")` 使用背景图。
- `src/assets/landscape.svg`：首页欢迎卡片的背景插图。
- `src/vite-env.d.ts`：引用 `vite/client` 类型。
- `vite.config.ts`：启用 React 插件，配置路径别名、主机检查和接口代理。
- `tsconfig.json` / `tsconfig.app.json` / `tsconfig.node.json`：项目引用配置；`tsconfig.app.json` 覆盖 `src`，包含 `@/*` 路径映射和 `noEmit`；`tsconfig.node.json` 仅覆盖 `vite.config.ts`。
- `.oxlintrc.json`：oxlint 配置，启用 `react`、`typescript`、`oxc` 插件，并将 `react/rules-of-hooks` 设为错误、`react/only-export-components` 设为警告。

## 首页示例：路由、布局与状态

以访问 `/` 为例，实际渲染链路如下：

1. `src/main.tsx` 挂载 `App`；`App` 通过 `ConfigProvider` 和 `QueryClientProvider` 包裹 `RouterProvider`，将 `router` 交给 React Router。
2. `main.tsx` 在 React 渲染前发起一次会话恢复。`SessionGate` 等待结果，网络或服务异常时显示重试入口，未登录时跳转到 `/login`。登录后进入管理首页，已登录访问 `/login` 也返回首页。退出成功后回到本端 `/login`，退出失败则提示重试。已登录时 `AdminLayout` 展示当前用户名，`index` 子路由渲染 `HomePage`，`*` 子路由渲染 `NotFoundPage`。
3. `AdminLayout` 用 `useMatch('/')` 判断当前是否首页，顶栏标题显示“首页”；品牌区显示 Everon，侧栏的 `NavLink` 指向 `/` 并使用 `end` 精确匹配，内容区的 `<Outlet />` 渲染 `HomePage`。
4. `HomePage` 用组件内的 `useState` 初始化 `today`，`useEffect` 设置定时器在下一个本地午夜更新日期，并在卸载时清理定时器；页面只展示欢迎语和日期，不发起接口请求。
5. 点击顶栏按钮会调用 `useLayoutStore` 的 `toggleSidebar`。`AdminLayout` 根据 `collapsed` 在根容器上切换 `admin collapsed` 类名：桌面样式下 CSS 收窄侧栏并隐藏品牌文字和导航文字（仅保留图标），按钮的 `aria-label`/`title` 在“收起导航”和“展开导航”之间切换，并维护 `aria-controls="navigation"` 与 `aria-expanded`；窄屏断点（≤720px）下折叠会隐藏导航区。
6. 访问任意未匹配路径时，`*` 子路由渲染 `NotFoundPage`，它仍位于 `AdminLayout` 内，因此保留侧栏和顶栏；此时 `useMatch('/')` 不匹配，顶栏标题显示“页面未找到”。页面展示 404 和提示，点击“返回首页”通过 `<Link to="/" replace>` 回到 `/`，用 `/` 替换当前 404 历史记录。

## 模型管理

登录后，布局通过 `GET /api/admin/model-access` 查询本人权限。只有服务端明确允许时才显示“模型管理”入口。进入 `/models` 会重新核验，普通账号直访会看到拒绝提示，核验失败可重试。首页和 404 页面不依赖管理数据。服务器按启用账号和 `MODEL_ADMIN_USER_IDS` 白名单鉴权，默认无人获权。管理权限与 Web 使用模型的权限相互独立。

- `useModelAccess` 按用户 ID 和路由访问记录隔离权限查询，恢复前台或重新联网时复核。管理请求被拒绝时隐藏入口、卸载页面并清理数据。退出或切换账号沿用现有会话清理机制。
- `ModelsPage` 只在授权后加载模型与只读服务商列表。服务商地址和密钥均由服务端配置，后台只展示公开地址和凭据配置状态。指定用户按账号分页搜索，切换为全部用户会清空名单。
- 创建后模型处于停用状态，测试通过后才能启用和设为默认。测试会调用服务商，可能产生费用。写入和测试显式使用 `replay: false` 和 `retry: false`，不会自动重放。请求结果不明时，先刷新核对最近记录，再决定是否重新操作。
- 保存后立即更新当前列表并回读服务端状态。切换默认保留原模型的启用状态，已有会话维持原绑定。发生冲突时回读最新列表，回读失败可用“重新加载”重试。
- 在模型列表顶部选择并确认平台翻译模型。它用于翻译公开思考摘要，可与新会话默认模型相同或不同。切换目标须已启用且最近一次测试通过。用户仍需有该模型的使用权限。停用当前翻译模型会暂停翻译，系统不会自动切换到其他模型。若它同时是新会话默认模型，需先更换新会话默认模型才能停用。

## 代码组织与状态边界

- 页面位于 `src/pages/`，公共样式放在 `src/styles/global.css`，页面专属样式与组件就近放置。登录页独立于管理布局。
- 客户端状态：`src/stores/` 使用 Zustand，目前仅有 `useLayoutStore` 管理侧栏折叠这一全局 UI 状态；状态只保存在内存中，未做持久化，刷新后恢复为默认展开。组件内的临时状态（如 `HomePage` 的日期）使用 React 本地状态，不放入 Zustand。
- 会话由 `src/api/client.ts` 的 `@best/auth-client` 管理端实例维护。访问令牌只在内存中保留，页面重载使用 HttpOnly 会话 Cookie 轮换恢复。切换身份或退出时清理本端 QueryClient，按用户 ID 重新挂载管理布局。
- 路径别名：`@/` 指向 `admin/src`，同时声明在 `vite.config.ts` 的 `resolve.alias` 和 `tsconfig.app.json` 的 `paths`（`@/*` → `./src/*`）中，例如 `import { router } from '@/router'`、`import '@/styles/global.css'`。修改目录映射时需同步这两处配置。

## 业务请求与查询

`@/api/client` 把管理端的 `authClient` 注入 `@best/api-client`。只使用同源 `/api` 业务路径，登录、恢复和退出分别调用 `authClient.login`、`restore` 和 `logout`。公开请求传 `auth: false`，管理端会移除 Authorization、禁用 Cookie 并跳过续期。

优先使用 `@/api/generated` 中已有的接口。当前生成的 `GET /api` 返回问候文本，可直接请求、读取查询缓存，或在组件内使用 Hook。

```ts
import { queryClient } from '@/api/client'
import { getHello, getGetHelloQueryOptions, useGetHello } from '@/api/generated'

const greeting = await getHello({ auth: false })
const cached = await queryClient.fetchQuery(getGetHelloQueryOptions())

// 仅在本端 QueryClientProvider 下的组件或自定义 Hook 中调用。
function useGreetingLength() {
  return useGetHello({ query: { select: text => text.length } })
}
```

生成接口使用共享校验规则，Hook 绑定管理端自己的 React Query 运行时。变更接口后从仓库根运行 `pnpm run api:generate` 更新 OpenAPI 和共享产物。仅从已有 `server/openapi.json` 重新生成时用 `pnpm --filter @best/api-client run api:generate`。管理端只维护绑定，不手改生成代码。

手写请求可按返回值和重放要求选择入口。

```ts
import { apiFetch, raw, request } from '@/api/client'

const controller = new AbortController()
const { signal } = controller
const text = await request('/api', { responseType: 'text', signal })
const response = await apiFetch('/api', { signal })
if (response.ok) await response.text()
const once = await raw('/api', { signal })
if (once.ok) await once.text()
```

- `request` 保留共享重载，默认解包标准成功响应的 `data`。传 `schema` 校验完整响应，`returnResponse: true` 保留标准成功外层。`responseType: 'raw'` 读取未解包的 JSON。请求错误可检查 `ApiError`、`HttpError`，续期失败保留 `@best/auth-client` 的 `SessionError`。
- 兼容入口 `apiFetch` 返回原生 `Response`，由调用方检查 HTTP 状态并读取内容。默认 GET 查询沿用 `useQuery({ queryKey: ['/api'] })`，只接受单个路径，保留原 JSON 或文本，204、205 返回 `null`。自定义查询应传递 React Query 的 `signal`，避免将不同响应结构存入同一查询键。
- 认证请求在令牌剩余不超过 60 秒时先续期，空闲时不轮询。常规 GET 遇到 HTTP 401 且业务码为 20003 时最多续期重放一次，查询默认关闭额外重试。
- `raw` 返回未读取的原生 `Response`，包括 HTTP 错误，禁止响应侧续期和重放。流式或有副作用的请求应显式传 `replay: false`，保留 `signal` 并关闭上层重试。兼容入口 `apiFetch` 也接受该选项。共享请求默认超时 30 秒，长连接按需设置 `timeoutMs`。

## SPA 路由回退

`createBrowserRouter` 依赖浏览器 History API，`/` 及未知路径都由前端路由处理。使用 `pnpm --filter admin dev` 或 `pnpm --filter admin preview` 时，Vite 默认将未命中的页面请求回退到 `index.html`，因此直接访问或刷新前端路由地址可以正常加载应用。

生产环境使用与 Web 不同的 HTTPS 主机并严格校验 Host。静态产物不包含代理，需在网关优先将 `/api` 和 `/api/*` 原路径转发给 Nest，保留经过验证的外部 Host、真实 Origin 和 Sec-Fetch-Site，透传 Cookie、Set-Cookie 和错误状态。保留 Host-only、HttpOnly、Secure、SameSite=Strict 与 `/api/auth` 路径，不扩大 Cookie 域，不缓存认证响应。API 错误不能回退为 HTML。

其余请求先匹配静态资源，前端页面（包括 `/login` 和未知路径）回退到 `index.html`，例如 Nginx 使用 `try_files $uri $uri/ /index.html;`。已登录访问未知地址时由 `NotFoundPage` 展示 404。
