import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { ClientRequest, Server, request } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { createWebLoopback } from '../../../../src/main/local-plugins/web-service-loopback'

const html = '<!doctype html><meta charset="utf-8"><title>Sample</title><main>测试页面</main>'
const host = '127.0.0.1'
const pending = new Set<() => Promise<unknown>>()
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...pending].map((stop) => stop()))
  pending.clear()
})

function fixture(page = html) {
  const lifetime = new AbortController()
  const fault = vi.fn(() => lifetime.abort())
  const gate = createWebLoopback(lifetime.signal, () => true, fault)
  const ports = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }
  const sent = vi.fn((line: Buffer) => {
    const [version, instance, nonce] = JSON.parse(line.toString())
    const reply = Buffer.from(JSON.stringify([version, instance, nonce, 200, 'text/html', page]) + '\n')
    ports.stdout.write(reply.subarray(0, 15))
    ports.stdout.write(reply.subarray(15))
  })
  ports.stdin.on('data', sent)
  function stop() {
    lifetime.abort()
    return gate.cleanup
  }
  pending.add(stop)
  const get = () =>
    gate.get(ports as unknown as ChildProcessWithoutNullStreams, createHash('sha256').update(page).digest('hex'))
  return { gate, get, stop, sent, fault }
}

function intercept(change: (req: ClientRequest) => void) {
  const end: (this: ClientRequest) => ClientRequest = ClientRequest.prototype.end
  vi.spyOn(ClientRequest.prototype, 'end').mockImplementationOnce(function (this: ClientRequest) {
    change(this)
    return end.call(this)
  })
}

it.each(['Host', 'Origin', 'Authorization', 'Cookie', 'path', 'method'])(
  'rejects a corrupted %s on the original connection before sending to the pipe',
  async (field) => {
    const f = fixture()
    expect(await f.gate.bound).toBe(true)
    intercept((req) => {
      if (field === 'path') req.path = '/other'
      else if (field === 'method') req.method = 'POST'
      else req.setHeader(field, 'other.invalid')
    })
    expect(await f.get()).toBeNull()
    expect(f.sent).not.toHaveBeenCalled()
    expect(f.fault).toHaveBeenCalled()
    expect(await f.stop()).toEqual({ state: 'closed' })
  },
)

it('rejects a different instance credential on the correct origin and socket', async () => {
  const a = fixture()
  const b = fixture()
  await Promise.all([a.gate.bound, b.gate.bound])
  let stolen = ''
  intercept((req) => {
    stolen = String(req.getHeader('Authorization'))
  })
  expect((await a.get())?.toString()).toBe(html)
  intercept((req) => {
    req.setHeader('Authorization', stolen)
  })
  expect(await b.get()).toBeNull()
  expect(b.sent).not.toHaveBeenCalled()
  expect(a.fault).not.toHaveBeenCalled()
  expect(await a.get()).toBeNull()
  expect(a.sent).toHaveBeenCalledTimes(1)
})

it('rejects a second connection with copied headers before the authorized request and releases the held port', async () => {
  const f = fixture()
  await f.gate.bound
  const end: (this: ClientRequest) => ClientRequest = ClientRequest.prototype.end
  let port = 0
  let rejected = false
  vi.spyOn(ClientRequest.prototype, 'end').mockImplementationOnce(function (this: ClientRequest) {
    const headers = this.getHeaders()
    port = Number(String(headers.host).split(':')[1])
    const other = request({ host, port, headers, agent: false }, (response) => {
      response.resume()
      end.call(this)
    })
    other.on('error', () => {
      rejected = true
      end.call(this)
    })
    other.end()
    return this
  })
  expect((await f.get())?.toString()).toBe(html)
  expect(rejected).toBe(true)
  expect(f.sent).toHaveBeenCalledTimes(1)
  expect(f.fault).not.toHaveBeenCalled()
  expect(await f.stop()).toEqual({ state: 'closed' })
  const probe = createServer()
  probe.listen({ host, port, exclusive: true })
  await once(probe, 'listening')
  probe.close()
  await once(probe, 'close')
})

it('captures no stray listener if the installation is withdrawn before listening', async () => {
  const address = Server.prototype.address
  const captured: AddressInfo[] = []
  vi.spyOn(Server.prototype, 'address').mockImplementation(function (this: Server) {
    const value = address.call(this)
    if (value && typeof value !== 'string') captured.push(value)
    return value
  })
  const f = fixture()
  expect(await f.stop()).toEqual({ state: 'closed' })
  expect(await f.get()).toBeNull()
  expect(f.sent).not.toHaveBeenCalled()
  expect(captured.length).toBeGreaterThan(0)
  expect(captured[0].address).toBe(host)
  const probe = createServer()
  probe.listen({ host, port: captured[0].port, exclusive: true })
  await once(probe, 'listening')
  probe.close()
  await once(probe, 'close')
})

it.each(['<script>1</script>', '<img src="/other">', '<a href="https://other.invalid/">page</a>', '<iframe></iframe>'])(
  'rejects active markup even with a matching digest: %s',
  async (markup) => {
    const f = fixture(html.replace('测试页面', markup))
    await f.gate.bound
    expect(await f.get()).toBeNull()
    expect(f.sent).toHaveBeenCalledTimes(1)
    expect(await f.stop()).toEqual({ state: 'closed' })
  },
)
