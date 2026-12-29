import { fstatSync, type BigIntStats } from 'node:fs'
import type { ReaderRun, Stop } from './index'

// A native owner can lend its existing descriptor for fstat without
// reopening a path or manufacturing a Node FileHandle.
export type SelectedFile = {
  readonly fd: number
  read(target: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  close(): Promise<void>
}
export type Files = readonly [SelectedFile, SelectedFile]

// Only the native selection session can prove provenance, including the
// original names and every directory component. Never reopen a name here.
export type NativePair = {
  select(signal: AbortSignal): Promise<Files | null>
  current(files: Files): boolean
  release(): Promise<Stop>
}

type Budget = { fileBytes: number; inputBytes: number }
type Identity = readonly [BigIntStats, BigIntStats]

function requireFile(value: boolean): asserts value {
  if (!value) throw new Error('Reader input unavailable')
}

function inspect(files: Files, budget: Budget): Identity {
  const stat = (file: SelectedFile) => {
    const info = fstatSync(file.fd, { bigint: true })
    requireFile(info.isFile() && info.nlink === 1n && info.ino > 0n && info.size >= 0n && info.size <= budget.fileBytes)
    return info
  }
  const left = stat(files[0])
  const right = stat(files[1])
  requireFile(left.dev !== right.dev || left.ino !== right.ino)
  requireFile(left.size + right.size <= budget.inputBytes)
  return [left, right]
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.birthtimeNs === b.birthtimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid
  )
}

// Keep only one pair and one bounded comparison buffer. Each operation is
// sequential so cancellation can wait for the last read before wiping it.
export function createSnapshot(native: NativePair, budget: Budget) {
  let files: Files | undefined
  let identity: Identity | undefined
  let pair: ReaderRun['pair'] | undefined

  function verify(guard: () => void) {
    guard()
    requireFile(!!files && native.current(files) === true)
    guard()
    const now = inspect(files, budget)
    if (identity) requireFile(unchanged(identity[0], now[0]) && unchanged(identity[1], now[1]))
    else identity = now
    return identity
  }

  async function read(guard: () => void, compare: boolean) {
    requireFile(!!files && !!pair)
    const scratch = compare ? Buffer.alloc(Math.min(65536, budget.fileBytes)) : undefined
    try {
      for (const side of [0, 1] as const) {
        const bytes = pair[side]
        const target = scratch ?? bytes
        for (let pos = 0; pos < bytes.length;) {
          verify(guard)
          const length = Math.min(65536, bytes.length - pos)
          const { bytesRead } = await files[side].read(target, scratch ? 0 : pos, length, pos)
          requireFile(bytesRead > 0 && bytesRead <= length)
          if (scratch) requireFile(scratch.subarray(0, bytesRead).equals(bytes.subarray(pos, pos + bytesRead)))
          pos += bytesRead
        }
      }
      verify(guard)
    } finally {
      scratch?.fill(0)
    }
  }

  return {
    async capture(signal: AbortSignal, guard: () => void) {
      const selected = await native.select(signal)
      if (selected === null) return null
      files = Object.freeze([...selected]) as Files
      requireFile(files.length === 2)
      const [a, b] = verify(guard)
      const left = Buffer.alloc(Number(a.size))
      try {
        pair = Object.freeze([left, Buffer.alloc(Number(b.size))] as const)
      } catch {
        left.fill(0)
        throw new Error('Reader input unavailable')
      }
      await read(guard, false)
      return pair
    },
    recheck: (guard: () => void) => read(guard, true),
    verify,
    async release(): Promise<Stop> {
      const handles = new Set(files)
      files = undefined
      identity = undefined
      let clean = true
      for (const bytes of pair ?? []) {
        try {
          bytes.fill(0)
        } catch {
          clean = false
        }
      }
      pair = undefined
      const results = await Promise.allSettled(
        Array.from(handles, async (file) => {
          await file.close()
          return file.fd === -1
        }),
      )
      const proof = await native.release()
      return clean && results.every((r) => r.status === 'fulfilled' && r.value) && proof.state === 'closed'
        ? { state: 'closed' }
        : { state: 'blocked' }
    },
  }
}
