import {
  bindPluginReadToolSchema, conversationParamsSchema, mcpDecisionSchema, pluginReadTargetSchema,
  sendPluginMessageSchema, unbindPluginReadToolSchema,
  PLUGIN_UPLOAD_JSON_BYTES, installPluginPackageSchema, upgradePluginPackageSchema, readPluginResourcesSchema,
  installPluginPackageV2Schema, upgradePluginPackageV2Schema,
  createPluginSchema, pluginOperationParamsSchema, pluginParamsSchema, removePluginSchema,
  replacePluginPinsSchema, replacePluginSchema, resolvePluginSchema, setPluginEnabledSchema,
} from '@best/contracts'

export const plugins = '/api/agent/plugins'

export function pluginRoute(method: string, path: string) {
  if (path === '/api/agent/mcp/v2/approvals' && method === 'GET')
    return { kind: 'approvals' } as const
  if (path === '/api/agent/mcp/v2/approvals/decision' && method === 'POST')
    return { kind: 'decision', schema: mcpDecisionSchema } as const
  const message = /^\/api\/agent\/conversations\/([^/]+)\/plugin-messages$/.exec(path)
  if (method === 'POST' && message && conversationParamsSchema.safeParse({ id: message[1] }).success)
    return { kind: 'message', schema: sendPluginMessageSchema } as const
  if (path === plugins) {
    if (method === 'GET') return { kind: 'list' } as const
    if (method === 'POST') return { kind: 'write', schema: createPluginSchema } as const
    return
  }
  if (path === plugins + '/pins' && method === 'PUT')
    return { kind: 'write', schema: replacePluginPinsSchema } as const

  if (path === plugins + '/catalog' && method === 'GET') return { kind: 'catalog' } as const
  if (path === plugins + '/catalog/pins' && method === 'PUT')
    return { kind: 'write', schema: replacePluginPinsSchema } as const
  if (path === plugins + '/packages' && method === 'POST')
    return { kind: 'write', schema: installPluginPackageSchema, upload: true } as const
  if (path === plugins + '/v2/catalog' && method === 'GET') return { kind: 'catalogV2' } as const
  if (path === plugins + '/v2/packages' && method === 'POST')
    return { kind: 'write', schema: installPluginPackageV2Schema, upload: true } as const

  if (!path.startsWith(plugins + '/')) return
  const parts = path.slice(plugins.length + 1).split('/')
  if (parts.length === 3 && parts[0] === 'v2' && parts[2] === 'upgrade' && method === 'POST' &&
    pluginParamsSchema.safeParse({ installationId: parts[1] }).success)
    return { kind: 'write', installationId: parts[1], schema: upgradePluginPackageV2Schema, upload: true } as const
  if (parts.length === 4 && parts[0] === 'v2' && parts[2] === 'read' && method === 'POST' &&
    pluginParamsSchema.safeParse({ installationId: parts[1] }).success) {
    const installationId = parts[1]
    if (parts[3] === 'options') return { kind: 'options', installationId, schema: pluginReadTargetSchema } as const
    if (parts[3] === 'bind') return { kind: 'binding', installationId, schema: bindPluginReadToolSchema } as const
    if (parts[3] === 'unbind') return { kind: 'binding', installationId, schema: unbindPluginReadToolSchema } as const
  }
  const [installationId, action] = parts
  if (parts.length === 2 && installationId === 'operations' && method === 'GET' &&
    pluginOperationParamsSchema.safeParse({ operationId: action }).success)
    return { kind: 'receipt' } as const
  if (!pluginParamsSchema.safeParse({ installationId }).success) return
  if (parts.length === 1 && method === 'PUT')
    return { kind: 'write', installationId, schema: replacePluginSchema } as const
  if (parts.length !== 2) return
  if (method === 'PATCH' && action === 'enabled')
    return { kind: 'write', installationId, schema: setPluginEnabledSchema } as const
  if (method === 'POST' && action === 'remove')
    return { kind: 'write', installationId, schema: removePluginSchema } as const
  if (method === 'POST' && action === 'upgrade')
    return { kind: 'write', installationId, schema: upgradePluginPackageSchema, upload: true } as const
  if (method === 'POST' && action === 'resources')
    return { kind: 'resources', installationId, schema: readPluginResourcesSchema } as const
  if (method === 'POST' && action === 'resolve')
    return { kind: 'resolve', installationId, schema: resolvePluginSchema } as const
}

export function exclusivePluginPost(path: string) {
  const route = pluginRoute('POST', path)
  return route?.kind === 'binding' || route?.kind === 'message' || route?.kind === 'decision' ||
    route?.kind === 'resolve' || route?.kind === 'resources' || !!route?.upload
}

// Read once. Do not tee an unbounded request or trust Chromium's Content-Length.
export async function pluginBody(request: Request, url: URL, signal: AbortSignal) {
  const forbidden = { status: 403 } as const
  const route = pluginRoute(request.method, url.pathname)
  if (!route || request.url !== url.origin + url.pathname) return forbidden
  if (['options', 'binding', 'message', 'decision', 'approvals'].includes(route.kind) &&
    !/^Bearer [^\s,]+$/.test(request.headers.get('authorization') ?? '')) return forbidden
  if (!route.schema) return request.body ? forbidden : { body: undefined }
  const type = request.headers.get('content-type') ?? ''
  const json = route.upload
    ? /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type)
    : type.toLowerCase() === 'application/json'
  if (!request.body || !json || request.headers.has('content-encoding') ||
    request.headers.has('content-transfer-encoding')) return forbidden

  const limit = route.upload ? PLUGIN_UPLOAD_JSON_BYTES : 102_400
  const reader = request.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const bytes = new Uint8Array(limit)
    let size = 0
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (signal.aborted) break
      if (done) {
        const body = bytes.buffer.slice(0, size)
        const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
        return route.schema.safeParse(JSON.parse(text)).success ? { body } : forbidden
      }
      if (value.length > limit - size) {
        cancel()
        return { status: 413 } as const
      }
      bytes.set(value, size)
      size += value.length
    }
    return forbidden
  } catch { return forbidden }
  finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}
