import { describeTool } from '@best/mcp-client'
import { publication } from '../mcp/discovery.fixture'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { TLSSocket } from 'node:tls'
import { afterEach, expect, it, vi } from 'vitest'
import { connectDevice } from '../../../../src/main/device'
import { address, DeviceChannel, open } from '../../../../src/main/device/channel'
import { enrollLocalMcp } from '../../../../src/main/mcp'
import { nativeDevice, nativeFixture } from './device.fixture'

vi.mock('../../../../src/main/mcp', () => ({ enrollLocalMcp: vi.fn() }))
vi.mock('../../../../src/main/device/channel', async (original) => {
  const mod = await original<typeof import('../../../../src/main/device/channel')>()
  return { ...mod, open: vi.fn(mod.open) }
})
afterEach(() => {
  vi.resetAllMocks()
})

it.each([
  'https://example.org',
  'tls://localhost:9443/',
  'tls://user@localhost:9443',
  'tls://localhost:9443?token',
  'tls://127.0.0.1:9443',
  'tls://localhost:0',
])('rejects untrusted endpoint shape %s', (endpoint) => {
  expect(() => address(endpoint)).toThrow('unavailable')
})
it('requires the exact frozen top window and explicit local pairing before using a ticket', async () => {
  const { main } = nativeDevice()
  await expect(connectDevice({ ...main, current: () => ({ ...main.window }) })).rejects.toThrow()
  expect(main.confirmPair).not.toHaveBeenCalled()
  await expect(connectDevice({ ...main, confirmPair: async () => false })).rejects.toThrow()
  expect(main.ticket).not.toHaveBeenCalled()
  expect(main.sign).not.toHaveBeenCalled()
})
it('handles fragmented frames and rejects duplicate JSON keys or unbounded input', async () => {
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), writable: true, writableLength: 0 })
  const stop = vi.fn()
  const channel = new DeviceChannel(socket as unknown as TLSSocket, stop, () => true)
  const waiting = channel.request('prepared', 'prepare', [])
  socket.emit('data', Buffer.from('["prep'))
  socket.emit('data', Buffer.from('ared","abc"]\n'))
  expect(await waiting).toEqual(['abc'])
  channel.onEvent = vi.fn()
  socket.emit('data', Buffer.from('["invoke",{"x":1,"x":2}]\n'))
  socket.emit('data', Buffer.alloc(1024 * 1024, 65))
  expect(stop).toHaveBeenCalledTimes(2)
  expect(channel.onEvent).not.toHaveBeenCalled()
})
async function setup(drift?: 'presentation' | 'mapping' | 'revision') {
  const { main, life } = nativeDevice()
  const native = nativeFixture()
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1'
  const wire = { connectionId: randomUUID(), serviceId: randomUUID(), transport: 'stdio' }
  const proof = 'p'.repeat(43)
  function directory(revision: number) {
    return {
      protocolVersion: '2025-11-25',
      connection: {
        ...wire,
        revision,
        label: 'Local',
        status: 'available',
        enabled: true,
        hasCredential: false,
      },
      tools: {
        list: [
          {
            ...wire,
            revision,
            id: toolId,
            ...describeTool(publication),
            ...(drift === 'presentation' && { description: 'unverified' }),
            effect: 'read',
            status: revision === 2 ? 'disabled' : 'available',
          },
        ],
      },
    }
  }
  const channel = {
    request: vi.fn(async (kind: string) => {
      if (kind === 'published') return [directory(2)]
      if (kind === 'ready')
        return [
          directory(drift === 'revision' ? 4 : 3),
          [{ toolId, wireName: drift === 'mapping' ? 'different' : 'convert' }],
        ]
      if (kind === 'prepared') return [proof]
      throw new Error()
    }),
    send: vi.fn(),
    onEvent: undefined as DeviceChannel['onEvent'],
  }
  let foreground = true
  vi.mocked(open).mockImplementationOnce(async (_main, controller) => {
    life.signal.addEventListener('abort', () => controller.abort())
    return {
      channel: channel as unknown as DeviceChannel,
      current: () => foreground && !controller.signal.aborted,
      lease: Object.freeze({
        ...main.window,
        deviceId: randomUUID(),
        generation: 1,
        leaseId: randomUUID(),
        expiresAt: Date.now() + 60_000,
        revoked: controller.signal,
      }),
    }
  })
  vi.mocked(enrollLocalMcp).mockImplementationOnce(native.enroll)
  const device = await connectDevice(main)
  const clientMessageId = randomUUID()
  const message = {
    conversationId: randomUUID(),
    clientMessageId,
    destination: 'Model',
    body: Buffer.from(JSON.stringify({ clientMessageId, content: 'convert' })),
  }
  const request = {
    connectionId: wire.connectionId,
    serviceId: wire.serviceId,
    revision: 3,
    conversationId: message.conversationId,
    assistantId: randomUUID(),
    toolId,
    callId: randomUUID(),
    arguments: { m: 1.25 },
  }
  async function prepare() {
    await device.start(native.controls, 'Local', async () => [toolId])
    expect(await device.prepare(message, [toolId], life.signal)).toBe(proof)
    channel.onEvent!('bind', [proof, request.assistantId])
  }
  return {
    device,
    life,
    native,
    channel,
    proof,
    request,
    prepare,
    message,
    toolId,
    blur: () => {
      foreground = false
    },
  }
}
it('cannot remotely start a process or publish a command, path or local settings', async () => {
  const s = await setup()
  expect(enrollLocalMcp).not.toHaveBeenCalled()
  await s.prepare()
  const sent = JSON.stringify(s.channel.request.mock.calls)
  expect(sent).not.toMatch(/fixture|argv|binary|profileId|resources|content/)
  expect(sent).toContain('definitionHash')
  await expect(s.device.start(s.native.controls, 'Local', async () => [s.toolId])).rejects.toThrow()
  await s.device.close()
  expect(s.native.closed.signal.aborted).toBe(true)
})
it('keeps the approved subset and rejects a stale turn, forged assistant or changed foreground window', async () => {
  const s = await setup()
  await s.prepare()
  s.channel.onEvent!('invoke', ['q'.repeat(43), s.request, Date.now() + 1000, randomUUID()])
  expect(s.native.invoke).not.toHaveBeenCalled()
  s.channel.onEvent!('invoke', [
    s.proof,
    { ...s.request, assistantId: randomUUID() },
    Date.now() + 1000,
    randomUUID(),
  ])
  await Promise.resolve()
  expect(s.device.lease.revoked.aborted).toBe(true)
  expect(s.native.invoke).not.toHaveBeenCalled()
  const other = await setup()
  await other.prepare()
  other.blur()
  expect(() =>
    other.channel.onEvent!('invoke', [other.proof, other.request, Date.now() + 1000, randomUUID()]),
  ).toThrow()
  expect(other.device.lease.revoked.aborted).toBe(true)
  expect(other.native.invoke).not.toHaveBeenCalled()
})
it('denies unknown enabling and cannot claim new messages after a local process exits', async () => {
  const s = await setup()
  await expect(s.device.start(s.native.controls, 'Local', async () => [randomUUID()])).rejects.toThrow()
  expect(s.device.lease.revoked.aborted).toBe(true)
  const second = await setup()
  await second.prepare()
  second.native.closed.abort()
  expect(second.device.lease.revoked.aborted).toBe(true)
  await expect(second.device.prepare(second.message, [second.toolId], second.life.signal)).rejects.toThrow()
})
it('does not dispatch expired frames or prepare a POST with a different clientMessageId', async () => {
  const s = await setup()
  await s.prepare()
  const challenge = randomUUID()
  s.channel.onEvent!('invoke', [s.proof, s.request, Date.now() - 1, challenge])
  expect(s.native.invoke).not.toHaveBeenCalled()
  expect(s.channel.send).toHaveBeenCalledWith('reply', s.proof, [
    challenge,
    {
      callId: s.request.callId,
      reason: 'timeout',
    },
  ])
  s.channel.onEvent!('end', [s.proof])
  await expect(
    s.device.prepare({ ...s.message, clientMessageId: randomUUID() }, [s.toolId], s.life.signal),
  ).rejects.toThrow()
  await s.device.close()
})
it('withholds a delayed result after navigation and refuses the same client message twice', async () => {
  const s = await setup()
  await s.prepare()
  let done!: () => void
  const gate = new Promise<void>((resolve) => (done = resolve))
  s.native.invoke.mockImplementationOnce(async (_turn, request) => {
    await gate
    return { callId: request.callId, output: { cm: 125 } }
  })
  const challenge = randomUUID()
  s.channel.onEvent!('invoke', [s.proof, s.request, Date.now() + 1000, challenge])
  expect(s.native.invoke).not.toHaveBeenCalled()
  s.channel.onEvent!('confirmed', [
    s.proof,
    [s.request.callId, challenge, 'invoke', randomUUID(), Date.now() + 1000],
  ])
  await Promise.resolve()
  await Promise.resolve()
  expect(s.native.invoke).toHaveBeenCalledTimes(1)
  const [turn] = s.native.invoke.mock.calls[0]
  s.channel.onEvent!('end', [s.proof])
  await expect(s.device.prepare(s.message, [s.toolId], s.life.signal)).rejects.toThrow()
  expect(turn.revoked.aborted).toBe(true)
  s.life.abort()
  done()
  await s.device.close()
  expect(s.channel.send.mock.calls.some(([kind]) => kind === 'reply')).toBe(false)
})

it.each(['presentation', 'mapping', 'revision'] as const)(
  'closes on a mismatched %s without binding an unreviewed tool',
  async (drift) => {
    const s = await setup(drift)
    const enable = vi.fn(async () => [s.toolId])
    await expect(s.device.start(s.native.controls, 'Local', enable)).rejects.toThrow()
    expect(enable).toHaveBeenCalledTimes(drift === 'presentation' ? 0 : 1)
    expect(s.native.invoke).not.toHaveBeenCalled()
    expect(s.device.lease.revoked.aborted).toBe(true)
  },
)
