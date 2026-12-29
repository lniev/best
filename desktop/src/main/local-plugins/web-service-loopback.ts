import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, request, type ClientRequest, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { deferred, write } from '../reader/transport'
import { blocked, closed } from './task-result'

const address = '127.0.0.1'
const protocol = 'Best.web.v1'
const token = () => randomBytes(32).toString('hex')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const limit = 8192

// This first service profile carries one inert document from the approved
// executable. A digest alone does not make active content safe to render.
function decode(line: Buffer, instance: string, nonce: string, digest: string) {
  const frame = JSON.parse(line.toString('utf8'))
  const html = frame?.[5]
  if (
    typeof html !== 'string' ||
    !/^<!doctype html><meta charset="utf-8"><title>[\p{L}\p{N} ._-]{1,64}<\/title><main>[\p{L}\p{N} ._-]{1,512}<\/main>$/u.test(
      html,
    ) ||
    !line.equals(Buffer.from(JSON.stringify([protocol, instance, nonce, 200, 'text/html', html]) + '\n'))
  )
    return null
  const body = Buffer.from(html)
  return hash(body) === digest ? body : null
}

// Keep the listener in Main. The child only receives a bounded request on
// its private pipe, never a network entitlement or the HTTP credential.
export function createWebLoopback(signal: AbortSignal, current: () => boolean, fault: () => void) {
  const bound = deferred<boolean>()
  const result = deferred<Buffer | null>()
  const instance = token()
  const origin = 'https://' + instance + '.invalid'
  const proof = 'Bearer ' + token()
  const sockets = new Set<Socket>()
  let host = ''
  let port = 0
  let client: ClientRequest | undefined
  const disconnected = deferred<void>()
  let serve: ((response: ServerResponse) => void) | undefined
  const live = () => !signal.aborted && current()

  const server = createServer({ maxHeaderSize: 1024, requestTimeout: 2000, headersTimeout: 2000 }, (req, res) => {
    const peer = client?.socket
    const { socket, headers } = req
    if (
      !serve ||
      !peer ||
      peer.destroyed ||
      peer.localPort !== socket.remotePort ||
      peer.remotePort !== port ||
      socket.localPort !== port ||
      socket.remoteAddress !== address ||
      socket.localAddress !== address ||
      req.method !== 'GET' ||
      req.url !== '/' ||
      req.httpVersion !== '1.1' ||
      req.rawHeaders.length !== 8 ||
      headers.host !== host ||
      headers.origin !== origin ||
      headers.authorization !== proof ||
      headers.connection !== 'close' ||
      !live()
    ) {
      socket.destroy()
      return
    }
    const accept = serve
    serve = undefined
    res.on('error', fault)
    accept(res)
  })
  server.maxConnections = 8
  server.maxRequestsPerSocket = 1
  server.setTimeout(2000, (socket) => socket.destroy())
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    if (signal.aborted) socket.destroy()
  })
  server.on('checkContinue', (req) => req.socket.destroy())
  server.on('checkExpectation', (req) => req.socket.destroy())
  server.on('close', () => {
    if (!signal.aborted) fault()
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  server.on('error', () => {
    bound.resolve(false)
    fault()
  })
  function listen() {
    if (signal.aborted) return bound.resolve(false)
    try {
      server.listen({ host: address, port: 0, exclusive: true }, () => {
        const local = server.address()
        if (!local || typeof local === 'string' || local.address !== address || !local.port) {
          bound.resolve(false)
          fault()
          return
        }
        port = local.port
        host = address + ':' + port
        bound.resolve(true)
      })
    } catch {
      bound.resolve(false)
      fault()
    }
  }

  const stopped = deferred<void>()
  function abort() {
    serve = undefined
    client?.destroy()
    for (const socket of sockets) socket.destroy()
    result.resolve(null)
    stopped.resolve()
  }
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  listen()
  const cleanup = stopped.promise.then(async () => {
    // A listen callback can race revocation. Never let a late bind escape.
    await bound.promise
    if (!server.listening) return port ? blocked : closed
    const released = new Promise<boolean>((resolve) => server.close((error) => resolve(!error)))
    const socketsClosed = [...sockets].map((s) => new Promise<void>((done) => s.once('close', done)))
    if (client) socketsClosed.push(disconnected.promise)
    await Promise.all(socketsClosed)
    return (await released) && !server.listening ? closed : blocked
  })

  function get(child: ChildProcessWithoutNullStreams, digest: string) {
    if (!port || client || !live()) return Promise.resolve(null)
    const nonce = token()
    let pending = Buffer.alloc(0)
    let reply: ServerResponse | undefined
    child.stderr.on('data', fault)
    child.stdout.on('data', (chunk: Buffer) => {
      if (!reply || !live() || !Buffer.isBuffer(chunk) || pending.length + chunk.length > limit) return fault()
      pending = Buffer.concat([pending, chunk])
      if (!pending.includes(10)) return
      try {
        const body = decode(pending, instance, nonce, digest)
        if (!body) return fault()
        reply.writeHead(200, {
          'Content-Type': 'text/html',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        })
        reply.end(body)
        reply = undefined
      } catch {
        fault()
      }
    })
    serve = (response) => {
      reply = response
      const line = JSON.stringify([protocol, instance, nonce, 'GET', '/']) + '\n'
      void write(child.stdin, Buffer.from(line), signal).catch(fault)
    }
    client = request(
      {
        host: address,
        port,
        path: '/',
        method: 'GET',
        agent: false,
        headers: { Host: host, Origin: origin, Authorization: proof, Connection: 'close' },
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('error', fault)
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > limit) return fault()
          chunks.push(chunk)
        })
        res.once('end', () => {
          const body = Buffer.concat(chunks)
          if (
            serve ||
            reply ||
            !live() ||
            !res.complete ||
            res.statusCode !== 200 ||
            res.headers['content-type'] !== 'text/html' ||
            hash(body) !== digest
          )
            return fault()
          result.resolve(body)
        })
      },
    )
    client.once('close', () => disconnected.resolve())
    client.on('error', fault)
    client.end()
    return result.promise
  }
  return { bound: bound.promise, get, cleanup }
}
