# @best/auth-client

供 Web 和 Admin 各自创建浏览器会话。只依赖 `@best/contracts` 和 Zod，不管理路由和页面缓存。使用包根的 ESM 导出。

```ts
import { createAuthClient } from '@best/auth-client';

const auth = createAuthClient({
  app: 'web', // Admin 使用 'admin'
  onSessionChange: () => queryClient.clear(),
});

await auth.restore();
const { status, user } = auth.getSnapshot();
```

- 每个应用在浏览器内复用一个实例和自己的 QueryClient。服务端不要跨请求共享实例。首次渲染为 `loading`，在浏览器挂载后调用 `restore()`。并发调用合并。React 可用 `useSyncExternalStore(auth.subscribe, auth.getSnapshot, getServerSnapshot)` 订阅，服务端快照固定为 `{ status: 'loading', user: null }`。
- `authenticated` 时 `user` 只有 `id` 和 `username`。无凭据或明确失效为 `anonymous`。恢复时网络、超时、5xx 或格式异常为 `error`，可再次调用 `restore()`。已有会话的暂时续期失败保留用户并抛出 `SessionError`。
- `await auth.login({ username, password })` 和 `await auth.logout()` 使用同源认证接口，失败时抛出可显示的 `SessionError`。仅在永久停止使用实例时调用 `dispose()`。
- `await auth.fetch('/api/…', init)` 返回原生 Response，交给业务层读取。仅同源业务 API 自动附带内存中的访问令牌。公开请求可传 `{ auth: false }`。认证接口、外部地址及静态资源不触发续期。登录、轮换和退出应使用上述会话方法。
- AI 流和有副作用的请求请传 `{ replay: false }`。仍会在发送前按需续期，之后直接交付首次响应，包括 401。客户端不会克隆请求、读取响应体或重发请求。
- 根据 `expiresIn` 计算有效期，剩余不超过 60 秒时在下一次业务请求前续期，不设轮询。只有 HTTP 401 且契约错误码为 20003 时才触发响应侧续期。可重复读取的请求最多重放一次。流和来源不明的 Request 请求体不重放。切换账号、退出和销毁会取消旧请求。上层不要自动重试 401、SessionError 或 AbortError。

## 运行条件

同一应用的标签页应使用相同 origin，不同应用必须使用独立主机名，例如 `web.localhost` 和 `admin.localhost`。仅更换端口不能隔离 Cookie。浏览器需要安全上下文、Web Locks 和可用的 localStorage。登录、续期、退出共用同端互斥锁，标签页各自凭同源 HttpOnly Cookie 轮换。localStorage 只记录登录或退出动作及随机变更编号，不写入账号、密码、令牌或 Cookie。

在仓库根运行 `pnpm install --frozen-lockfile`。根工作区与 Web 独立工作区均包含两个共享包，安装时按依赖顺序编译。修改共享包后运行 `pnpm --filter @best/auth-client run build`，检查使用 `pnpm --filter @best/auth-client run typecheck` 和 `pnpm --filter @best/auth-client run test`。
