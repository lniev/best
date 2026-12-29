import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { expect, vi } from 'vitest'
import { createReaderSlot, type ReaderInstance, type ReaderRun, type Stop } from '../../../../src/main/reader'

export const turn = () => setImmediate()
export const limits = {
  readyMs: 1500,
  idleMs: 1500,
  runMs: 5000,
  stopMs: 100,
  inputBytes: 100000,
  outputBytes: 4096,
  diagnosticBytes: 100,
  spans: 8,
}

export function input(a = 'left', b = 'right'): ReaderRun {
  return {
    pair: [Buffer.from(a), Buffer.from(b)],
    checkpoint: vi.fn(async () => {}),
    isBoundary: () => true,
    signal: new AbortController().signal,
  }
}

export function fixture(options: Partial<ReaderInstance> = {}, highWaterMark?: number, slow = false) {
  const writes: Buffer[] = []
  const pending: Array<(err?: Error) => void> = []
  const stdin = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk))
      if (slow) pending.push(callback)
      else callback()
    },
  })
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    pid: 42,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  })
  const slot = createReaderSlot()
  const authority = new AbortController()
  const cleanup = vi.fn(async (): Promise<Stop> => ({ state: 'closed' }))
  const instance = {
    child: child as unknown as ChildProcessWithoutNullStreams,
    version: '1.0',
    limits,
    signal: authority.signal,
    current: () => true,
    cleanup,
    ...options,
  }
  const session = slot.adopt(instance)!
  const id = () => writes[0].toString().trim().split(' ')[2]
  const task = () => writes[1].toString().split(' ')[2]
  const readyLine = () => 'READY 1 ' + id() + ' reader.compare 1.0\n'
  const report = (line: string) => line.replaceAll('@', id()).replaceAll('#', task()) + '\n'
  function send(line: string) {
    child.stdout.write(report(line))
  }
  async function ready() {
    expect(writes[0].toString()).toMatch(/^HELLO 1 [0-9a-f]{32}\n$/)
    child.stdout.write(readyLine())
    expect(await session.ready).toBe(true)
  }
  function exit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    child.exitCode = code
    child.signalCode = signal
    child.emit('exit', code, signal)
  }
  function close() {
    child.stdout.end()
    child.stderr.end()
    child.emit('close', child.exitCode, child.signalCode)
  }
  function finish(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    exit(code, signal)
    close()
  }
  return {
    child,
    session,
    slot,
    instance,
    cleanup,
    authority,
    writes,
    pending,
    id,
    task,
    readyLine,
    report,
    send,
    ready,
    finish,
    close,
    exit,
    slow: () => {
      slow = true
    },
  }
}
