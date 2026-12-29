import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { localOrigin } from '../../../../src/main/config'
import type { LocalBinding, NativeAction } from '../../../../src/main/local-plugins/native'
import type { ReaderComparison, ReaderService } from '../../../../src/main/local-plugins/mac-reader'
import type { ReaderContext } from '../../../../src/main/local-plugins/installations'
import { createLocalProvider, type DeviceWriter, type InstallSource } from '../../../../src/main/local-plugins/provider'
import { trackInput } from '../../../../src/main/local-plugins/gesture'
import type { FileBridge } from '../../../../src/main/reader/local-files'
import { deferred } from '../../../../src/main/reader/transport'
import { closed, blocked } from '../../../../src/main/local-plugins/task-result'

const open = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/main/local-plugins/mac-reader', () => ({ openMacReader: open }))
vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  open.mockReset()
})

function fixture() {
  const life = new AbortController()
  const binding: LocalBinding = Object.freeze({
    userId: 4,
    realm: 'a'.repeat(64),
    loginScope: 'b'.repeat(64),
    signal: life.signal,
  })
  const source = { distribution: {}, load: vi.fn(async () => null) } as unknown as InstallSource
  const writer = {
    deviceScope: 'c'.repeat(64),
    storage: { current: () => true },
    recover: vi.fn(async () => 'closed'),
    close: vi.fn(async () => closed),
  } as unknown as DeviceWriter
  const device = vi.fn(async () => writer)
  const grant = new AbortController()
  const execution = {
    grant: Object.freeze({ signal: grant.signal, current: () => !grant.signal.aborted }),
    approve: vi.fn(async () => false),
    release: vi.fn(async () => closed),
    discard: vi.fn(async () => closed),
    launch: vi.fn(),
    accepts: vi.fn(),
  } satisfies ReaderComparison
  const reader = {
    comparison: vi.fn(() => execution),
    recover: vi.fn(async () => 'closed'),
    close: vi.fn(async () => closed),
  } as unknown as ReaderService
  open.mockReturnValue(reader)
  const frame = { isDestroyed: () => false, parent: null, origin: localOrigin, url: localOrigin + '/', detached: false }
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  })
  const owner = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    isMinimized: () => false,
    getNativeWindowHandle: () => Buffer.alloc(8),
  })
  const view = new AbortController()
  const action = Object.freeze({ owner, frame, signal: view.signal }) as unknown as NativeAction
  const item = Object.freeze({ state: 'ready', enabled: true, localId: 'local:sample' })
  const context = { item, owner: binding, signal: life.signal } as unknown as ReaderContext
  const capture = trackInput(action)
  const click = () => wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' })
  const bridge = { start: vi.fn(() => null) } as FileBridge
  return {
    life,
    binding,
    source,
    writer,
    device,
    reader,
    execution,
    view,
    action,
    context,
    capture,
    click,
    wc,
    owner,
    bridge,
    connect: (files: FileBridge | null = bridge) => createLocalProvider(source, device, files)!,
  }
}

it('does not touch the writer without an approved source or device provider', () => {
  const f = fixture()
  expect(createLocalProvider(null, f.device, f.bridge)).toBeNull()
  expect(createLocalProvider(f.source, null, f.bridge)).toBeNull()
  expect(f.device).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it('reclaims a late writer and refuses an unverified reader before snapshot loading', async () => {
  const f = fixture()
  const provider = f.connect()
  open.mockReturnValue(null)
  expect(await provider.open(f.binding)).toBeNull()
  expect(f.writer.close).toHaveBeenCalledOnce()
  const pending = provider.open(f.binding)
  f.life.abort()
  expect(await pending).toBeNull()
  expect(open).toHaveBeenCalledOnce()
  expect(f.writer.close).toHaveBeenCalledTimes(2)
  expect(f.source.load).not.toHaveBeenCalled()
})

it('waits for both recovery proofs, then for reader close before returning the device writer', async () => {
  const f = fixture()
  const provider = f.connect()
  const session = (await provider.open(f.binding))!
  expect(await provider.open(f.binding)).toBeNull()
  expect(f.device).toHaveBeenCalledOnce()
  vi.mocked(f.writer.recover).mockResolvedValue('blocked')
  expect(await session.recover(null)).toBe('blocked')
  expect(f.reader.recover).toHaveBeenCalledWith(null)
  const ready = deferred<typeof closed>()
  vi.mocked(f.reader.close).mockReturnValue(ready.promise)
  const waiting = session.close()
  expect(f.writer.close).not.toHaveBeenCalled()
  ready.resolve(closed)
  expect(await waiting).toEqual(closed)
  expect(await session.close()).toEqual(closed)
  expect(f.writer.close).toHaveBeenCalledOnce()
})

it('retains the writer on uncertain termination and never falls back to a picker', async () => {
  const f = fixture(),
    p = f.connect(null)
  const session = (await p.open(f.binding))!
  expect(session.availability('compare')).toBe('picker')
  expect(session.comparison(f.action, f.context)).toBeNull()
  vi.mocked(f.reader.close).mockResolvedValue(blocked)
  expect(await session.close()).toEqual(blocked)
  expect(f.writer.close).not.toHaveBeenCalled()
  expect(await p.open(f.binding)).toBeNull()
})

it('only consumes a fresh input once on the issuing panel and checks the operation', async () => {
  const f = fixture(),
    session = (await f.connect().open(f.binding))!
  const claim = () => session.claim(f.action, 'install')
  const capture = () => f.capture({ n: 1, action: 'install' })
  expect(capture()(claim)).toBe(false)
  f.click()
  const old = capture()
  f.owner.emit('blur')
  expect(old(claim)).toBe(false)
  f.click()
  expect(f.capture({ n: 2, action: 'remove', row: 1 })(claim)).toBe(false)
  f.click()
  const once = capture()
  expect(once(claim)).toBe(true)
  expect(once(claim)).toBe(false)
  await session.choose(f.action)
  await session.choose(f.action)
  expect(f.source.load).toHaveBeenCalledOnce()
  f.view.abort()
  expect(f.wc.listenerCount('before-mouse-event')).toBe(0)
  await session.close()
})

it('requires the claimed item reference and refuses an unapproved operation without any file session', async () => {
  const f = fixture(),
    session = (await f.connect().open(f.binding))!
  const take = () => {
    f.click()
    return f.capture({ n: 1, action: 'compare', row: 1 })(() => session.claim(f.action, 'compare', f.context.item))
  }
  expect(take()).toBe(true)
  expect(session.comparison(f.action, { ...f.context, item: { ...f.context.item } })).toBeNull()
  expect(session.comparison(f.action, f.context)).toBeNull()
  expect(take()).toBe(true)
  const attempt = session.comparison(f.action, f.context)!
  expect(await attempt.approve(f.view.signal)).toBe(false)
  expect(await attempt.approve(f.view.signal)).toBe(false)
  expect(f.execution.approve).toHaveBeenCalledOnce()
  expect(f.bridge.start).not.toHaveBeenCalled()
  expect(() => attempt.launch({} as never)).toThrow()
  expect(f.execution.launch).not.toHaveBeenCalled()
  expect(attempt.source()).toBeNull()
  expect(attempt.save(f.action)).toBeNull()
  await attempt.release()
  await session.close()
})
