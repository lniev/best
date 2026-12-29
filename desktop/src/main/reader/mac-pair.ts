import type { Stop } from './index'
import type { Files, NativePair, SelectedFile } from './snapshot'

export type FileRole = 'original' | 'revision'

// Private, single-use native session only. The native owner pins both roles
// at selection and enforces provenance, read-only access and no hydration
// on the actual I/O thread. Neither paths nor bare descriptors authorize it.
export type MacPairSource = {
  choose(signal: AbortSignal): Promise<'selected' | 'cancelled'>
  descriptor(role: FileRole): number
  current(original: number, revision: number): boolean
  read(role: FileRole, target: Uint8Array, position: number): Promise<number>
  close(role: FileRole): Promise<void>
  release(): Promise<Stop>
}

const used = new WeakSet<MacPairSource>()
const unavailable = () => new Error('Selected files unavailable')

export function createMacPair(source: MacPairSource | null): NativePair | null {
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    !source ||
    used.has(source) ||
    typeof source.choose !== 'function' ||
    typeof source.descriptor !== 'function' ||
    typeof source.current !== 'function' ||
    typeof source.read !== 'function' ||
    typeof source.close !== 'function' ||
    typeof source.release !== 'function'
  )
    return null
  used.add(source)
  return bind(source)
}

function bind(source: MacPairSource): NativePair {
  let files: Files | undefined
  let choosing: Promise<Files | null> | undefined
  let reading: Promise<void> | undefined
  let releasing: Promise<Stop> | undefined
  let stopping = false
  let signal: AbortSignal

  function current(pair: Files): boolean {
    if (!files || pair[0] !== files[0] || pair[1] !== files[1] || stopping || signal.aborted) return false
    const original = files[0].fd
    const revision = files[1].fd
    try {
      return (
        source.current(original, revision) === true &&
        source.descriptor('original') === original &&
        source.descriptor('revision') === revision &&
        !stopping &&
        !signal.aborted
      )
    } catch {
      return false
    }
  }

  function handle(role: FileRole): SelectedFile {
    const fd = source.descriptor(role)
    if (!Number.isSafeInteger(fd) || fd < 0) throw unavailable()
    let closing: Promise<void> | undefined
    let closed = false

    async function read(target: Uint8Array, position: number) {
      try {
        if (!files || !current(files)) throw unavailable()
        const n = await source.read(role, target, position)
        if (!Number.isSafeInteger(n) || n < 1 || n > target.length || !current(files)) throw unavailable()
        return { bytesRead: n }
      } catch {
        target.fill(0)
        throw unavailable()
      }
    }

    return Object.freeze({
      get fd() {
        return closed ? -1 : fd
      },
      async read(target: Uint8Array, offset: number, length: number, position: number) {
        if (
          stopping ||
          reading ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(length) ||
          length <= 0 ||
          length > target.length - offset ||
          !Number.isSafeInteger(position) ||
          position < 0 ||
          !Number.isSafeInteger(position + length)
        )
          throw unavailable()
        const slice = target.subarray(offset, offset + length)
        const work = Promise.resolve().then(() => read(slice, position))
        reading = work.then(
          () => undefined,
          () => undefined,
        )
        try {
          return await work
        } finally {
          reading = undefined
        }
      },
      close() {
        stopping = true
        // Never retry close by number. A failed close can leave the fd reused.
        closing ??= Promise.resolve(reading).then(async () => {
          try {
            await source.close(role)
            if (source.descriptor(role) !== -1) throw unavailable()
            closed = true
          } catch {
            throw unavailable()
          }
        })
        return closing
      },
    })
  }

  async function choose() {
    try {
      if (stopping || signal.aborted) throw unavailable()
      const result = await source.choose(signal)
      if (result === 'cancelled') return null
      if (result !== 'selected' || stopping || signal.aborted) throw unavailable()
      const pair = Object.freeze([handle('original'), handle('revision')] as const)
      if (pair[0].fd === pair[1].fd) throw unavailable()
      files = pair
      if (!current(pair)) throw unavailable()
      return pair
    } catch {
      throw unavailable()
    }
  }

  async function release(): Promise<Stop> {
    await choosing?.catch(() => undefined)
    const results = await Promise.allSettled(files?.map((file) => file.close()) ?? [])
    files = undefined
    try {
      // Includes partial opens, cancellation and native grant teardown.
      const proof = await source.release()
      if (proof.state === 'closed' && results.every((result) => result.status === 'fulfilled'))
        return { state: 'closed' }
    } catch {
      // A missing proof permanently blocks this selection.
    }
    return { state: 'blocked' }
  }

  return {
    select(pending) {
      if (choosing || stopping) return Promise.reject(unavailable())
      signal = pending
      choosing = Promise.resolve().then(choose)
      return choosing
    },
    current,
    release() {
      stopping = true
      releasing ??= release()
      return releasing
    },
  }
}
