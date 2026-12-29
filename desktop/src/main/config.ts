import { createHash } from 'node:crypto'

export const localOrigin = 'https://best.invalid'

function loopback(value: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value)) return
  return URL.parse(value)?.origin
}

function apiOrigin(value: string) {
  const url = URL.parse(value)
  if (
    url?.protocol === 'https:' &&
    url.origin !== localOrigin &&
    (value === url.origin || value === url.origin + '/')
  ) return url.origin
  return loopback(value)
}

export function desktopConfig(packaged: boolean, env: NodeJS.ProcessEnv) {
  const development = !packaged && env.NODE_ENV_ELECTRON_VITE === 'development'
  const origin = development ? loopback(env.ELECTRON_RENDERER_URL ?? '') : localOrigin
  if (!origin) throw new Error('无效的桌面开发服务器地址')

  const api = apiOrigin(env.BEST_DESKTOP_API_ORIGIN ?? (development ? 'http://127.0.0.1:4310' : ''))
  // Cookies do not distinguish ports. Isolate even two servers on the same host.
  const key = createHash('sha256').update(api ?? 'offline').digest('hex')
  const partition = development ? 'best-dev-' + key : 'persist:best-' + key
  return { origin, api, development, partition }
}

export type DesktopConfig = ReturnType<typeof desktopConfig>
