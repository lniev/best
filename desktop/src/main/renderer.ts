import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DesktopConfig } from './config'
import { visualizationOrigin } from '../shared/visualizations'
import { previewTarget } from './visualization'

export function isPage(path: string) {
  return /^\/(?:index\.html|login|chat(?:\/[\w-]+)?)?$/.test(path)
}

export function allowRequest(
  { origin, development }: DesktopConfig,
  url: URL,
  type: Electron.OnBeforeRequestListenerDetails['resourceType'],
) {
  if (url.username || url.password) return false
  if (type === 'webSocket') return development && url.origin === origin.replace('http:', 'ws:')
  if (type === 'subFrame') return !!previewTarget(url)
  if (url.origin !== origin) return false
  if (type === 'mainFrame') return isPage(url.pathname)
  if (url.pathname.startsWith('/api/')) return type === 'xhr'
  return development || !!assetPath(url.pathname)
}

export function contentPolicy({ development, origin }: DesktopConfig) {
  const scripts = development ? " 'unsafe-inline'" : ''
  const hmr = development ? ' ' + origin.replace('http:', 'ws:') : ''
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    'frame-src ' + visualizationOrigin,
    "form-action 'none'",
    "script-src 'self'" + scripts,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "connect-src 'self'" + hmr,
  ].join('; ')
}

export function assetPath(path: string) {
  if (isPage(path)) return 'index.html'
  // Vite emits flat assets beside the document. Never decode a path into a
  // filesystem separator or resolve arbitrary paths from the requesting page.
  return /^\/(?:chat\/)?assets\/[\w.+@-]+\.[a-z0-9]+$/i.test(path)
    ? 'assets/' + path.slice(path.lastIndexOf('/') + 1)
    : undefined
}

export async function serveRenderer(
  request: Request,
  config: DesktopConfig,
  readFile: (url: string) => Promise<Response>,
) {
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== config.origin || url.username || url.password) {
    return new Response(null, { status: 403 })
  }
  const path = assetPath(url.pathname)
  if (!config.development && !path) return new Response(null, { status: 404 })

  const response = config.development
    ? await fetch(url, { redirect: 'error', signal: request.signal })
    : await readFile(pathToFileURL(join(__dirname, '../renderer', path!)).href)
  const headers = new Headers({
    'Content-Security-Policy': contentPolicy(config),
    'Content-Type': response.headers.get('content-type') ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  return new Response(response.body, { status: response.status, headers })
}
