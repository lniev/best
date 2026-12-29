import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import type { DesktopTasks, TaskWindow } from '../../../../src/main/plugin-tasks'
import { attachTaskWindow } from '../../../../src/main/plugin-tasks/window'

const mocks = vi.hoisted(() => ({ ask: vi.fn(), open: vi.fn(), foreground: vi.fn(() => true) }))
vi.mock('../../../../src/main/local-host/prompt', () => ({ prompts: () => mocks }))
vi.mock('../../../../src/main/plugin-tasks/surface', () => ({ taskSurface: mocks.open }))

function harness() {
  vi.clearAllMocks()
  const origin = 'https://best.invalid'
  const anchor = { conversationId: crypto.randomUUID(), messageId: crypto.randomUUID() }
  const frame = { detached: false, url: origin + '/#/chat/' + anchor.conversationId }
  const register = vi.fn()
  const ipc = Object.assign(new EventEmitter(), { handle: register })
  const wc = Object.assign(new EventEmitter(), { mainFrame: frame, ipc, isDestroyed: () => false, send: vi.fn() })
  const owner = Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false, isFocused: () => true })
  const event = { sender: wc, senderFrame: frame }
  const host = { list: () => [], command: vi.fn(), cards: vi.fn(), readResult: vi.fn() }
  const login = {
    userId: 7,
    snapshot: () => ({ rows: [], targets: [] }),
    ready: vi.fn(async () => host),
    suspend: vi.fn(),
  }
  let ui!: TaskWindow
  const tasks = {
    current: vi.fn(() => login),
    attach: (value: TaskWindow) => {
      ui = value
      return vi.fn()
    },
  }
  const view = { close: vi.fn(), start: vi.fn(), matches: vi.fn(() => true), obscure: vi.fn(), bounds: vi.fn() }
  mocks.open.mockReturnValue(view)
  attachTaskWindow(
    owner as unknown as Electron.BrowserWindow,
    origin,
    tasks as unknown as DesktopTasks,
    (e) => Object.is(e.sender, event.sender) && Object.is(e.senderFrame, frame),
    () => true,
    () => null,
  )
  const request = register.mock.calls[0][1]
  return { wc, owner, request, event, ipc, tasks, host, login, ui, anchor, frame, view }
}

it('rejects subframes, extra approval fields and an obsolete main frame', async () => {
  const h = harness()
  const key = crypto.randomUUID()
  const command = { kind: 'command', action: { kind: 'stop', taskId: 'task' } }
  for (const event of [
    { ...h.event, sender: {} },
    { ...h.event, senderFrame: { ...h.frame } },
  ])
    expect(await h.request(event, key, command)).toBeNull()
  expect(await h.request(h.event, key, command, true)).toBeNull()
  expect(await h.request(h.event, key, { ...command, approved: true })).toBeNull()
  expect(h.login.ready).not.toHaveBeenCalled()
  const pending = h.request(h.event, key, command)
  h.wc.mainFrame = { ...h.frame }
  expect(await pending).toBeNull()
  expect(h.host.command).not.toHaveBeenCalled()
  expect(mocks.ask).not.toHaveBeenCalled()
})

it('cancels a pending result by command key and drops late returns', async () => {
  const h = harness()
  const key = crypto.randomUUID()
  let reply!: (value: unknown) => void
  h.host.readResult.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve
      }),
  )
  const pending = h.request(h.event, key, { kind: 'result', query: { taskId: 'key' } })
  await vi.waitFor(() => expect(h.host.readResult).toHaveBeenCalledOnce())
  h.ipc.emit('plugin-task:cancel', h.event, key)
  expect(h.host.readResult.mock.calls[0][1].aborted).toBe(true)
  reply({ items: [] })
  expect(await pending).toBeNull()
})

it('checks real main-frame routing, obscures the page during isolated review and discards revoked replies', async () => {
  const h = harness()
  const key = crypto.randomUUID()
  const taskId = 'example'
  const signal = new AbortController()
  const launch = { kind: 'card', taskId, anchor: h.anchor }
  expect(h.ui.currentChat(h.anchor.conversationId)).toBe(true)
  expect(h.ui.currentChat(crypto.randomUUID())).toBe(false)
  h.ipc.emit('plugin-task:open', h.event, key, {
    ...launch,
    anchor: { ...h.anchor, conversationId: crypto.randomUUID() },
  })
  expect(mocks.open).not.toHaveBeenCalled()
  h.ipc.emit('plugin-task:open', h.event, key, launch)
  expect(h.view.start).toHaveBeenCalledOnce()
  mocks.ask.mockImplementationOnce(async () => {
    expect(h.view.obscure).toHaveBeenLastCalledWith(true)
    h.owner.emit('blur')
    expect(h.view.close).not.toHaveBeenCalled()
    signal.abort()
    return 0
  })
  expect(await h.ui.confirm({ kind: 'stop', taskId }, '应用', signal.signal)).toBe(false)
  expect(h.view.obscure).toHaveBeenLastCalledWith(false)
  h.wc.emit('did-navigate-in-page', {}, 'https://best.invalid/#/chat', true)
  expect(h.view.close).toHaveBeenCalledWith('expired')
  expect(h.login.suspend).not.toHaveBeenCalled()
})
