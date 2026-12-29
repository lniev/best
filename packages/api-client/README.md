# @best/api-client

Web 和 Admin 共用的 ESM 请求库。应用负责选择服务地址、管理会话和 QueryClient、处理提示与路由。包根和生成入口都不在运行时导入 React 或 React Query。

## 应用接入

浏览器复用本端已有的 `auth`，每个应用各自绑定一次。下面的 `reactQuery` 要和该应用的 `QueryClientProvider` 来自同一个模块。Web 在客户端边界绑定 Hook。

```ts
import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import * as reactQuery from "@tanstack/react-query";

const client = createApiClient({ auth });
const api = createGeneratedApi(client);
const { useGetHello } = api.bindHooks(reactQuery);

const greeting = await api.getHello();
const options = api.getGetHelloQueryOptions();
// 组件内调用 useGetHello()，也可将 options 交给本端 queryClient.fetchQuery。
```

SSR 按请求创建 `createApiClient({ baseUrl, fetch })`，再将实例传给 `createGeneratedApi`。由应用选择可信的绝对 `baseUrl`，默认使用原生 Fetch。不读取环境变量，不保存用户凭据。若自定义 `fetch` 绑定了当前请求的身份，须遵守目标地址、重定向和取消限制。不要跨请求复用它或 QueryClient。

- 浏览器只有同源 `/api` 和其业务子路径使用 `auth.fetch`。登录、刷新、退出走 `@best/auth-client` 的会话方法。认证端点、`auth: false`、其他路径和 SSR 跳过认证适配器。跳过适配器不会移除调用者显式提供的请求头或同源 Cookie。
- 浏览器以页面来源、SSR 以实例的 `baseUrl` 为信任边界。单次请求的 `baseUrl` 只能解析路径，不能扩展信任范围。外域仅允许不带请求头、查询参数、请求体或显式凭据的原生 GET/HEAD，强制省略凭据和来源。不会将外域请求交给注入的 Fetch。敏感请求禁止跟随重定向。
- SSR 若未设置实例基址，相对路径只能由能处理相对路径的自定义 Fetch 发送。不要把用户输入作为基址、凭据或外部请求路径。

## 请求与响应

`client.request` 支持 `params`、`headers`、JSON 和原生 Fetch 请求体、`signal` 及 `timeoutMs`（默认 30 秒）。标准响应必须是 HTTP 2xx 且 `code === 0`。默认返回 `data`，保留 `null`、`false`、`0` 和空字符串。Zod 校验完整响应并推导结果类型。下例的分页路径仅演示类型。

```ts
import { pageDataSchema, successResponseSchema } from "@best/contracts";
import { z } from "zod";

const schema = successResponseSchema(pageDataSchema(z.object({ id: z.number() })));
const page = await client.request("/api/items", { schema, params: { page: 1 } });
const full = await client.request("/api/items", { schema, returnResponse: true });
```

- `client.apiFetch` 供生成器调用，按状态码匹配完整响应 schema，固定返回解包结果。需要整包时使用 `request`，缓存时分别设置 query key。
- `ApiError.kind` 区分 `http`、`business`、`validation`、`parse`、`network`、`timeout`、`abort`。HTTP 错误同时是 `HttpError`。认证层的 `SessionError` 原样传出。避免记录原始请求、响应体和凭据。
- 保留普通 JSON、文本、HEAD、204 和 205。可指定 `responseType` 为 `json`、`text`、`blob`、`arrayBuffer`、`void` 或 `stream`。为兼容原 Web，`responseType: "raw"` 仍表示解析 JSON 但不解包。
- 需要原生 Response 时调用 `client.raw(path, options)`，由调用方检查状态并读取或取消响应体，包括 401。`responseType: "stream"` 成功时直接返回原始流，HTTP 错误只抛状态信息，不读取错误流。超时和取消信号在流读取期间仍有效。
- `raw`、流式响应、ReadableStream 上传自动传入 `replay: false`。其他不允许重复执行的请求也应显式传 `replay: false` 并关闭应用层重试。认证层仍可在发送前按需续期，收到 401 后不探测响应体、不重放。普通请求的续期与安全重放判定沿用 `@best/auth-client`。

## 构建与生成

在仓库根执行。安装时按 `@best/contracts`、`@best/auth-client`、`@best/api-client` 的顺序构建。日常修改源码后需重新构建，两个导出入口都从 `dist` 加载。

```sh
pnpm --filter @best/api-client run build
pnpm --filter @best/api-client run typecheck
pnpm --filter @best/api-client run test
pnpm --filter @best/api-client run api:generate
```

`api:generate` 读取现有的 `server/openapi.json`，生成 `src/generated/index.ts` 并重新构建。生成物随源码保留，不手改。修改生成规则时更新 `orval.config.ts`，检查生成结果和测试。会话接口与流式响应不通过生成器接入。
