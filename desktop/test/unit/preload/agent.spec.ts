import { afterEach, expect, it, vi } from 'vitest'
import type { LocalAgentBridge } from '@best/desktop-sdk'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  expose: vi.fn(),
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: { invoke: ipc.invoke },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.resetAllMocks()
})

async function setup() {
  vi.useFakeTimers()
  const listeners = new Map<string, Array<(event: object) => void>>()
  class Control {
    constructor(readonly copy: boolean, readonly visible = true) {}
    matches() { return false }
    getClientRects() { return this.visible ? [{}] : [] }
    closest(selector: string) {
      return this.copy && selector.includes('data-best-copy-text') ? this : null
    }
  }
  const focus = vi.fn(() => true)
  const userActivation = { isActive: true }
  vi.stubGlobal('process', Object.create(process, { isMainFrame: { value: true } }))
  vi.stubGlobal('location', { origin: 'https://best.invalid' })
  vi.stubGlobal('document', { hasFocus: focus })
  vi.stubGlobal('navigator', { userActivation })
  vi.stubGlobal('Element', Control)
  vi.stubGlobal('HTMLTextAreaElement', class {})
  vi.stubGlobal('window', {
    addEventListener(name: string, listener: (event: object) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
    },
  })
  await import('../../../src/preload/agent')
  const bridge: LocalAgentBridge = ipc.expose.mock.calls.find(([name]) => name === 'bestLocalAgent')![1]
  const click = (event: object = {}) => {
    for (const fn of listeners.get('click')!) fn({ isTrusted: true, target: new Control(true), ...event })
  }
  return { bridge, copy: bridge.copyText!, click, Control, focus, userActivation }
}

it('allows one synchronous text copy per visible trusted action, propagating native failure', async () => {
  const { copy, click } = await setup()
  ipc.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  click()
  await copy('  回复\n')
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('workbench:copy-text', '  回复\n')
  await expect(copy('again')).rejects.toThrow()
  click()
  await expect(copy('not saved')).rejects.toThrow('复制失败')
  expect(ipc.invoke).toHaveBeenCalledTimes(2)
})

it('denies unrelated clicks, scripts, stale gestures and writes without focus or activation', async () => {
  const { copy, click, Control, focus, userActivation } = await setup()
  await expect(copy('no action')).rejects.toThrow()
  for (const event of [{ isTrusted: false }, { target: new Control(false) }, { target: new Control(true, false) }]) {
    click(event)
    await expect(copy('invalid')).rejects.toThrow()
  }
  click()
  vi.advanceTimersByTime(1)
  await expect(copy('late')).rejects.toThrow()
  click()
  focus.mockReturnValueOnce(false)
  await expect(copy('background')).rejects.toThrow()
  click()
  userActivation.isActive = false
  await expect(copy('inactive')).rejects.toThrow()
  expect(ipc.invoke).not.toHaveBeenCalled()
})

it('checks writer status without submitting a task or exposing the host error', async () => {
  const { bridge, userActivation } = await setup()
  userActivation.isActive = false
  const query = { projectId: crypto.randomUUID(), conversationId: crypto.randomUUID() }
  ipc.invoke.mockResolvedValueOnce({ result: 'busy' }).mockResolvedValueOnce({ error: 'invalid' })
  expect(await bridge.codexThreadState!(query)).toBe('busy')
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('workbench:codex-thread-state', query)
  expect(await bridge.codexThreadState!(query)).toBe('unknown')
})
