import { fstatSync } from 'node:fs'
import { localOrigin } from '../config'
import type { NativeAction } from '../local-plugins/native'
import type { Stop } from './index'
import type { FileRole, MacPairSource } from './mac-pair'
import type { DiffLimits } from './projection'
import type { SaveRequest } from './save-diff'

// The verified Main loader supplies this binding. There is no path or
// configurable provider on a renderer, installation or IPC request.
type Session = {
  choose(): Promise<number>
  cancel(): number
  descriptor(side: number): number
  current(): number
  read(side: number, bytes: Uint8Array, position: number): Promise<number>
  close(side: number): number
  finish(): number
  protect(): object
  invalidate(): number
  destroy(): number
}
export type FileBridge = {
  start(window: Buffer, fileBytes: number, inputBytes: number): Session | null
}
export type FileGrant = Readonly<{
  signal: AbortSignal
  current(): boolean
  claim(action: NativeAction): boolean
}>
export type OriginalProtection = Readonly<{
  originals: SaveRequest['originals']
  token: object
  signal: AbortSignal
  current(): boolean
}>
export type LocalFiles = {
  source(): MacPairSource | null
  protection(): OriginalProtection | null
  release(): Promise<Stop>
}

const used = new WeakSet<FileGrant>()
const closed = Object.freeze({ state: 'closed' } as const)
const blocked = Object.freeze({ state: 'blocked' } as const)
const unavailable = () => new Error('Document selection unavailable')

function index(role: FileRole) {
  if (role === 'original') return 0
  if (role === 'revision') return 1
  throw unavailable()
}

function identity(fd: number) {
  const { dev, ino } = fstatSync(fd, { bigint: true })
  return Object.freeze({ device: dev, inode: ino })
}

function verified(check: () => boolean) {
  try {
    return check() === true
  } catch {
    return false
  }
}

export function bindLocalFiles(
  bridge: FileBridge | null,
  action: NativeAction,
  grant: FileGrant,
  limits: Pick<DiffLimits, 'fileBytes' | 'inputBytes'>,
): LocalFiles | null {
  if (
    !bridge ||
    typeof bridge.start !== 'function' ||
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    !Object.isFrozen(grant) ||
    used.has(grant) ||
    grant.signal.aborted ||
    action.signal.aborted ||
    ![limits.fileBytes, limits.inputBytes].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return null
  const { owner, frame } = action
  const { fileBytes, inputBytes } = limits
  const url = frame.url
  const lifetime = new AbortController()
  const signal = AbortSignal.any([grant.signal, lifetime.signal])
  let native: Session | null = null
  let issued = false
  let choosing: Promise<'selected' | 'cancelled'> | undefined
  let reading: Promise<number> | undefined
  let finishing: Promise<Stop> | undefined
  let releasing: Promise<Stop> | undefined
  let proof: OriginalProtection | null = null
  let ready = false
  let failed = false

  const authorized = () => !signal.aborted && verified(() => grant.current()) && !signal.aborted
  const windowLive = () =>
    verified(() => {
      if (action.signal.aborted || owner.isDestroyed() || !owner.isVisible() || owner.isMinimized()) return false
      const wc = owner.webContents
      return (
        !wc.isDestroyed() &&
        !wc.isLoadingMainFrame() &&
        frame === wc.mainFrame &&
        !frame.isDestroyed() &&
        !frame.detached &&
        frame.parent === null &&
        frame.url === url &&
        frame.origin === localOrigin &&
        url.split('#', 1)[0] === localOrigin + '/' &&
        !url.startsWith(localOrigin + '/#/login')
      )
    })
  if (!windowLive() || !authorized()) return null
  used.add(grant)

  function cancel() {
    if (native && !verified(() => native?.cancel() === 1)) failed = true
  }
  function invalidate() {
    proof = null
    if (native && !verified(() => native?.invalidate() === 1)) failed = true
  }
  signal.addEventListener('abort', invalidate, { once: true })

  function live() {
    return !failed && !finishing && authorized() && windowLive() && native !== null && native.current() === 1
  }

  async function choose(pending: AbortSignal): Promise<'selected' | 'cancelled'> {
    const stop = AbortSignal.any([pending, action.signal, signal])
    if (
      stop.aborted ||
      finishing ||
      !windowLive() ||
      !owner.isFocused() ||
      !authorized() ||
      !verified(() => grant.claim(action)) ||
      !authorized() ||
      stop.aborted ||
      !windowLive() ||
      !owner.isFocused()
    )
      throw unavailable()
    native = bridge!.start(owner.getNativeWindowHandle(), fileBytes, inputBytes)
    if (!native || stop.aborted || !authorized() || !windowLive()) throw unavailable()
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const choice = await native.choose()
      if (choice === 1) return 'cancelled'
      if (choice !== 2 || stop.aborted || !live()) throw unavailable()
      const originals = Object.freeze([identity(native.descriptor(0)), identity(native.descriptor(1))] as const)
      const token = native.protect()
      if (!token || typeof token !== 'object' || !live()) throw unavailable()
      proof = Object.freeze({ originals, token, signal, current: () => ready && !!proof && !failed && authorized() })
      return 'selected'
    } finally {
      stop.removeEventListener('abort', cancel)
    }
  }

  async function finish(): Promise<Stop> {
    if (choosing) await choosing.catch(() => undefined)
    if (reading) await reading.catch(() => undefined)
    if (native && !verified(() => native?.finish() === 1)) failed = true
    if (failed) invalidate()
    ready = !failed
    return failed ? blocked : closed
  }

  const source: MacPairSource = {
    choose(pending) {
      if (choosing || finishing) return Promise.reject(unavailable())
      choosing = Promise.resolve().then(() => choose(pending))
      return choosing
    },
    descriptor: (role) => native?.descriptor(index(role)) ?? -1,
    current(original, revision) {
      const valid = verified(() => live() && native?.descriptor(0) === original && native.descriptor(1) === revision)
      if (!valid) invalidate()
      return valid
    },
    async read(role, bytes, position) {
      if (reading || !live()) throw unavailable()
      reading = native!.read(index(role), bytes, position)
      try {
        const count = await reading
        if (!live() || !Number.isSafeInteger(count) || count < 1 || count > bytes.length) throw unavailable()
        return count
      } catch {
        invalidate()
        throw unavailable()
      } finally {
        reading = undefined
      }
    },
    async close(role) {
      if (!verified(() => native?.close(index(role)) === 1)) {
        failed = true
        throw unavailable()
      }
    },
    release: () => (finishing ??= Promise.resolve().then(finish)),
  }
  async function release() {
    lifetime.abort()
    await source.release()
    if (native && !verified(() => native?.destroy() === 1)) failed = true
    native = null
    return failed ? blocked : closed
  }
  return {
    source() {
      if (issued || finishing || !windowLive() || !authorized()) return null
      issued = true
      return source
    },
    protection: () => (proof?.current() ? proof : null),
    release: () => (releasing ??= release()),
  }
}
