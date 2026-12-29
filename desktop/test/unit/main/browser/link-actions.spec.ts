import { EventEmitter } from 'node:events'
import { beforeEach, expect, it, vi } from 'vitest'
import { createLinkActions } from '../../../../src/main/browser/link-actions'

type Options = Parameters<typeof createLinkActions>[0]
const electron = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => {}),
  BrowserWindow: Object.assign(vi.fn(), { fromWebContents: vi.fn(() => null) }),
  WebContentsView: vi.fn(),
}))
vi.mock('electron', () => ({
  BrowserWindow: electron.BrowserWindow,
  WebContentsView: electron.WebContentsView,
  shell: { openExternal: electron.openExternal },
}))

const origin = 'http://127.0.0.1:5173'
const url = 'https://example.test/path?q=1#top'
type Guest = EventEmitter & {
  session: EventEmitter
  close: ReturnType<typeof vi.fn>
  downloadURL: ReturnType<typeof vi.fn>
}
// Dedicated guest per WebContentsView; `webPreferences.session` is a plain EventEmitter mock.
function mount(...guests: Guest[]) {
  electron.WebContentsView.mockImplementation(function (options: { webPreferences: { session: EventEmitter } }) {
    const wc = guests.shift()!
    wc.session = options.webPreferences.session
    return { webContents: wc }
  })
}
let sequence = 0
const guest = () =>
  Object.assign(new EventEmitter(), {
    id: ++sequence,
    isDestroyed: () => false,
    close: vi.fn(),
    downloadURL: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  }) as unknown as Guest
const create = () => {
  const ready = vi.fn(async (_s: Electron.Session) => {})
  const owners = new Set<number>()
  const actions = createLinkActions({
    owner: Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
      isDestroyed: () => false,
    }) as unknown as Options['owner'],
    appOrigin: origin,
    ordinary: { session: new EventEmitter() as unknown as Electron.Session, owners },
    profile: { ready },
  })
  return { actions, ready, owners }
}
const views = (n: number) => vi.waitFor(() => expect(electron.WebContentsView).toHaveBeenCalledTimes(n))
const save = (actions: ReturnType<typeof create>['actions']) =>
  actions.handle({ op: 'openLink', action: 'save', url })
const download = (session: EventEmitter, contents: object) =>
  session.emit('will-download', { defaultPrevented: true }, new EventEmitter(), contents)
beforeEach(() => {
  vi.clearAllMocks()
})

it('rejects invalid, credentialed and internal links before opening anything', async () => {
  const { actions, ready } = create()
  for (const bad of [
    '',
    'not a url',
    'javascript:alert(0)',
    'file:///tmp/x',
    'https://user:pass@example.test/',
    origin,
    'https://best.invalid/x',
  ]) {
    for (const action of ['external', 'save', 'window'] as const)
      await expect(actions.handle({ op: 'openLink', action, url: bad })).rejects.toThrow()
  }
  expect(electron.openExternal).not.toHaveBeenCalled()
  expect(ready).not.toHaveBeenCalled()
  expect(electron.WebContentsView).not.toHaveBeenCalled()
  expect(electron.BrowserWindow).not.toHaveBeenCalled()
})

it('opens the full URL externally and does nothing once disposed or after ready', async () => {
  const { actions, ready, owners } = create()
  await actions.handle({ op: 'openLink', action: 'external', url })
  expect(electron.openExternal).toHaveBeenCalledExactlyOnceWith(url)
  const gate = Promise.withResolvers<void>()
  ready.mockReturnValueOnce(gate.promise)
  const pending = actions.handle({ op: 'openLink', action: 'window', url })
  actions.dispose()
  gate.resolve()
  await pending
  await save(actions)
  expect(electron.WebContentsView).not.toHaveBeenCalled()
  expect(electron.BrowserWindow).not.toHaveBeenCalled()
  expect(owners.size).toBe(0)
})

it('save only reacts to its own guest and releases on cancel and manual dispose', async () => {
  const { actions, owners } = create()
  const [a, b] = [guest(), guest()]
  mount(a, b)
  const first = save(actions)
  await views(1)
  // Another webContents on the same session is ignored; this guest's own will-download stops the wait.
  download(a.session, guest())
  expect(a.session.listenerCount('will-download')).toBe(1)
  download(a.session, a)
  await first
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(a.downloadURL).toHaveBeenCalledExactlyOnceWith(url)
  expect(a.close).toHaveBeenCalledOnce()
  expect(owners.size).toBe(0)
  const second = save(actions)
  await views(2)
  actions.dispose()
  expect(b.close).toHaveBeenCalledOnce()
  expect(b.session.listenerCount('will-download')).toBe(0)
  expect(owners.size).toBe(0)
  await second
})

it('keeps the save guest until done and releases on manual dispose', async () => {
  const { actions, owners } = create()
  const [a, b] = [guest(), guest()]
  mount(a, b)
  const run = save(actions)
  await views(1)
  const item = new EventEmitter()
  a.session.emit('will-download', { preventDefault: vi.fn() }, item, a)
  await run
  expect(a.close).not.toHaveBeenCalled()
  expect(owners.size).toBe(1)
  item.emit('done')
  expect(a.close).toHaveBeenCalledOnce()
  expect(owners.size).toBe(0)
  const waiting = save(actions)
  await views(2)
  actions.dispose()
  expect(b.close).toHaveBeenCalledOnce()
  expect(owners.size).toBe(0)
  await waiting
})

it('window keeps the guest owner until the window closes', async () => {
  const { actions, owners } = create()
  const wc = Object.assign(new EventEmitter(), {
    id: 42,
    isDestroyed: () => false,
    setWindowOpenHandler: vi.fn(),
    loadURL: vi.fn(async () => {}),
  })
  const win = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false, setTitle: vi.fn() })
  electron.BrowserWindow.mockImplementationOnce(function () {
    return win
  })
  await actions.handle({ op: 'openLink', action: 'window', url })
  expect(wc.loadURL).toHaveBeenCalledExactlyOnceWith(url)
  expect(owners.size).toBe(1)
  win.emit('closed')
  expect(owners.size).toBe(0)
})
