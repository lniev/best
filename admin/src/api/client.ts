import { createApiClient } from '@best/api-client'
import { createAuthClient } from '@best/auth-client'
import { QueryClient } from '@tanstack/react-query'

export { ApiError, HttpError, type RequestOptions } from '@best/api-client'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // 按需续期与单次重放由会话客户端负责。
      retry: false,
      async queryFn({ queryKey, signal }) {
        const [path] = queryKey
        if (typeof path !== 'string' || queryKey.length !== 1) {
          throw new Error('默认查询需要一个 API 路径')
        }
        const response = await apiFetch(path, { signal })
        if (!response.ok) throw new Error(`请求失败（${response.status}）`)
        if (response.status === 204 || response.status === 205) return null
        return response.headers.get('content-type')?.includes('application/json')
          ? response.json()
          : response.text()
      },
    },
  },
})

export const authClient = createAuthClient({
  app: 'admin',
  onSessionChange: () => queryClient.clear(),
})

function adminApiUrl(path: string) {
  const url = new URL(path, window.location.origin)
  if (url.origin !== window.location.origin || !/^\/api(?:\/|$)/.test(url.pathname)) {
    throw new TypeError('管理端请求仅支持同源 /api 路径')
  }
  const route = url.pathname.slice(5).replace(/^\/+/, '').split('/')[0]
  if (route.toLowerCase() === 'auth' || route.includes('%') || /%(?:2f|5c|25)/i.test(url.pathname)) {
    throw new TypeError('请使用明确的业务路径，会话操作请调用 authClient')
  }
  return url
}

export const apiClient = createApiClient({
  auth: authClient,
  // 未注入认证的分支也只允许本端业务接口，公开请求不携带凭据。
  fetch(input, init) {
    const url = adminApiUrl(input instanceof Request ? input.url : String(input))
    const headers = new Headers(init?.headers)
    headers.delete('Authorization')
    return fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
    })
  },
})

export const { request, raw } = apiClient

// 兼容原生 Response 调用。常规 GET 仍由会话客户端处理一次过期恢复。
export async function apiFetch(
  path: string,
  options: RequestInit & { auth?: boolean; replay?: false } = {},
) {
  const url = adminApiUrl(path)
  if (options.auth === false || options.replay === false || options.body instanceof ReadableStream) {
    return raw(url.href, options)
  }
  return authClient.fetch(url, options)
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => authClient.dispose())
}
