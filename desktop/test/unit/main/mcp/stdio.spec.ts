import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { createStdioTransport } from '../../../../src/main/mcp/stdio'

// Stream-only tests. No launch function or test switch is injected into Main.
function streams() {
  let flushed!: (err?: Error) => void
  const stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroy: vi.fn(),
    write: vi.fn((_: Uint8Array, callback: typeof flushed) => {
      flushed = callback
      return false
    }),
  })
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, pid: 1, exitCode: null, signalCode: null,
    kill: vi.fn(() => queueMicrotask(() => child.emit('close'))),
  })
  const cleanup = vi.fn(async () => {})
  const disconnected = vi.fn()
  const transport = createStdioTransport(child as unknown as ChildProcessWithoutNullStreams, cleanup, disconnected)
  return { stdin, stdout, child, cleanup, disconnected, transport, flush: (error?: Error) => flushed(error) }
}

it.each(['drain', 'flush'])('waits for both drain and write callback when %s comes first', async first => {
  const { stdin, transport, flush, cleanup } = streams()
  const signal = new AbortController().signal
  const done = vi.fn()
  const write = transport.write(Buffer.from('{}\n'), signal).then(done)
  const drain = () => stdin.emit('drain')
  if (first === 'drain') drain()
  else flush()
  await expect(transport.write(Buffer.from('{}\n'), signal)).rejects.toMatchObject({ reason: 'unavailable' })
  expect(done).not.toHaveBeenCalled()
  if (first === 'drain') flush()
  else drain()
  await write
  expect(done).toHaveBeenCalledOnce()
  expect(stdin.listenerCount('drain')).toBe(0)
  await transport.close()
  expect(cleanup).toHaveBeenCalledOnce()
})

it('cancels blocked writes, removes drain listeners and ignores late callbacks', async () => {
  const { stdin, transport, flush, cleanup, disconnected } = streams()
  const controller = new AbortController()
  const write = transport.write(Buffer.from('{}\n'), controller.signal)
  controller.abort()
  await expect(write).rejects.toMatchObject({ reason: 'cancelled' })
  flush()
  expect(stdin.listenerCount('drain')).toBe(0)
  await transport.close()
  expect(disconnected).toHaveBeenCalledOnce()
  expect(cleanup).toHaveBeenCalledOnce()
})

it('rejects oversized or pre-cancelled input without writing and strips pipe diagnostics', async () => {
  const { stdin, transport, flush } = streams()
  const signal = new AbortController().signal
  await expect(transport.write(Buffer.alloc(16385), signal)).rejects.toThrow('unavailable')
  await expect(transport.write(Buffer.from('{}\n'), AbortSignal.abort())).rejects.toThrow('cancelled')
  expect(stdin.write).not.toHaveBeenCalled()
  const writing = transport.write(Buffer.from('{}\n'), signal)
  flush(new Error('private synthetic detail'))
  await expect(writing).rejects.toMatchObject({ message: 'unavailable' })
  await transport.close()
})

it('limits cumulative output in addition to the protocol frame budget', async () => {
  const { transport, stdout, disconnected } = streams()
  const reader = transport.stdout[Symbol.asyncIterator]()
  const data = Buffer.alloc(1024 * 1024)
  for (let n = 0; n < 8; n++) {
    stdout.write(data)
    expect((await reader.next()).value.byteLength).toBe(data.length)
  }
  stdout.write(Buffer.from('\n'))
  await expect(reader.next()).rejects.toMatchObject({ reason: 'unavailable' })
  expect(disconnected).toHaveBeenCalledOnce()
  await transport.close()
})
