import { pluginBody, plugins } from './plugins/routes'
import type { DesktopConfig } from './config'

type ProtocolRequest = Request & { initiatorOrigin?: string }

const mcp = '/api/agent/mcp/'
const agentFiles = '/api/agent/files'
const agentFile = /^\/api\/agent\/files\/[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/
function allowedFileQuery(query: URLSearchParams) {
  const seen = new Set<string>()
  for (const [key, value] of query) {
    if (seen.has(key)) return false
    if (key === 'conversationId') {
      if (!agentFile.test(agentFiles + '/' + value)) return false
    } else if (key === 'origin') {
      if (value !== 'uploaded' && value !== 'generated') return false
    } else if (key === 'group') {
      if (value !== 'source' && value !== 'artifact') return false
    } else if (key !== 'q' && key !== 'cursor') return false
    seen.add(key)
  }
  if (seen.has('group')) {
    if (!seen.has('conversationId')) return false
    if (seen.has('q') || seen.has('origin')) return false
  }
  return true
}
const executionImage = /^\/api\/agent\/execution-images\/[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}\/[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}\/(?:thumbnail|original)$/
const connection = /^\/api\/agent\/mcp\/connections\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:\/(enabled|credential|discover|tools))?$/

function allowedMcp(request: Request, url: URL) {
  const { method, body, headers } = request
  const { pathname, search } = url
  // Also reject a bare "?" or "#", which URL.search and URL.hash omit.
  if (request.url !== url.origin + pathname + search) return false
  const match = connection.exec(pathname)
  if (method === 'DELETE') {
    const revision = /^\?expectedRevision=([1-9]\d{0,9})$/.exec(search)
    return !body && !!match && !match[1] && !!revision && Number(revision[1]) <= 2147483647
  }
  if (search) return false
  if (method === 'GET') {
    return !body && (pathname === mcp + 'connections' || pathname === mcp + 'approvals' || match?.[1] === 'tools')
  }
  if (!body || headers.get('content-type')?.toLowerCase() !== 'application/json') return false
  if (method === 'POST') {
    return pathname === mcp + 'connections' || pathname === mcp + 'approvals/decision' || match?.[1] === 'discover'
  }
  if (method === 'PUT') return !!match && (!match[1] || match[1] === 'credential')
  return method === 'PATCH' && (match?.[1] === 'enabled' || match?.[1] === 'tools')
}

function allowed(request: Request, url: URL) {
  const { method } = request
  const path = url.pathname
  if (path.startsWith(mcp)) return allowedMcp(request, url)
  if (path === '/api/agent/automations') {
    return method === 'GET' && (!url.search || /^\?cursor=[0-9a-f-]{36}$/i.test(url.search))
  }
  if (/^\/api\/agent\/automations\/(command|propose|device)$/.test(path)) {
    return method === 'POST' && !url.search
  }
  if (path === '/api/agent/skill-tools' || path === '/api/agent/computer-use/devices' ||
      path === '/api/agent/translation-model') {
    return method === 'GET' && request.url === url.origin + path && !request.body
  }
  if (/^\/api\/auth\/(login|refresh|logout)$/.test(path)) return method === 'POST'
  if (path === '/api/agent/models') return method === 'GET'
  if (/^\/api\/agent\/(skills|conversations)\/[\w-]+$/.test(path)) {
    return ['GET', 'PATCH', 'DELETE'].includes(method)
  }
  if (/^\/api\/agent\/conversations\/[\w-]+\/turn-control$/.test(path)) {
    return method === 'POST'
  }
  if (path === agentFiles) {
    if (request.url !== url.origin + path + url.search) return false
    if (!allowedFileQuery(url.searchParams)) return false
    return method === 'GET' && !request.body
  }
  if (path === '/api/agent/temporary-messages' || path === '/api/agent/prompt-suggestion') {
    return method === 'POST' && !!request.body && request.url === url.origin + path &&
      request.headers.get('content-type')?.toLowerCase() === 'application/json'
  }
  if (executionImage.test(path)) {
    return method === 'GET' && !request.body && request.url === url.origin + path
  }
  if (agentFile.test(path)) {
    return request.url === url.origin + path && !request.body &&
      (method === 'GET' || method === 'DELETE')
  }
  return (method === 'GET' || method === 'POST') &&
    /^\/api\/agent\/(skills|conversations(\/[\w-]+\/messages)?)$/.test(path)
}

export async function serveApi(
  request: ProtocolRequest,
  { origin, api }: DesktopConfig,
  send: (url: string, init: RequestInit) => Promise<Response>,
  signal = request.signal,
) {
  const url = new URL(request.url)
  const { method, headers } = request
  const source = headers.get('origin')
  const site = headers.get('sec-fetch-site')
  if (
    headers.has('x-best-app-step') || headers.has('x-best-app-request') ||
    url.origin !== origin || url.username || url.password ||
    request.initiatorOrigin !== origin ||
    (source !== null && source !== origin) ||
    (site !== null && site !== 'same-origin')
  ) return new Response(null, { status: 403 })
  if (!api || signal.aborted) return Response.error()

  let body: ArrayBuffer | undefined
  if (url.pathname.startsWith(plugins) || url.pathname.startsWith(mcp + 'v2/') ||
    url.pathname.endsWith('/plugin-messages')) {
    const input = await pluginBody(request, url, signal)
    if (signal.aborted) return Response.error()
    if ('status' in input) return new Response(null, { status: input.status })
    body = input.body
  } else {
    if (!allowed(request, url)) return new Response(null, { status: 403 })
    body = request.body ? await request.arrayBuffer() : undefined
  }

  const auth = url.pathname.startsWith('/api/auth/')
  const target = new URL(api)
  target.pathname = url.pathname
  target.search = url.search
  // Nest's CSRF check compares Origin and Host in the absence of Fetch Metadata.
  // Derive both from trusted configuration only after validating the renderer.
  const forwarded = new Headers({ Origin: api })
  const bearer = headers.get('authorization')
  if (!auth && bearer) forwarded.set('Authorization', bearer)
  if (request.body) forwarded.set('Content-Type', 'application/json')

  const response = await send(target.href, {
    method,
    signal,
    body,
    headers: forwarded,
    credentials: auth ? 'include' : 'omit',
    redirect: 'error',
    cache: 'no-store',
  })
  if (response.type === 'error') return response
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    return Response.error()
  }
  // Never serve backend HTML, redirects, cookies or other active headers as UI.
  const result = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  const cache = response.headers.get('cache-control')
  if (cache && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(cache)) result.set('Cache-Control', cache)
  for (const name of ['x-vercel-ai-ui-message-stream', 'x-chat-error', 'x-request-id', 'retry-after']) {
    const value = response.headers.get(name)
    if (value) result.set(name, value)
  }
  const type = response.headers.get('content-type') ?? ''
  result.set('Content-Type', /^(application\/(?:[\w.-]+\+)?json|text\/event-stream)(;|$)/i.test(type)
    ? type : 'text/plain')
  return new Response(response.body, { status: response.status, headers: result })
}
