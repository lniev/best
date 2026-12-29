import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { localOrigin } from '../../../../src/main/config'
import { trackInput } from '../../../../src/main/local-plugins/gesture'
import type { NativeAction } from '../../../../src/main/local-plugins/native'
import type { WebDistribution, WebPrograms } from '../../../../src/main/local-plugins/mac-web'
import { createLocalProvider, type DeviceWriter, type InstallSource } from '../../../../src/main/local-plugins/provider'
import { blocked, closed } from '../../../../src/main/local-plugins/task-result'

const mocks = vi.hoisted(() => ({ source: vi.fn(), program: vi.fn(), reader: vi.fn(), confirm: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showMessageBox: mocks.confirm } }))
vi.mock('../../../../src/main/local-plugins/mac-web', () => ({
  createWebInstallSource: mocks.source,
  openMacWeb: mocks.program,
}))
vi.mock('../../../../src/main/local-plugins/mac-reader', () => ({ openMacReader: mocks.reader }))
afterEach(() => vi.resetAllMocks())

function fixture() {
  const life = new AbortController()
  const binding = Object.freeze({ userId: 9, realm: 'a'.repeat(64), loginScope: 'b'.repeat(64), signal: life.signal })
  const device = {
    deviceScope: 'c'.repeat(64),
    storage: { current: () => true },
    recover: vi.fn(async () => 'closed'),
    close: vi.fn(async () => closed),
  } as unknown as DeviceWriter
  const acquire = vi.fn(async () => device)
  const policy = Object.freeze({ sourceId: 'local', programId: 'service' }) as WebDistribution
  const load = vi.fn(async () => null)
  mocks.source.mockReturnValue({ distribution: policy, load })
  const programs = { close: vi.fn<WebPrograms['close']>(async () => closed), claim: vi.fn(), recover: vi.fn() }
  mocks.program.mockReturnValue(programs)
  const frame = { origin: localOrigin, url: localOrigin + '/', isDestroyed: () => false, parent: null, detached: false }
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
  })
  const action = Object.freeze({ frame, owner, signal: life.signal }) as unknown as NativeAction
  const capture = trackInput(action)
  return { binding, device, acquire, policy, load, programs, action, wc, capture, life }
}

it('does not trust a missing Web source or substitute a reader launch', async () => {
  const f = fixture()
  expect(createLocalProvider(null, f.acquire, null)).toBeNull()
  expect(mocks.source).not.toHaveBeenCalled()
  mocks.source.mockReturnValue(null)
  expect(createLocalProvider(null, f.acquire, null, f.policy)).toBeNull()
  expect(f.acquire).not.toHaveBeenCalled()
  expect(mocks.reader).not.toHaveBeenCalled()
  expect(mocks.program).not.toHaveBeenCalled()
})

it('binds only the approved Web program and consumes install input separately from open', async () => {
  const f = fixture()
  const provider = createLocalProvider(null, f.acquire, null, f.policy)!
  const session = (await provider.open(f.binding))!
  expect(mocks.program).toHaveBeenCalledWith(f.binding, f.device.deviceScope, f.policy)
  expect(mocks.reader).not.toHaveBeenCalled()
  expect(session.readerAvailable).toBe(false)
  expect(session.availability('compare')).toBe('issuer')
  const claim = () => session.claim(f.action, 'installWeb')
  expect(claim()).toBe(false)
  f.wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' })
  expect(f.capture({ n: 1, action: 'installWeb' })(claim)).toBe(true)
  await session.web!.choose(f.action)
  await session.web!.choose(f.action)
  expect(f.load).toHaveBeenCalledOnce()
  expect(f.programs.claim).not.toHaveBeenCalled()
  expect(mocks.confirm).not.toHaveBeenCalled()
  f.life.abort()
  expect(await session.close()).toEqual(closed)
  expect(f.programs.close).toHaveBeenCalledBefore(vi.mocked(f.device.close))
})

it('uses one writer and will not release it if either side has uncertain cleanup', async () => {
  const f = fixture()
  const reader = { custody: {}, close: vi.fn(async () => closed) }
  mocks.reader.mockReturnValue(reader)
  const source = { distribution: {}, load: vi.fn() } as unknown as InstallSource
  const provider = createLocalProvider(source, f.acquire, null, f.policy)!
  const session = (await provider.open(f.binding))!
  expect(session.custody).toBe(reader.custody)
  expect(session.web?.programs).toBe(f.programs)
  f.programs.close.mockResolvedValue(blocked)
  expect(await session.close()).toEqual(blocked)
  expect(reader.close).toHaveBeenCalledOnce()
  expect(f.device.close).not.toHaveBeenCalled()
  expect(await provider.open(f.binding)).toBeNull()
  expect(f.acquire).toHaveBeenCalledOnce()
})
