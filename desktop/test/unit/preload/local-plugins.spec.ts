import { afterEach, expect, it, vi } from 'vitest'
import { ipcRenderer } from 'electron'
import { attachLocalPlugins } from '../../../src/preload/local-plugins'

vi.mock('electron', () => ({ ipcRenderer: { send: vi.fn(), on: vi.fn() } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each(['frame', 'sandbox', 'isolation', 'origin', 'path', 'query'])(
  'does not install local listeners outside the trusted frame: %s',
  (reason) => {
    const watch = vi.fn()
    vi.stubGlobal('process', {
      ...process,
      isMainFrame: reason !== 'frame',
      contextIsolated: reason !== 'isolation',
      sandboxed: reason !== 'sandbox',
    })
    vi.stubGlobal('location', {
      origin: reason === 'origin' ? 'https://other.invalid' : 'https://best.invalid',
      pathname: reason === 'path' ? '/api/' : '/',
      search: reason === 'query' ? '?test' : '',
      hash: '',
    })
    vi.stubGlobal('MutationObserver', watch)
    attachLocalPlugins()
    expect(watch).not.toHaveBeenCalled()
    expect(ipcRenderer.on).not.toHaveBeenCalled()
    expect(ipcRenderer.send).not.toHaveBeenCalled()
  },
)
