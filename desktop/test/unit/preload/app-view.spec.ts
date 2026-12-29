import { afterEach, expect, it, vi } from 'vitest'
import type { AppCommand, AppReply } from '../../../src/shared/plugin-app'
import type { AppControlsPort } from '@best/workspace/plugin-app-controls'
import { createAppViews } from '../../../src/preload/app-view'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  mask: vi.fn(),
  clear: vi.fn(),
  unmount: vi.fn(),
  present: vi.fn(),
  mount: vi.fn(),
  measure: vi.fn(),
}))
vi.mock('electron', () => ({ ipcRenderer: { postMessage: mocks.connect } }))
vi.mock('@best/workspace/plugin-app-controls', () => ({ mountPluginAppControls: mocks.mount }))
vi.mock('@best/workspace/plugin-app-controls/styles.css?inline', () => ({ default: '' }))
vi.mock('../../../src/preload/app-layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/preload/app-layout')>()),
  trusted: () => true,
  appSurface: () => ({
    measure: mocks.measure,
    mask: mocks.mask,
    clear: mocks.clear,
    shadow: {},
    content: {},
    slot: {},
  }),
}))
vi.mock('../../../src/preload/app-gestures', () => ({
  protectEditor: () => () => {},
  gestureGate: () => ({ reset: vi.fn(), take: () => ({ via: 'Enter', button: [1, 2, 4, 6] }) }),
}))

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

function fixture() {
  vi.useFakeTimers()
  const commands: AppCommand[] = []
  const viewport = [0, 70, 800, 660]
  let obscured = false
  let controls: AppControlsPort | undefined
  const key = crypto.randomUUID()
  const target = {
    userId: 17,
    version: 2,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    packageDigest: 'a'.repeat(64),
    viewId: 'month',
  }
  const notify = vi.fn()
  const wire = Object.assign(new EventTarget(), {
    start: vi.fn(),
    close: vi.fn(),
    postMessage: (value: AppCommand) => commands.push(value),
    onmessage: null as null | ((event: Partial<MessageEvent<AppReply>>) => void),
  })
  const win = Object.assign(new EventTarget(), { setTimeout, setInterval })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('location', { hash: '#/chat' })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = wire
      port2 = { close: vi.fn() }
    },
  )
  mocks.measure.mockImplementation((displayed: boolean, ended: boolean) =>
    obscured
      ? 'obscured'
      : displayed && !ended
        ? { viewport: [0, 300, 800, 660], controls: [0, 70, 800, 300] }
        : { viewport, controls: null },
  )
  mocks.mount.mockImplementation((_: unknown, port: AppControlsPort) => {
    controls = port
    return { present: mocks.present, unmount: mocks.unmount, clear: vi.fn() }
  })
  const views = createAppViews(() => viewport)!
  views.open(key, target, notify)
  function receive(data: AppReply, currentTarget: EventTarget = wire) {
    wire.onmessage?.({ data, currentTarget, ports: [] })
  }
  function ack(n: number) {
    receive({ kind: 'layout', n })
  }
  function activate() {
    ack(1)
    receive({ kind: 'displayed' })
    ack(2)
    expect(controls).toBeDefined()
    return controls!
  }
  return {
    commands,
    key,
    views,
    notify,
    wire,
    ack,
    receive,
    activate,
    cover(value: boolean) {
      obscured = value
      vi.advanceTimersByTime(500)
    },
  }
}

it('clears pending reads immediately, ignores late business replies and continues layout on the same port', async () => {
  const f = fixture()
  const ui = f.activate()
  const pending = ui.sources(new AbortController().signal)
  f.views.endRead(f.key)
  expect(ui.signal.aborted).toBe(true)
  expect(mocks.unmount).toHaveBeenCalledOnce()
  expect(mocks.clear).toHaveBeenCalledOnce()
  await expect(pending).rejects.toThrow()
  f.receive({ kind: 'read-ended' })
  f.receive({ kind: 'done', n: 3, panel: { kind: 'result', output: { count: 1 } } })
  f.receive({ kind: 'clear' })
  f.ack(5)
  f.cover(false)
  f.ack(6)
  expect(f.commands.map((x) => x.action)).toEqual(['layout', 'layout', 'sources', 'end-read', 'layout', 'layout'])
  expect(f.commands.map((x) => x.n)).toEqual([1, 2, 3, 4, 5, 6])
  expect(mocks.present).not.toHaveBeenCalled()
  expect(f.notify.mock.calls).toEqual([['displayed']])
  expect(f.wire.close).not.toHaveBeenCalled()
  f.views.close(f.key)
  expect(f.commands.at(-1)?.action).toBe('close')
})
it('allows Main to win the race before the first control ack and never remounts controls', () => {
  const f = fixture()
  f.ack(1)
  f.receive({ kind: 'displayed' })
  f.receive({ kind: 'read-ended' })
  f.views.endRead(f.key)
  f.ack(2)
  f.ack(3)
  f.receive({ kind: 'read-ended' })
  expect(mocks.mount).not.toHaveBeenCalled()
  expect(f.notify.mock.calls).toEqual([['displayed'], ['read-ended']])
  expect(f.commands.map((x) => x.action)).toEqual(['layout', 'layout', 'layout'])
  f.views.close(f.key)
})
it('reports a local cancellation once, hides through multiple pulses and resumes the original page once', () => {
  const f = fixture()
  const ui = f.activate()
  f.views.endRead(crypto.randomUUID())
  expect(ui.signal.aborted).toBe(false)
  ui.close()
  ui.close()
  f.ack(4)
  f.cover(true)
  f.views.focus(f.key)
  f.ack(5)
  f.cover(true)
  f.ack(6)
  f.cover(false)
  f.views.focus(f.key)
  f.ack(7)
  f.cover(false)
  f.ack(8)
  expect(f.notify.mock.calls).toEqual([['displayed'], ['read-ended']])
  expect(f.commands.map((x) => x.action)).toEqual([
    'layout',
    'layout',
    'end-read',
    'layout',
    'obscure',
    'obscure',
    'resume',
    'layout',
  ])
  expect(mocks.mount).toHaveBeenCalledOnce()
  expect(mocks.unmount).toHaveBeenCalledOnce()
  f.views.close(f.key)
})
it.each(['wrong-ack', 'foreign', 'disconnect', 'pagehide', 'unexpected', 'closed', 'offline', 'deadline'])(
  'keeps page-level guards after read retirement: %s',
  (reason) => {
    const f = fixture()
    f.activate()
    f.receive({ kind: 'read-ended' })
    if (reason === 'wrong-ack') f.ack(20)
    if (reason === 'foreign') f.receive({ kind: 'layout', n: 3 }, new EventTarget())
    if (reason === 'disconnect') f.wire.dispatchEvent(new Event('close'))
    if (reason === 'pagehide' || reason === 'offline') window.dispatchEvent(new Event(reason))
    if (reason === 'unexpected') f.receive({ kind: 'other' } as unknown as AppReply)
    if (reason === 'closed') f.receive({ kind: 'closed', status: 'expired' })
    if (reason === 'deadline') vi.advanceTimersByTime(1600)
    expect(f.wire.close).toHaveBeenCalledOnce()
    expect(f.notify.mock.calls).toEqual([['displayed'], ['read-ended'], ['expired']])
    expect(mocks.unmount).toHaveBeenCalledOnce()
  },
)
it('cannot preserve an unactivated view', () => {
  const f = fixture()
  f.views.endRead(f.key)
  expect(f.notify.mock.calls).toEqual([['expired']])
  expect(f.wire.close).toHaveBeenCalledOnce()
  expect(mocks.mount).not.toHaveBeenCalled()
})
