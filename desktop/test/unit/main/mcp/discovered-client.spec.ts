import { it, expect } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connectDiscoveredMcp } from '../../../../src/main/mcp/discovered-client'

type McpLaunch = Parameters<typeof connectDiscoveredMcp>[0]
type Client = Awaited<ReturnType<typeof connectDiscoveredMcp>>

async function listen(
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    body: string,
  ) => void,
) {
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => {
      body += c
    })
    req.on('end', () => handler(req, res, body))
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as AddressInfo).port
  return { server, url: `http://127.0.0.1:${port}`, port }
}

function rpc(id: unknown, result: unknown, error?: unknown) {
  return JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result })
}
const http = (url: string, headers: Record<string, string> = {}): McpLaunch => ({
  type: 'http',
  url,
  headers,
})

it('runs http tools, truncates, cancels and rejects after close', async () => {
  let calls = 0
  const hang = Promise.withResolvers<void>()
  const { server, url } = await listen((req, res, body) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const msg = JSON.parse(body)
    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      res.writeHead(202).end()
      return
    }
    const send = (result: unknown, error?: unknown) => {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(error ? rpc(msg.id, null, error) : rpc(msg.id, result))
    }
    if (msg.method === 'initialize')
      return send({
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'probe', version: '1.0' },
      })
    if (msg.method === 'tools/list')
      return send({ tools: [{ name: 'echo', description: 'read only', inputSchema: { type: 'object' } }] })
    if (msg.method === 'tools/call') {
      calls++
      const a = msg.params.arguments
      if (a.mode === 'hang') {
        hang.resolve()
        return
      } // never answer: client must cancel/abort
      return send({
        content: [{ type: 'text', text: a.mode === 'long' ? 'x'.repeat(100_000) : `echo:${a.text}` }],
      })
    }
    res.writeHead(200).end(rpc(msg.id, {}))
  })
  let client: Client | undefined
  try {
    client = await connectDiscoveredMcp(http(url), new AbortController().signal)
    await expect(client.call('unlisted', {}, new AbortController().signal)).rejects.toThrow()
    expect(client.startupMs).toBeGreaterThanOrEqual(0)
    expect(await client.call('echo', { text: 'hi' }, new AbortController().signal)).toBe('echo:hi')
    const long = await client.call('echo', { mode: 'long' }, new AbortController().signal)
    expect(long.length).toBe(8000)
    const ac = new AbortController()
    const p = client.call('echo', { mode: 'hang' }, ac.signal)
    await hang.promise
    ac.abort()
    await expect(p).rejects.toThrow()
    await client.close()
    await expect(client.call('echo', { text: 'x' }, new AbortController().signal)).rejects.toThrow()
    expect(calls).toBe(3)
  } finally {
    await client?.close().catch(() => {})
    server.closeAllConnections()
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})

it('rejects redirects and never leaks secrets or server internals', async () => {
  const secret = 'S3CRET-HEADER-TOKEN'
  let nextHits = 0
  const { server, url } = await listen((req, res, body) => {
    if (req.url === '/next') {
      nextHits++
      res.writeHead(200).end('{}')
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${url}/next` }).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const msg = JSON.parse(body)
    res
      .writeHead(200, { 'content-type': 'application/json', 'x-leak': secret })
      .end(rpc(msg.id, null, { code: -32000, message: `boom ${secret} Authorization` }))
  })
  let client: Client | undefined
  try {
    let redirectError: unknown
    try {
      await connectDiscoveredMcp(
        http(`${url}/redirect`, { authorization: `Bearer ${secret}` }),
        new AbortController().signal,
      )
    } catch (e) {
      redirectError = e
    }
    expect(redirectError).toBeDefined()
    expect(String(redirectError)).not.toContain(secret)
    expect(nextHits).toBe(0)
    let error: unknown
    try {
      client = await connectDiscoveredMcp(
        http(url, { authorization: `Bearer ${secret}` }),
        new AbortController().signal,
      )
    } catch (e) {
      error = e
    }
    expect(error).toBeDefined()
    expect(String(error)).not.toContain(secret)
  } finally {
    await client?.close().catch(() => {})
    server.closeAllConnections()
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})

it('speaks JSON-RPC over a stdio child without leaking env or stderr', async () => {
  const secret = 'S3CRET-STDIO-SECRET'
  const script = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    process.stderr.write('stderr ${secret}');
    rl.on('line', (l) => {
      const m = JSON.parse(l);
      if (m.method === 'notifications/initialized') return;
      const out = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      if (m.method === 'initialize') return out({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0' } });
      if (m.method === 'tools/list') return out({ tools: [{ name: 'flag', inputSchema: { type: 'object' } }] });
      if (m.method === 'tools/call') return out({ content: [{ type: 'text', text: 'flag=' + (process.env.TEST_MARKER || '') + ' ' + process.env.SECRET }] });
    });`
  const config: McpLaunch = {
    type: 'stdio',
    command: process.execPath,
    args: ['-e', script],
    env: { TEST_MARKER: 'ok', SECRET: secret },
  }
  let client: Client | undefined
  try {
    client = await connectDiscoveredMcp(config, new AbortController().signal)
    const tools = await client.call('flag', {}, new AbortController().signal)
    expect(tools).toContain('flag=ok')
    expect(tools).not.toContain(secret)
    await client.close()
    await expect(client.call('flag', {}, new AbortController().signal)).rejects.toThrow()
  } finally {
    await client?.close().catch(() => {})
  }
})

it('speaks JSON-RPC over SSE with bearer authorization', async () => {
  const marker = 'TEMP-BEARER-MARKER'
  const expectedAuth = `Bearer ${marker}`
  const streams: import('node:http').ServerResponse[] = []
  const authSeen: Record<string, number> = { GET: 0, POST: 0 }
  const { server, url } = await listen((req, res, body) => {
    if (req.headers.authorization === expectedAuth)
      authSeen[req.method ?? ''] = (authSeen[req.method ?? ''] ?? 0) + 1
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('event: endpoint\ndata: /messages\n\n')
      streams.push(res)
      return
    }
    if (req.method === 'POST' && req.url === '/messages') {
      res.writeHead(202).end()
      const msg = JSON.parse(body)
      if (msg.method?.startsWith('notifications/')) return
      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: msg.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'probe', version: '1.0' },
            }
          : msg.method === 'tools/list'
            ? { tools: [{ name: 'echo', description: 'read only', inputSchema: { type: 'object' } }] }
            : { content: [], structuredContent: { ok: true } }
      const payload = `event: message\ndata: ${rpc(msg.id, result)}\n\n`
      streams.forEach((s) => s.write(payload))
      return
    }
    res.writeHead(404).end()
  })
  let client: Client | undefined
  try {
    client = await connectDiscoveredMcp(
      { type: 'sse', url: `${url}/events`, headers: { authorization: expectedAuth } },
      new AbortController().signal,
    )
    const raw = await client.call('echo', {}, new AbortController().signal)
    expect(JSON.parse(raw)).toEqual({ ok: true })
    expect(authSeen.GET).toBeGreaterThan(0)
    expect(authSeen.POST).toBeGreaterThan(0)
  } finally {
    await client?.close().catch(() => {})
    streams.forEach((s) => s.end())
    server.closeAllConnections()
    await new Promise<void>((ok) => server.close(() => ok()))
  }
})
