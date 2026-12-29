import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ ipcRenderer: { once: vi.fn() } }))
vi.mock('electron', () => electron)

const channel = 'best:static-sdk-v1'
const tag = 'best-package:' + '1'.repeat(32) + ':offer'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function setup(main = true) {
  const ipc = new EventEmitter()
  electron.ipcRenderer.once.mockImplementation(ipc.once.bind(ipc))
  const page = { origin: 'null', top: {} as object, postMessage: vi.fn() }
  page.top = page
  const location = { href: 'https://' + crypto.randomUUID() + '.invalid/' }
  vi.stubGlobal('process', Object.create(process, { isMainFrame: { value: main } }))
  vi.stubGlobal('window', page)
  vi.stubGlobal('location', location)
  await import('../../../src/preload/plugin-sdk')
  return { page, location, ipc }
}

it('forwards a single offer with only the private port to the opaque top frame', async () => {
  const { ipc, page } = await setup()
  expect(ipc.eventNames()).toEqual([channel])
  const port = { close: vi.fn() }
  ipc.emit(channel, { ports: [port] }, tag)
  expect(ipc.listenerCount(channel)).toBe(0)
  ipc.emit(channel, { ports: [port] }, tag)
  expect(page.postMessage).toHaveBeenCalledExactlyOnceWith(tag, '*', [port])
  expect(port.close).not.toHaveBeenCalled()
})

it('does not register any IPC listener in subframes', async () => {
  expect((await setup(false)).ipc.eventNames()).toEqual([])
})

it.each(['origin', 'parent', 'document', 'tag', 'extra', 'ports', 'empty'])(
  'drops malformed offers and consumes the listener (%s)',
  async (reason) => {
    const { ipc, page, location } = await setup()
    if (reason === 'origin') page.origin = 'https://other.invalid'
    if (reason === 'parent') page.top = {}
    if (reason === 'document') location.href += '#other'
    const ports = Array.from({ length: reason === 'empty' ? 0 : reason === 'ports' ? 2 : 1 }, () => ({
      close: vi.fn(),
    }))
    ipc.emit(channel, { ports }, reason === 'tag' ? tag + 'x' : tag, ...(reason === 'extra' ? [true] : []))
    expect(page.postMessage).not.toHaveBeenCalled()
    expect(ipc.listenerCount(channel)).toBe(0)
    for (const port of ports) expect(port.close).toHaveBeenCalledOnce()
  },
)
