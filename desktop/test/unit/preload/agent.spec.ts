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
  const elementFromPoint = vi.fn((): { closest(selector: string): object | null } | null => null)
  vi.stubGlobal('document', { hasFocus: focus, elementFromPoint })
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
  return { bridge, copy: bridge.copyText!, click, Control, focus, userActivation, listeners, elementFromPoint }
}

it('binds Claude answers and cancellation to a single live click distinct from tool approval', async () => {
  const { bridge, Control, click } = await setup()
  const approvalId = crypto.randomUUID()
  const command = { op: 'answerQuestions' as const, approvalId, answers: [{ selected: [1] }] }
  const target = Object.assign(new Control(false), {
    dataset: { questionId: approvalId, questionAction: 'submit' },
  })
  target.closest = (selector: string) => selector.includes('data-question-id') ? target : null
  ipc.invoke.mockResolvedValue({ snapshot: {} })
  click({ target, isTrusted: false })
  await expect(bridge.request(command)).rejects.toThrow()
  click({ target })
  await expect(bridge.request({ ...command, approvalId: crypto.randomUUID() })).rejects.toThrow()
  click({ target })
  await expect(bridge.request({ op: 'decide', approvalId, choice: 'once' })).rejects.toThrow()
  click({ target })
  await expect(bridge.request({ ...command, answers: null })).rejects.toThrow()
  click({ target })
  vi.runAllTimers()
  await expect(bridge.request(command)).rejects.toThrow()
  expect(ipc.invoke).not.toHaveBeenCalled()
  click({ target })
  await bridge.request(command)
  await expect(bridge.request(command)).rejects.toThrow()
  target.dataset.questionAction = 'cancel'
  click({ target })
  await bridge.request({ ...command, answers: null })
  expect(ipc.invoke.mock.calls).toEqual([
    ['agent:command', command],
    ['agent:command', { ...command, answers: null }],
  ])
})

it('allows a single matching tab tear-off only inside the trusted pointer release', async () => {
  const { bridge, Control, userActivation, listeners, elementFromPoint } = await setup()
  const pageId = crypto.randomUUID()
  const target = Object.assign(new Control(false), { dataset: { browserTabId: pageId } })
  target.closest = () => target
  const event = (name: string, fields = {}) => {
    for (const fn of listeners.get(name) ?? []) fn({
      isTrusted: true, target, pointerId: 7, isPrimary: true, button: 0,
      clientX: name === 'pointerdown' ? 80 : -100, clientY: 74, ...fields,
    })
  }
  const command = { op: 'detachTab', pageId, fromDrag: true } as const
  userActivation.isActive = false
  await expect(bridge.browser(command)).rejects.toThrow()
  event('pointerdown')
  event('keydown', { key: 'Escape' })
  event('pointerup')
  await expect(bridge.browser(command)).rejects.toThrow()
  event('pointerdown')
  event('pointerup', { isTrusted: false })
  await expect(bridge.browser(command)).rejects.toThrow()
  event('pointerdown')
  event('pointerup')
  await expect(bridge.browser({ ...command, pageId: crypto.randomUUID() })).rejects.toThrow()
  event('pointerdown')
  event('pointerup')
  vi.advanceTimersByTime(1)
  await expect(bridge.browser(command)).rejects.toThrow()
  event('pointerdown')
  event('lostpointercapture')
  event('pointerup')
  await expect(bridge.browser(command)).rejects.toThrow()
  elementFromPoint.mockReturnValueOnce({ closest: selector => selector === '[data-tool-tab-bar]' ? target : null })
  event('pointerdown')
  event('pointerup', { clientX: 205 })
  await expect(bridge.browser(command)).rejects.toThrow()
  expect(ipc.invoke).not.toHaveBeenCalled()
  elementFromPoint.mockReturnValueOnce({ closest: () => null })
  event('pointerdown')
  event('pointerup', { clientX: 418, clientY: 440 })
  ipc.invoke.mockResolvedValueOnce({ result: { pageId } })
  expect(await bridge.browser(command)).toEqual({ pageId })
  await expect(bridge.browser(command)).rejects.toThrow()
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('workbench:browser', command)
})

it('defers only a page-bound source list to the native menu when the opener lost activation', async () => {
  const { bridge, userActivation } = await setup()
  userActivation.isActive = false
  const pageId = crypto.randomUUID()
  const command = { op: 'cookieSources', pageId } as const
  ipc.invoke.mockResolvedValueOnce({ result: { pageId, cookieSources: [] } })
  await expect(bridge.browser(command)).resolves.toMatchObject({ cookieSources: [] })
  await expect(bridge.browser({ op: 'cookieSources' })).rejects.toThrow()
  await expect(bridge.browser({
    op: 'cookieSourceSites', pageId, source: { family: 'edge', profile: 'demo' },
  })).rejects.toThrow()
  await expect(bridge.browser({ op: 'cookieRefresh', pageId })).rejects.toThrow()
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('workbench:browser', command, true)
})

it('only propagates the known busy signal for open and initial snapshot', async () => {
  const { bridge } = await setup()
  ipc.invoke.mockResolvedValueOnce('EVERON_HISTORY_BUSY')
    .mockResolvedValueOnce('unknown')
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce({ code: 'EVERON_HISTORY_BUSY', error: 'busy' })
    .mockResolvedValueOnce({ code: 'EVERON_HISTORY_BUSY', error: '操作失败' })
  await expect(bridge.openLocal!()).rejects.toThrow('EVERON_HISTORY_BUSY')
  expect(await bridge.openLocal!()).toBe(false)
  expect(await bridge.openLocal!()).toBe(true)
  await expect(bridge.request({ op: 'snapshot' })).rejects.toThrow('EVERON_HISTORY_BUSY')
  await expect(bridge.request({ op: 'pick' })).rejects.toThrow('操作失败')
})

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
