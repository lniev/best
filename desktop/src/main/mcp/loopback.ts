import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AgentMcp } from '@best/agent-core'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const MAX_BODY_BYTES = 256 * 1024
const REQUEST_TIMEOUT_MS = 30_000
const MAX_REQUEST_TIMEOUT_MS = 150_000
const MAX_CONCURRENT = 16

export type LoopbackMcpOptions = { requestTimeoutMs?: number }

function resolveRequestTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return REQUEST_TIMEOUT_MS
  return Math.min(Math.floor(value), MAX_REQUEST_TIMEOUT_MS)
}

function sendJson(res: ServerResponse, status: number, payload: unknown, close = false): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(close ? { connection: 'close' } : {}),
  })
  res.end(body)
}

function reject(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, true)
}

function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (value: Buffer | null) => {
      if (done) return
      done = true
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onFail)
      req.removeListener('aborted', onFail)
      signal.removeEventListener('abort', onFail)
      resolve(value)
    }
    const onData = (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.pause()
        finish(null)
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => finish(Buffer.concat(chunks))
    const onFail = () => finish(null)
    if (signal.aborted) {
      finish(null)
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onFail)
    req.on('aborted', onFail)
    signal.addEventListener('abort', onFail, { once: true })
  })
}

export async function startLoopbackMcp(
  prefix: string,
  createServerFor: (signal: AbortSignal, instructions?: string) => McpServer,
  signal: AbortSignal,
  options?: LoopbackMcpOptions,
): Promise<{ mcp: AgentMcp; dispose(): void }> {
  if (signal.aborted) throw new Error('MCP 已取消')

  const requestTimeoutMs = resolveRequestTimeout(options?.requestTimeoutMs)
  const token = randomBytes(32).toString('base64url')
  const expectedAuth = Buffer.from(`Bearer ${token}`)

  let disposed = false
  let instructions: string | undefined
  let expectedHost = ''
  let active = 0
  const transports = new Set<StreamableHTTPServerTransport>()
  const servers = new Set<McpServer>()
  const sockets = new Set<import('node:net').Socket>()
  const pending = new Set<() => void>()

  const isAuthorized = (req: IncomingMessage): boolean => {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const given = Buffer.from(header)
    return given.length === expectedAuth.length && timingSafeEqual(given, expectedAuth)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    instructions = undefined
    signal.removeEventListener('abort', dispose)
    for (const onDispose of [...pending]) onDispose()
    pending.clear()
    for (const transport of transports) void transport.close().catch(() => {})
    transports.clear()
    for (const server of servers) void server.close().catch(() => {})
    servers.clear()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    try {
      httpServer.close()
    } catch {
      // 已关闭
    }
  }

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    requestSignal: AbortSignal,
  ): Promise<void> => {
    let transport: StreamableHTTPServerTransport | undefined
    let server: McpServer | undefined
    try {
      let parsed: unknown
      try {
        parsed = JSON.parse(body.toString('utf8'))
      } catch {
        reject(res, 400, '请求体不是合法 JSON')
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        reject(res, 400, '请求体不是合法 JSON-RPC 消息')
        return
      }

      if (requestSignal.aborted || disposed) return
      server = createServerFor(requestSignal, instructions)
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [expectedHost],
        maxRequestBodySize: MAX_BODY_BYTES,
      })
      servers.add(server)
      transports.add(transport)

      await server.connect(transport)
      if (disposed || requestSignal.aborted) return
      await transport.handleRequest(req, res, parsed)
    } catch {
      if (!disposed && !requestSignal.aborted) {
        sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: '服务器内部错误' }, id: null }, true)
      }
    } finally {
      if (transport) {
        transports.delete(transport)
        void transport.close().catch(() => {})
      }
      if (server) {
        servers.delete(server)
        void server.close().catch(() => {})
      }
    }
  }

  const httpServer = createServer((req, res) => {
    if (disposed) {
      reject(res, 503, '已关闭')
      return
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      reject(res, 405, '仅支持 POST /mcp')
      return
    }
    if (req.headers.host !== expectedHost) {
      reject(res, 403, 'Host 不被允许')
      return
    }
    if (req.headers.origin !== undefined) {
      reject(res, 403, '不接受带 Origin 的请求')
      return
    }
    if (!isAuthorized(req)) {
      reject(res, 401, '未授权')
      return
    }
    const contentType = req.headers['content-type']
    if (typeof contentType !== 'string' || !/^application\/json(\s*;|$)/i.test(contentType.trim())) {
      reject(res, 415, '仅支持 application/json')
      return
    }
    const declared = req.headers['content-length']
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
      reject(res, 413, '请求体过大')
      return
    }
    if (active >= MAX_CONCURRENT) {
      reject(res, 429, '并发请求过多')
      return
    }
    active += 1
    let timer: ReturnType<typeof setTimeout> | undefined
    let finished = false
    const requestController = new AbortController()
    const release = () => {
      if (finished) return
      finished = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      res.removeListener('close', onClose)
      res.removeListener('finish', onFinish)
      pending.delete(onDispose)
      active -= 1
    }
    const abortCurrent = () => {
      if (!requestController.signal.aborted) requestController.abort()
    }
    const onDispose = () => {
      abortCurrent()
      req.destroy()
      release()
    }
    const onFinish = () => release()
    const onClose = () => {
      // res.close 在正常 finish 之后也会触发；只有响应未正常写入完成时才取消当前请求。
      if (res.writableEnded) {
        release()
        return
      }
      abortCurrent()
      release()
    }
    pending.add(onDispose)

    timer = setTimeout(() => {
      abortCurrent()
      release()
      if (!res.headersSent) reject(res, 408, '请求超时')
      else if (!res.writableEnded) res.end()
      req.destroy()
    }, requestTimeoutMs)
    if (disposed) {
      onDispose()
      return
    }
    res.once('finish', onFinish)
    res.once('close', onClose)

    void readBody(req, requestController.signal).then((body) => {
      if (res.writableEnded || disposed || requestController.signal.aborted) return
      if (body === null) {
        reject(res, 413, '请求体过大或读取失败')
        return
      }
      return handle(req, res, body, requestController.signal)
    })
  })

  httpServer.on('connection', (socket) => {
    sockets.add(socket)
    socket.setNoDelay(true)
    socket.once('close', () => sockets.delete(socket))
  })
  httpServer.on('clientError', (_error, socket) => {
    socket.destroy()
  })
  httpServer.requestTimeout = requestTimeoutMs
  httpServer.headersTimeout = 10_000
  httpServer.keepAliveTimeout = 5_000

  await new Promise<void>((resolve, rejectListen) => {
    const onError = () => {
      httpServer.removeListener('listening', onListening)
      rejectListen(new Error('无法启动 MCP 服务'))
    }
    const onListening = () => {
      httpServer.removeListener('error', onError)
      resolve()
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(0, '127.0.0.1')
  })

  const address = httpServer.address()
  if (!address || typeof address === 'string') {
    dispose()
    throw new Error('无法获取 MCP 端口')
  }
  const port = address.port
  expectedHost = `127.0.0.1:${port}`
  const mcp: AgentMcp = {
    name: prefix + '-' + randomBytes(6).toString('hex'),
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    // Bound to this one loopback endpoint and never serialized to the agent.
    setInstructions(text) {
      if (!disposed) instructions = text
    },
  }

  if (signal.aborted) dispose()
  else signal.addEventListener('abort', dispose, { once: true })

  return { mcp, dispose }
}
