import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { localOrigin } from '../config'
import { assetPath, serveRenderer } from '../renderer'

const entry = '/tab-window.html'
const resources = new Set(['script', 'stylesheet', 'font', 'image', 'other'])

// Only the already trusted desktop window determines which renderer to use.
export function tabWindowOrigin(host: string, dev: boolean) {
  const url = new URL(host)
  if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && (url.origin === localOrigin ||
    (dev && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url.origin)))) return url.origin
  throw new Error('网页窗口来源无效')
}

export function tabWindowUrl(origin: string) {
  return origin + entry
}

function isAsset(path: string, dev: boolean) {
  if (path.startsWith('/assets/') && assetPath(path)) return true
  if (!dev || /%(?:00|2e|2f|5c)/i.test(path)) return false
  // Vite's module graph includes optimized dependencies and workspace
  // sources. Never fall through to unrelated routes on the loopback host.
  return ['/@vite/client', '/@vite/env', '/@react-refresh'].includes(path) ||
    path.startsWith('/@id/') ||
    /^\/(?:src|@fs|node_modules)\/.+\.(?:[cm]?[jt]sx?|css|json|woff2?|ttf|svg|ico|png|jpg|webp)$/i.test(path)
}

export function allowTabRequest(origin: string, details: Pick<Electron.OnBeforeRequestListenerDetails,
  'url' | 'method' | 'resourceType'>) {
  const url = URL.parse(details.url)
  if (!url || details.method !== 'GET' || url.username || url.password) return false
  const dev = origin !== localOrigin
  if (details.resourceType === 'webSocket')
    return dev && url.origin === origin.replace('http:', 'ws:') && url.pathname === '/'
  if (details.resourceType === 'mainFrame') return url.href === tabWindowUrl(origin)
  return url.origin === origin && resources.has(details.resourceType) && isAsset(url.pathname, dev)
}

export async function serveTabAsset(origin: string, request: Request, readFile: (url: string) => Promise<Response>) {
  const url = new URL(request.url)
  const dev = origin !== localOrigin
  if (request.method !== 'GET' || url.origin !== origin || url.username || url.password ||
    (url.href !== tabWindowUrl(origin) && !isAsset(url.pathname, dev))) return new Response(null, { status: 403 })
  const response = dev
    ? await serveRenderer(request, { origin, development: true, api: undefined, partition: 'tab-window' }, readFile)
    : await readFile(pathToFileURL(join(__dirname, '../renderer',
      url.pathname === entry ? 'tab-window.html' : assetPath(url.pathname)!)).href)
  return new Response(response.body, {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('content-type') ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': [
        "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "frame-src 'none'",
        "object-src 'none'", "form-action 'none'", "worker-src 'none'",
        dev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
        "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: blob:",
        dev ? 'connect-src ' + origin.replace('http:', 'ws:') : "connect-src 'none'",
      ].join('; '),
    },
  })
}
