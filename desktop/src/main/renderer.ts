import { Agent, get, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { arrayBuffer } from 'node:stream/consumers'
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

// Electron dispatches the whole Vite import graph through protocol.handle.
// Reuse a bounded set of loopback sockets rather than opening hundreds at once.
const vite = new Agent({ keepAlive: true, maxSockets: 12 })

async function readDevAsset(url: URL, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(url, { agent: vite, signal }, resolve).on('error', reject)
      })
      const status = response.statusCode ?? 502
      if (status >= 300 && status < 400) {
        response.destroy()
        throw new Error('Unexpected Vite redirect')
      }
      // Finish reading before handing the module to Chromium: a connection
      // reset midway through a file would otherwise poison the module graph.
      const body = await arrayBuffer(response)
      return new Response(body.byteLength ? body : null, {
        status,
        headers: { 'Content-Type': response.headers['content-type'] ?? 'application/octet-stream' },
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt || signal.aborted || (code !== 'ECONNRESET' && code !== 'ERR_STREAM_PREMATURE_CLOSE'))
        throw error
    }
  }
}

export async function serveRenderer(
  request: Request,
  config: DesktopConfig,
  readFile: (url: string) => Promise<Response>,
) {
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== config.origin || url.username || url.password ||
      (config.development && url.pathname.startsWith('/api/'))) {
    return new Response(null, { status: 403 })
  }
  const path = assetPath(url.pathname)
  if (!config.development && !path) return new Response(null, { status: 404 })

  const response = config.development
    ? await readDevAsset(url, request.signal)
    : await readFile(pathToFileURL(join(__dirname, '../renderer', path!)).href)
  const headers = new Headers({
    'Content-Security-Policy': contentPolicy(config),
    'Content-Type': response.headers.get('content-type') ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  return new Response(response.body, { status: response.status, headers })
}
