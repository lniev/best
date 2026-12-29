import { describe, expect, it, vi } from 'vitest'
import type { NativeAction } from '../../../../src/main/local-plugins/native'
import { bindLocalFiles, type FileBridge } from '../../../../src/main/reader/local-files'
import { deferred } from '../../../../src/main/reader/transport'

function setup() {
  const page = new AbortController()
  const login = new AbortController()
  const frame = {
    url: 'https://best.invalid/#/apps',
    origin: 'https://best.invalid',
    parent: null,
    detached: false,
    isDestroyed: () => false,
  }
  const owner = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getNativeWindowHandle: vi.fn(() => Buffer.alloc(8)),
    webContents: { mainFrame: frame, isDestroyed: () => false, isLoadingMainFrame: () => false },
  }
  const action = Object.freeze({ owner, frame, signal: page.signal }) as unknown as NativeAction
  const claim = vi.fn((candidate: NativeAction) => candidate === action)
  const grant = Object.freeze({ signal: login.signal, current: vi.fn(() => !login.signal.aborted), claim })
  const choice = deferred<number>()
  const opened = deferred<void>()
  const native = {
    choose: vi.fn(async () => {
      opened.resolve()
      return choice.promise
    }),
    cancel: vi.fn(() => {
      choice.resolve(1)
      return 1
    }),
    current: () => 0,
    descriptor: () => -1,
    read: async () => -1,
    close: () => 1,
    finish: vi.fn(() => 1),
    destroy: vi.fn(() => 1),
    protect: () => ({}),
    invalidate: vi.fn(() => 1),
  }
  const bridge = { start: vi.fn(() => native) }
  const bind = (adapter: FileBridge | null = bridge) =>
    bindLocalFiles(adapter, action, grant, { fileBytes: 9, inputBytes: 18 })
  return { page, login, owner, frame, claim, grant, choice, opened, native, bridge, bind }
}

it('keeps an absent or unsupported provider disabled', () => {
  expect(setup().bind(null)).toBeNull()
  if (process.platform !== 'darwin' || process.arch !== 'arm64') expect(setup().bind()).toBeNull()
})

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('trusted window file actions', () => {
  it.each(['frame', 'login', 'location', 'loading', 'hidden', 'grant'] as const)(
    'denies a stale %s before opening',
    async (key) => {
      const f = setup()
      const files = f.bind()!
      if (key === 'frame') f.frame.detached = true
      if (key === 'login') f.login.abort()
      if (key === 'location') f.frame.url += '?new'
      if (key === 'loading') f.owner.webContents.isLoadingMainFrame = () => true
      if (key === 'hidden') f.owner.isVisible = () => false
      if (key === 'grant') f.grant.current.mockReturnValue(false)
      expect(files.source()).toBeNull()
      expect(f.claim).not.toHaveBeenCalled()
      expect(f.bridge.start).not.toHaveBeenCalled()
      expect((await files.release()).state).toBe('closed')
    },
  )
  it.each(['unfocused', 'denied', 'reentrant', 'replaced'] as const)(
    'never opens a picker on %s intent',
    async (key) => {
      const f = setup()
      const files = f.bind()!
      const source = files.source()!
      if (key === 'unfocused') f.owner.isFocused = () => false
      if (key === 'denied') f.claim.mockReturnValue(false)
      if (key === 'replaced')
        f.claim.mockImplementation(() => {
          f.grant.current.mockReturnValue(false)
          return true
        })
      if (key === 'reentrant')
        f.claim.mockImplementation(() => {
          f.page.abort()
          return true
        })
      await expect(source.choose(new AbortController().signal)).rejects.toThrow()
      expect(files.source()).toBeNull()
      expect(f.bridge.start).not.toHaveBeenCalled()
      expect((await files.release()).state).toBe('closed')
    },
  )
  it.each(['page', 'login', 'pending', 'dispose'] as const)(
    'cancels in-flight choice on %s and joins cleanup',
    async (key) => {
      const f = setup()
      const files = f.bind()!
      expect(f.bind()).toBeNull()
      const source = files.source()!
      const pending = new AbortController()
      const result = source.choose(pending.signal)
      await f.opened.promise
      expect(f.bridge.start).toHaveBeenCalledWith(expect.any(Buffer), 9, 18)
      if (key === 'page') f.page.abort()
      if (key === 'login') f.login.abort()
      if (key === 'pending') pending.abort()
      if (key === 'dispose') void files.release()
      expect(await result).toBe('cancelled')
      expect(f.native.cancel).toHaveBeenCalledOnce()
      expect(files.protection()).toBeNull()
      expect((await files.release()).state).toBe('closed')
      expect(f.native.finish).toHaveBeenCalledOnce()
      expect(f.native.destroy).toHaveBeenCalledOnce()
    },
  )
  it.each(['finish', 'destroy', 'invalidate'] as const)('blocks if %s is unconfirmed', async (key) => {
    const f = setup()
    const files = f.bind()!
    const source = files.source()!
    f.native[key].mockReturnValue(0)
    f.choice.resolve(1)
    await source.choose(new AbortController().signal)
    const end = files.release()
    expect(files.release()).toBe(end)
    expect((await end).state).toBe('blocked')
    expect(files.protection()).toBeNull()
  })
})
