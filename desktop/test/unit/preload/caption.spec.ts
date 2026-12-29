import { afterEach, expect, it, vi } from 'vitest'

const send = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { send } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  send.mockClear()
})

async function setup(platform: string, main = true, origin = 'https://best.invalid', parsing = false) {
  const html = { dataset: {} }
  const document = { documentElement: parsing ? null : html, getElementById: () => root }
  const root = { firstElementChild: { getAttribute: vi.fn().mockReturnValue(null) } }
  const dark = Object.assign(new EventTarget(), { matches: false })
  const window = new EventTarget()
  const callbacks = new Map<object, () => void>()
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(readonly callback: () => void) {}
      observe(target: object) {
        callbacks.set(target, this.callback)
      }
      disconnect() {
        for (const [target, value] of callbacks) if (value === this.callback) callbacks.delete(target)
      }
    },
  )
  vi.stubGlobal('process', Object.create(process, { isMainFrame: { value: main }, platform: { value: platform } }))
  vi.stubGlobal('location', { origin })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('matchMedia', () => dark)
  await import('../../../src/preload/caption')
  if (parsing) {
    expect(html.dataset).toEqual({})
    document.documentElement = html
    callbacks.get(document)!()
    expect(callbacks.has(document)).toBe(false)
  }
  const dataset = html.dataset
  window.dispatchEvent(new Event('DOMContentLoaded'))
  return { dataset, root, dark, callbacks }
}

it.each([
  ['darwin', false, 'https://best.invalid'],
  ['linux', true, 'https://best.invalid'],
  ['win32', true, 'https://best.invalid.example'],
  ['win32', true, 'null'],
  ['darwin', true, 'https://best.invalid.example'],
  ['darwin', true, 'null'],
  ['darwin', false, 'http://127.0.0.1:5173'],
] as const)('leaves other documents untouched (%s, %s, %s)', async (platform, main, origin) => {
  expect((await setup(platform, main, origin)).dataset).toEqual({})
  expect(send).not.toHaveBeenCalled()
})

it('marks macOS before React and reports its theme without overlay changes', async () => {
  const { dataset, root, dark, callbacks } = await setup('darwin', true, 'http://127.0.0.1:5173', true)
  expect(dataset).toEqual({ bestDesktop: 'darwin' })
  expect(send.mock.calls).toEqual([['caption:light', true]])
  dark.matches = true
  dark.dispatchEvent(new Event('change'))
  root.firstElementChild.getAttribute.mockReturnValue('false')
  callbacks.get(root)!()
  root.firstElementChild.getAttribute.mockReturnValue('true')
  callbacks.get(root.firstElementChild)!()
  dark.matches = false
  dark.dispatchEvent(new Event('change'))
  expect(send.mock.calls).toEqual([true, false, true].map((light) => ['caption:light', light]))
})

it('tracks Windows system colors outside the workspace and its own theme inside', async () => {
  const { dataset, root, dark, callbacks } = await setup('win32')
  expect(dataset).toEqual({ bestDesktop: 'win32' })
  dark.matches = true
  dark.dispatchEvent(new Event('change'))
  root.firstElementChild.getAttribute.mockReturnValue('true')
  callbacks.get(root)!()
  dark.dispatchEvent(new Event('change'))
  root.firstElementChild.getAttribute.mockReturnValue('false')
  callbacks.get(root.firstElementChild)!()
  const old = root.firstElementChild
  root.firstElementChild = { getAttribute: vi.fn().mockReturnValue(null) }
  dark.matches = false
  callbacks.get(root)!()
  expect(callbacks.has(old)).toBe(false)
  expect(send.mock.calls).toEqual([true, false, true, false, true].map((light) => ['caption:light', light]))
})
