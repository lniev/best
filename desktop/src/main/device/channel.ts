import { createHash, createPublicKey } from 'node:crypto'
import { isIP } from 'node:net'
import { connect, type TLSSocket } from 'node:tls'
import { once } from 'node:events'
import type { LocalLease } from '../mcp'

export type DeviceWindow = Readonly<Pick<LocalLease, 'userId' | 'sessionId' | 'windowId' | 'frameId'>>
export type DeviceMain = {
  endpoint: string
  serverPin: string
  publicKey: string
  deviceId: string | null
  window: DeviceWindow
  signal: AbortSignal
  current(): DeviceWindow | null
  ticket(signal: AbortSignal): Promise<string>
  confirmPair(keyHash: string, signal: AbortSignal): Promise<boolean>
  sign(data: Uint8Array, signal: AbortSignal): Promise<Uint8Array>
}
export function check(value: unknown): asserts value {
  if (!value) throw new Error('unavailable')
}
export function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}
export function uuid(id: unknown): id is string {
  return (
    typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
}
export function token(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(id)
}
export function address(endpoint: string) {
  const url = new URL(endpoint)
  check(
    url.protocol === 'tls:' &&
      endpoint === 'tls://' + url.host &&
      url.port &&
      Number(url.port) > 0 &&
      !url.username &&
      !url.password &&
      !isIP(url.hostname) &&
      url.hostname.length <= 253 &&
      url.hostname.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)),
  )
  return url
}
type Pending = { kind: string; done: (args: unknown[]) => void; fail: () => void }
const limit = 1024 * 1024

// One outstanding native control operation. Calls and cancellation arrive
// independently; no request queue, reconnect, proxy or network-supplied target.
export class DeviceChannel {
  private pending?: Pending
  private line = Buffer.alloc(0)
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  onEvent?: (kind: string, args: unknown[]) => void
  constructor(
    private readonly socket: TLSSocket,
    private readonly stop: () => void,
    private readonly current: () => boolean,
  ) {
    socket.on('data', (chunk: Buffer) => {
      try {
        this.read(chunk)
      } catch {
        stop()
      }
    })
    socket.once('close', () => this.pending?.fail())
  }
  private read(chunk: Buffer) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? chunk.length : end)
      check(this.line.length + part.length < limit)
      this.line = Buffer.concat([this.line, part])
      if (end < 0) return
      const raw = this.decoder.decode(this.line)
      this.line = Buffer.alloc(0)
      const frame: unknown = JSON.parse(raw)
      check(Array.isArray(frame) && JSON.stringify(frame) === raw && typeof frame[0] === 'string')
      check(this.current())
      const [kind, ...args] = frame
      if (kind === 'ping' && args.length === 1 && uuid(args[0])) this.send('pong', args[0])
      else if (this.pending?.kind === kind) this.pending.done(args)
      else {
        check(this.onEvent)
        this.onEvent(kind, args)
      }
      start = end + 1
    }
  }
  send(...packet: unknown[]) {
    const frame = Buffer.from(JSON.stringify(packet) + '\n')
    if (!this.socket.writable || this.socket.destroyed || this.socket.writableLength + frame.length > limit) {
      this.stop()
      throw new Error('unavailable')
    }
    this.socket.write(frame)
  }
  request(reply: string, ...packet: unknown[]) {
    check(!this.pending)
    return new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(this.stop, 15_000)
      const clear = () => {
        clearTimeout(timer)
        this.pending = undefined
      }
      this.pending = {
        kind: reply,
        done: (args) => {
          clear()
          resolve(args)
        },
        fail: () => {
          clear()
          reject(new Error('unavailable'))
        },
      }
      try {
        this.send(...packet)
      } catch {
        this.pending.fail()
      }
    })
  }
}

export async function open(main: DeviceMain, lifetime: AbortController) {
  const { endpoint, serverPin, publicKey, deviceId, window, signal } = main
  const { userId, sessionId, windowId, frameId } = window
  const target = address(endpoint)
  const stop = () => lifetime.abort()
  const current = () => !signal.aborted && !lifetime.signal.aborted && main.current() === window
  check(
    Object.isFrozen(window) &&
      current() &&
      [userId, windowId].every((n) => Number.isSafeInteger(n) && n > 0) &&
      Number.isSafeInteger(frameId) &&
      frameId >= 0 &&
      uuid(sessionId) &&
      (deviceId === null || uuid(deviceId)) &&
      /^[0-9a-f]{64}$/.test(serverPin),
  )
  const der = Buffer.from(publicKey, 'base64')
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  check(
    key.asymmetricKeyType === 'ed25519' &&
      key.export({ format: 'der', type: 'spki' }).toString('base64') === publicKey,
  )
  const keyHash = digest(der)
  signal.addEventListener('abort', stop, { once: true })
  lifetime.signal.addEventListener('abort', () => signal.removeEventListener('abort', stop), { once: true })
  if (deviceId === null) check((await main.confirmPair(keyHash, lifetime.signal)) === true)
  check(current())
  const timer = setTimeout(stop, 15_000)
  try {
    const socket = connect({
      host: target.hostname,
      port: Number(target.port),
      servername: target.hostname,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ALPNProtocols: ['best-mcp/2'],
    })
    socket.on('error', stop).once('end', stop).once('close', stop)
    lifetime.signal.addEventListener('abort', () => socket.destroy(), { once: true })
    await once(socket, 'secureConnect', { signal: lifetime.signal })
    const cert = socket.getPeerX509Certificate()
    check(
      current() &&
        socket.authorized &&
        socket.alpnProtocol === 'best-mcp/2' &&
        cert &&
        digest(cert.publicKey.export({ format: 'der', type: 'spki' })) === serverPin,
    )
    const channel = new DeviceChannel(socket, stop, current)
    const credential = await main.ticket(lifetime.signal)
    check(current() && token(credential))
    const challenge = await channel.request(
      'challenge',
      'hello',
      credential,
      publicKey,
      deviceId,
      windowId,
      frameId,
    )
    const [nonce, account, session, assigned, generation, until] = challenge
    check(
      current() &&
        challenge.length === 6 &&
        token(nonce) &&
        account === userId &&
        session === sessionId &&
        uuid(assigned) &&
        typeof generation === 'number' &&
        Number.isSafeInteger(generation) &&
        (deviceId === null ? generation === 0 : assigned === deviceId && generation > 0) &&
        typeof until === 'number' &&
        Number.isSafeInteger(until) &&
        Date.now() < until &&
        until <= Date.now() + 15_000,
    )
    const exporter = socket
      .exportKeyingMaterial(32, 'EXPORTER-Best-Device-v1', Buffer.alloc(0))
      .toString('base64')
    const bytes = Buffer.from(
      JSON.stringify([
        'best-mcp/2',
        endpoint,
        exporter,
        digest(credential),
        keyHash,
        windowId,
        frameId,
        'challenge',
        ...challenge,
      ]),
    )
    const signature = await main.sign(bytes, lifetime.signal)
    check(current() && Date.now() < until && signature.length === 64)
    const reply = await channel.request('lease', 'proof', Buffer.from(signature).toString('base64'))
    const [leaseId, next, expiresAt] = reply
    check(
      current() &&
        reply.length === 3 &&
        uuid(leaseId) &&
        next === generation + 1 &&
        typeof expiresAt === 'number' &&
        Number.isSafeInteger(expiresAt) &&
        expiresAt > Date.now() &&
        expiresAt <= Date.now() + 16 * 60_000,
    )
    const lease: LocalLease = Object.freeze({
      userId,
      sessionId,
      windowId,
      frameId,
      leaseId,
      deviceId: assigned,
      generation: next,
      expiresAt,
      revoked: lifetime.signal,
    })
    socket.setTimeout(20_000, stop)
    return { lease, channel, current }
  } finally {
    clearTimeout(timer)
  }
}
