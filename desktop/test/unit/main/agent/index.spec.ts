import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import { powerMonitor } from 'electron'
import { localSnapshotSchema } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { createAgents } from '../../../../src/main/agent'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { localOrigin } from '../../../../src/main/config'
import { HISTORY_BUSY, LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import { openPersistence } from '../../../../src/main/storage/persistence'
import { openHistoryClient } from '../../../../src/main/storage/history-client'
import { LOCAL_PROFILE_SCOPE } from '../../../../src/main/storage/private-profile'
import { fixture } from '../local-host/host.fixture'

const fake = vi.hoisted(() => ({
  copy: vi.fn<(text: string) => Promise<void>>(),
  getPath: vi.fn(),
  commandLine: vi.fn(),
  cursor: vi.fn(),
  choose: vi.fn(),
  plugins: vi.fn(),
  run: vi.fn<(turn: HostTurn) => Promise<void>>(),
  browser: vi.fn(),
}))
vi.mock('electron', async () => ({
  screen: { getCursorScreenPoint: fake.cursor },
  clipboard: { writeText: fake.copy },
  powerMonitor: new (await import('node:events')).EventEmitter(),
  app: { getPath: fake.getPath, get commandLine() { return fake.commandLine() } },
  dialog: { showOpenDialog: fake.choose },
  shell: {},
  nativeImage: {},
}))
vi.mock('../../../../src/main/local-host/prompt', () => ({ prompts: () => ({ ask: vi.fn() }) }))
vi.mock('../../../../src/main/browser/live-menu', () => ({ installLiveMenus: () => ({ close() {} }) }))
vi.mock('../../../../src/main/browser', () => ({ createSidebarBrowser: fake.browser }))
vi.mock('../../../../src/main/terminal/services', () => ({ createTerminalServices: () => undefined }))
vi.mock('../../../../src/main/plugins/agent-tools', () => ({ createPluginTools: fake.plugins }))
vi.mock('../../../../src/main/agent/registry', () => ({
  adapters: () => ['codex', 'kimi'].map(id => ({
    info: { id, name: id, resume: true, available: true, models: [{ id: 'default', name: 'test' }] },
    executable: '/fixture/' + id,
    run: fake.run,
  })),
}))
// Exercise the real workspace store in an isolated temporary profile. The
// packaged worker lifecycle has separate coverage in history-client.spec.ts.
vi.mock('../../../../src/main/storage/history-client', async () => {
  const { openWorkspaceHistory } = await import('../../../../src/main/storage/device-projects')
  return {
    openHistoryClient: vi.fn<typeof openHistoryClient>((root, api, userId, _workerPath, sessionsHome) =>
      openWorkspaceHistory(root, api, userId, sessionsHome)),
  }
})

const roots: string[] = []
const agents: ReturnType<typeof createAgents>[] = []
afterEach(async () => {
  for (const host of agents.splice(0)) await host.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

function harness(withApi = false) {
  const { api, auth } = fixture()
  const temporary = () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'best-local-session-'))
    roots.push(directory)
    return directory
  }
  const home = temporary()
  const profile = temporary()
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  fake.getPath.mockReturnValue(profile)
  fake.choose.mockResolvedValue({ canceled: false, filePaths: [temporary()] })
  fake.run.mockImplementation(async turn => {
    turn.bind(turn.task.id)
    turn.emit('answer', '本机答复')
  })
  fake.browser.mockImplementation(() => ({
    bindBrowser: () => undefined,
    bindReview: () => undefined,
    request: vi.fn(async () => ({ url: '', title: '', loading: false, canGoBack: false, canGoForward: false })),
    dispose: vi.fn(),
  }))
  const host = createAgents(localOrigin, withApi ? api : undefined)
  agents.push(host)
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const frame = { url: localOrigin + '/#/chat', detached: false }
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => false, send: vi.fn(),
    ipc: { handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn) },
  })
  const owner = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 10, y: 20, width: 1000, height: 700 }),
    webContents: wc, isDestroyed: () => false, isVisible: (): boolean => true, isMinimized: (): boolean => false,
    isFocused: vi.fn(() => true),
  })
  host.attach(owner as unknown as Electron.BrowserWindow)
  const event = { sender: wc, senderFrame: frame }
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args)
  const open = (...args: unknown[]) => call('agent:open-local', ...args)
  const command = async (input: unknown) => {
    const reply = await call('agent:command', input) as { snapshot?: unknown; error?: string }
    if (reply.error) throw new Error(reply.error)
    return localSnapshotSchema.parse(reply.snapshot)
  }
  const snapshot = () => command({ op: 'snapshot' })
  const sign = (path: string, response = Response.json(auth), signal?: AbortSignal) =>
    host.observe(async () => response)(api + '/api/auth/' + path, {
      method: 'POST', redirect: 'error', signal,
    })
  return { open, snapshot, command, sign, call, handlers, event, owner, frame, host, api, auth, temporary, home, profile }
}

it('accepts a focused browser tab release over a split pane but never a menu, hidden or minimized drag', async () => {
  const { open, call, owner } = harness()
  expect(await open()).toBe(true)
  const cmd = { op: 'detachTab', pageId: randomUUID(), fromDrag: true }
  fake.cursor.mockReturnValue({ x: 860, y: 370 })
  expect(await call('workbench:browser', cmd, true)).toHaveProperty('error')
  expect(await call('workbench:browser', { ...cmd, x: -10, y: -10 })).toHaveProperty('error')
  vi.spyOn(owner, 'isVisible').mockReturnValueOnce(false)
  expect(await call('workbench:browser', cmd)).toHaveProperty('error')
  vi.spyOn(owner, 'isMinimized').mockReturnValueOnce(true)
  expect(await call('workbench:browser', cmd)).toHaveProperty('error')
  expect(fake.browser).not.toHaveBeenCalled()
  expect(await call('workbench:browser', cmd)).toHaveProperty('result')
  expect(fake.browser.mock.results[0].value.request).toHaveBeenCalledExactlyOnceWith(cmd)
})

it('checks native coordinates for browser tear-off without relaxing foreground checks for other actions', async () => {
  const { open, call, owner } = harness()
  expect(await open()).toBe(true)
  const cmd = { op: 'detachTab', pageId: randomUUID(), fromDrag: true }
  owner.isFocused.mockReturnValue(false)
  fake.cursor.mockReturnValue({ x: 860, y: 370 })
  expect(await call('workbench:browser', cmd)).toHaveProperty('error')
  expect(fake.browser).not.toHaveBeenCalled()
  fake.cursor.mockReturnValue({ x: -75, y: 100 })
  expect(await call('workbench:browser', cmd, true)).toHaveProperty('error')
  vi.spyOn(owner, 'isMinimized').mockReturnValueOnce(true)
  expect(await call('workbench:browser', cmd)).toHaveProperty('error')
  expect(await call('workbench:browser', cmd)).toHaveProperty('result')
  expect(await call('workbench:browser', { op: 'detachTab', pageId: cmd.pageId })).toHaveProperty('error')
  expect(await call('workbench:browser', { op: 'reload', pageId: cmd.pageId })).toHaveProperty('error')
  expect(fake.browser.mock.results[0].value.request).toHaveBeenCalledExactlyOnceWith(cmd)
})

it.runIf(typeof process.getuid === 'function')('reports a held local database and opens on retry without invalidating login', async () => {
  const { profile, host, api, auth, open, snapshot } = harness(true)
  const old = openPersistence(profile, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
  const login = Promise.withResolvers<Response>()
  const result = host.observe(async () => login.promise)(api + '/api/auth/login', {
    method: 'POST', redirect: 'error',
  })
  try {
    expect(await open()).toBe(HISTORY_BUSY)
    await expect(snapshot()).rejects.toThrow()
    login.resolve(Response.json(auth))
    expect((await result).ok).toBe(true)
    await expect(snapshot()).rejects.toThrow('另一个 Everon')
  } finally {
    old.close()
  }
  expect((await snapshot()).userId).toBe(7)
  expect(fake.run).not.toHaveBeenCalled()
})

it.runIf(typeof process.getuid === 'function')('opens the guest profile after an older instance lets go', async () => {
  const { profile, open, snapshot } = harness()
  const old = openPersistence(profile, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
  try {
    expect(await open()).toBe(HISTORY_BUSY)
    expect(await open()).toBe(HISTORY_BUSY)
  } finally {
    old.close()
  }
  expect(await open()).toBe(true)
  expect((await snapshot()).userId).toBe(LOCAL_PROFILE_ID)
  expect(fake.run).not.toHaveBeenCalled()
})

it.each([
  ['default profile', false],
  ['custom --user-data-dir', true],
  ['missing command line API', undefined],
] as const)('selects the session directory for a %s across login', async (_, custom) => {
  const { open, snapshot, sign, api, home, profile } = harness(true)
  if (custom !== undefined)
    fake.commandLine.mockReturnValue({ hasSwitch: (name: string) => name === 'user-data-dir' && custom })
  expect(await open()).toBe(true)
  await snapshot()
  await sign('login')
  await snapshot()
  const persistent = process.platform !== 'win32'
  expect(existsSync(join(home, '.everon'))).toBe(persistent && custom === false)
  expect(existsSync(join(profile, '.everon'))).toBe(persistent && custom !== false)
  if (!persistent) {
    expect(openHistoryClient).not.toHaveBeenCalled()
    return
  }
  const path = join(custom === false ? home : profile, '.everon')
  expect(vi.mocked(openHistoryClient).mock.calls).toEqual([
    [profile, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, undefined, path],
    [profile, api, 7, undefined, path],
  ])
})

it('copies exact text for guest and signed-in users only after native success', async () => {
  const { open, sign, call } = harness(true)
  const text = '  代码\n\n**示例** 👋\n'
  const copy = () => call('workbench:copy-text', text)
  expect(await copy()).toBe(false)
  expect(await open()).toBe(true)
  fake.copy.mockResolvedValueOnce(undefined)
  expect(await copy()).toBe(true)
  expect(fake.copy).toHaveBeenCalledExactlyOnceWith(text)
  expect((await sign('login')).ok).toBe(true)
  fake.copy.mockRejectedValueOnce(new Error('clipboard unavailable'))
  expect(await copy()).toBe(false)
  fake.copy.mockResolvedValueOnce(undefined)
  expect(await copy()).toBe(true)
  expect(fake.copy).toHaveBeenCalledTimes(3)
})

it('rejects background, untrusted frame and malformed clipboard writes', async () => {
  const { open, handlers, event, frame, owner, call } = harness()
  expect(await open()).toBe(true)
  const copy = (value: unknown, ...extra: unknown[]) => call('workbench:copy-text', value, ...extra)
  for (const value of ['', 'text\0hidden', 'x'.repeat(2 * 1024 * 1024 + 1), {}, 42, null]) {
    expect(await copy(value)).toBe(false)
  }
  expect(await copy('text', 'extra')).toBe(false)
  const handle = handlers.get('workbench:copy-text')!
  expect(await handle({ ...event, senderFrame: { ...frame } }, 'text')).toBe(false)
  expect(await handle({ ...event, sender: {} }, 'text')).toBe(false)
  owner.isFocused.mockReturnValue(false)
  expect(await copy('text')).toBe(false)
  owner.isFocused.mockReturnValue(true)
  frame.url = 'https://example.invalid/'
  expect(await copy('text')).toBe(false)
  expect(fake.copy).not.toHaveBeenCalled()
})

it('opens the device profile only from a trusted main frame and keeps cloud-only operations closed', async () => {
  const { open, snapshot, call, event, handlers, frame, owner, command } = harness()
  await expect(snapshot()).rejects.toThrow()
  expect(await open(LOCAL_PROFILE_ID)).toBe(false)
  expect(await handlers.get('agent:open-local')!({ ...event, senderFrame: { ...frame } })).toBe(false)
  frame.url = 'https://example.invalid/#/chat'
  expect(await open()).toBe(false)
  frame.url = localOrigin + '/#/chat'
  expect(await open()).toBe(true)
  expect(await open()).toBe(true)
  const { userId, revision } = await snapshot()
  expect(userId).toBe(LOCAL_PROFILE_ID)
  expect(await call('agent:updates', { userId, revision })).toMatchObject({ snapshot: { userId, revision } })
  expect(await call('agent:updates', { userId: 7, revision })).toHaveProperty('error')
  // The first workbench render only announces its scope. No browser or
  // credential store should be initialized until a real browser operation.
  const scope = { op: 'browserScope', scope: randomUUID() }
  expect(await call('workbench:browser', { ...scope, pageId: randomUUID() })).toHaveProperty('error')
  expect(await call('workbench:browser', scope)).toMatchObject({ result: { loading: false } })
  expect(fake.browser).not.toHaveBeenCalled()
  expect(await call('workbench:browser', { op: 'state' })).toMatchObject({ result: { loading: false } })
  expect(fake.browser.mock.calls[0].slice(3)).toEqual([{ api: LOCAL_PROFILE_SCOPE, userId }, undefined])
  const changed = { op: 'browserScope', scope: 'cloud' }
  await call('workbench:browser', changed)
  expect(fake.browser).toHaveBeenCalledOnce()
  expect(fake.browser.mock.results[0]!.value.request).toHaveBeenCalledWith(changed)
  for (const channel of ['agent:backend-plugins', 'computer-use:request', 'best-automation:request',
    'best-resources:request', 'best-cloud-files:save', 'workbench:project-files']) {
    expect(await call(channel, userId, {})).toMatchObject({ error: '请先登录 Everon' })
  }
  expect(await call('workbench:browser', { op: 'shareBrowser', enabled: true, pageId: randomUUID() }))
    .toMatchObject({ error: '请先登录 Everon' })
  expect(fake.plugins).not.toHaveBeenCalled()
  owner.isFocused.mockReturnValue(false)
  await expect(command({ op: 'pick' })).rejects.toThrow()
  expect(fake.choose).not.toHaveBeenCalled()
})

it.each(['codex', 'kimi'])('runs an authorized %s turn without any API and revokes the project', async agentId => {
  const { open, snapshot, command } = harness()
  expect(await open()).toBe(true)
  const start = { op: 'start', agentId, modelId: 'default', permission: 'read-only', taskId: randomUUID(), prompt: '检查' }
  await expect(command({ ...start, projectId: randomUUID() })).rejects.toThrow()
  const projectId = (await command({ op: 'pick' })).activeProjectId
  await command({ ...start, projectId })
  await settle()
  expect(fake.run).toHaveBeenCalledOnce()
  expect((await snapshot()).tasks[0]).toMatchObject({ agentId, status: 'completed' })
  await command({ op: 'revoke', projectId })
  await expect(command({ ...start, taskId: randomUUID(), projectId })).rejects.toThrow()
  expect(fake.plugins).not.toHaveBeenCalled()
})

it('resumes the same local thread across logout and login but keeps directory grants separate', async () => {
  const { open, snapshot, sign, command, temporary } = harness(true)
  const nativeId = randomUUID()
  fake.run.mockImplementation(async turn => {
    turn.bind(nativeId)
    turn.emit('answer', '回复' + turn.task.prompt)
  })
  expect((await sign('login')).ok).toBe(true)
  const projectId = (await command({ op: 'pick' })).activeProjectId
  expect(projectId).toBeDefined()
  const start = { op: 'start', agentId: 'codex', modelId: 'default', permission: 'read-only', projectId }
  const account = { ...start, taskId: randomUUID(), prompt: '账号任务' }
  await command(account)
  await settle()
  const original = await snapshot()
  const conversationId = original.activeConversationId
  expect(conversationId).toBeDefined()
  expect(original).toMatchObject({
    userId: 7, projects: [{ id: projectId, authorized: true }],
    tasks: [{ id: account.taskId, projectId, conversationId, status: 'completed' }],
  })
  expect(original.tasks[0].events).toContainEqual(expect.objectContaining({ kind: 'answer', text: '回复账号任务' }))

  await sign('logout')
  expect(await open()).toBe(true)
  const guest = { ...start, conversationId, taskId: randomUUID(), prompt: '访客续聊' }
  const locked = { userId: LOCAL_PROFILE_ID, projects: [{ id: projectId, authorized: false }], tasks: original.tasks }
  expect(await snapshot()).toMatchObject(locked)
  await expect(command(guest)).rejects.toThrow('重新授权')
  fake.choose.mockResolvedValueOnce({ canceled: false, filePaths: [temporary()] })
  await expect(command({ op: 'grant', projectId })).rejects.toThrow('不匹配')
  expect(await snapshot()).toMatchObject(locked)
  expect(await command({ op: 'grant', projectId })).toMatchObject({
    activeProjectId: projectId, projects: [{ id: projectId, authorized: true }], tasks: original.tasks,
  })
  expect(fake.run).toHaveBeenCalledOnce()
  await command(guest)
  await settle()
  expect(fake.run.mock.calls[1][0].nativeId).toBe(nativeId)
  const { tasks } = await snapshot()
  expect(tasks).toMatchObject([...original.tasks, { id: guest.taskId, projectId, conversationId, status: 'completed' }])
  expect(tasks[1].events).toContainEqual(expect.objectContaining({ kind: 'answer', text: '回复访客续聊' }))
  expect((await command({ op: 'revoke', projectId })).projects).toMatchObject([{ id: projectId, authorized: false }])

  expect((await sign('login')).ok).toBe(true)
  const remembered = process.platform !== 'win32'
  expect(await snapshot()).toMatchObject({ userId: 7, projects: [{ id: projectId, authorized: remembered }], tasks })
  expect(fake.run).toHaveBeenCalledTimes(2)
  if (!remembered) await command({ op: 'grant', projectId })
  const follow = { ...start, conversationId, taskId: randomUUID(), prompt: '账号续聊' }
  await command(follow)
  await settle()
  expect(fake.run.mock.calls.map(([turn]) => turn.nativeId)).toEqual([undefined, nativeId, nativeId])
  expect((await snapshot()).tasks).toMatchObject([...tasks, { id: follow.taskId, conversationId, status: 'completed' }])

  await sign('logout')
  expect(await open()).toBe(true)
  expect(await snapshot()).toMatchObject({
    ...locked, tasks: [...tasks, { id: follow.taskId, conversationId, status: 'completed' }],
  })
  expect(fake.run).toHaveBeenCalledTimes(3)
})

it('keeps running and queued prompts as interrupted history without replaying them after logout', async () => {
  const { open, snapshot, sign, command } = harness(true)
  fake.run.mockImplementation(async turn => {
    turn.bind(randomUUID())
    await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  await sign('login')
  const projectId = (await command({ op: 'pick' })).activeProjectId
  const start = { op: 'start', agentId: 'codex', modelId: 'default', permission: 'read-only', projectId }
  const first = { ...start, taskId: randomUUID(), prompt: '运行中' }
  const conversationId = (await command(first)).activeConversationId
  await settle()
  const queued = { ...start, conversationId, taskId: randomUUID(), queue: true, prompt: '等待发送' }
  expect((await command(queued)).tasks).toMatchObject([{ status: 'running' }, { status: 'queued' }])
  await sign('logout')
  expect(await open()).toBe(true)
  const tasks = [
    { id: first.taskId, conversationId, prompt: first.prompt, status: 'interrupted' },
    { id: queued.taskId, conversationId, prompt: queued.prompt, status: 'interrupted' },
  ]
  expect(await snapshot()).toMatchObject({ userId: LOCAL_PROFILE_ID, tasks })
  expect(fake.run.mock.calls[0][0].signal.aborted).toBe(true)
  await command({ op: 'grant', projectId })
  await sign('login')
  expect(await snapshot()).toMatchObject({ userId: 7, tasks })
  await settle()
  expect(fake.run).toHaveBeenCalledOnce()
})

it('keeps a running local task through failed sign-in, then isolates login, refresh failure and local recovery', async () => {
  const { open, snapshot, sign, command } = harness(true)
  fake.run.mockImplementation(async turn => {
    await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  expect(await open()).toBe(true)
  const projectId = (await command({ op: 'pick' })).activeProjectId
  const taskId = randomUUID()
  await command({ op: 'start', agentId: 'kimi', modelId: 'default', permission: 'read-only',
    taskId, projectId, prompt: '运行' })
  await settle()
  const turn = fake.run.mock.calls[0][0]
  await sign('login', new Response(null, { status: 401 }))
  await sign('refresh', new Response(null, { status: 401 }))
  await sign('login', undefined, AbortSignal.abort())
  expect(turn.signal.aborted).toBe(false)
  expect((await snapshot()).tasks[0].status).toBe('running')
  expect((await sign('login')).ok).toBe(true)
  expect(await open()).toBe(false)
  expect(turn.signal.aborted).toBe(true)
  const tasks = [{ id: taskId, projectId, status: 'interrupted' }]
  expect(await snapshot()).toMatchObject({
    userId: 7, tasks,
    projects: [{ id: projectId, authorized: false }],
  })
  expect(fake.plugins).toHaveBeenCalledOnce()
  const token = fake.plugins.mock.calls[0][1]
  expect(token()).toBeTruthy()
  await sign('refresh', new Response(null, { status: 401 }))
  expect(() => token()).toThrow()
  await expect(snapshot()).rejects.toThrow()
  expect(await open()).toBe(true)
  expect(await snapshot()).toMatchObject({ userId: LOCAL_PROFILE_ID, tasks })
  expect(fake.run).toHaveBeenCalledOnce()
})

it('invalidates old work on lock, suspend, navigation, logout and window closure', async () => {
  const { open, snapshot, owner, sign } = harness(true)
  expect(await open()).toBe(true)
  for (const [stop, resume] of [['lock-screen', 'unlock-screen'], ['suspend', 'resume']]) {
    const late = snapshot()
    powerMonitor.emit(stop)
    expect(await open()).toBe(false)
    powerMonitor.emit(resume)
    await expect(late).rejects.toThrow()
    expect((await snapshot()).userId).toBe(LOCAL_PROFILE_ID)
  }
  owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  await expect(snapshot()).rejects.toThrow()
  await sign('login')
  expect((await snapshot()).userId).toBe(7)
  await sign('logout')
  await expect(snapshot()).rejects.toThrow()
  expect(await open()).toBe(true)
  owner.emit('closed')
  expect(await open()).toBe(false)
  await expect(snapshot()).rejects.toThrow()
})

it('does not let a delayed refresh reclaim the local workspace after logout', async () => {
  const { host, api, auth, open, snapshot, sign } = harness(true)
  await sign('login')
  expect((await snapshot()).userId).toBe(7)
  const late = Promise.withResolvers<Response>()
  const pending = host.observe(() => late.promise)(api + '/api/auth/refresh', {
    method: 'POST', redirect: 'error',
  })
  await sign('logout')
  expect(await open()).toBe(true)
  late.resolve(Response.json(auth))
  expect((await pending).ok).toBe(false)
  expect((await snapshot()).userId).toBe(LOCAL_PROFILE_ID)
})

it('expires a cloud manager without implicitly granting the local profile', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const { open, snapshot, sign } = harness(true)
  await sign('login')
  expect((await snapshot()).userId).toBe(7)
  expect(await open()).toBe(false)
  const token = fake.plugins.mock.calls[0][1]
  vi.advanceTimersByTime(901_000)
  expect(() => token()).toThrow()
  await expect(snapshot()).rejects.toThrow()
  expect(await open()).toBe(true)
  expect((await snapshot()).userId).toBe(LOCAL_PROFILE_ID)
})

it('limits the Codex status lookup to an authorized conversation and the active owner frame', async () => {
  const { open, call, command, snapshot, frame, handlers, event, owner } = harness()
  const channel = 'workbench:codex-thread-state'
  expect(await open()).toBe(true)
  const projectId = (await command({ op: 'pick' })).activeProjectId!
  await command({ op: 'start', agentId: 'codex', projectId, modelId: 'default', taskId: randomUUID(), prompt: '检查' })
  await settle()
  const saved = await snapshot()
  const query = { projectId, conversationId: saved.tasks[0].conversationId }
  owner.isFocused.mockReturnValue(false)
  expect(await call(channel, query)).toEqual({ result: 'available' })
  expect(await call(channel, { ...query, projectId: randomUUID() })).toEqual({ result: 'unknown' })
  expect(await call(channel, { ...query, conversationId: randomUUID() })).toEqual({ result: 'unknown' })
  expect(await call(channel, { ...query, nativeId: randomUUID() })).toHaveProperty('error')
  expect(await handlers.get(channel)!({ ...event, senderFrame: { ...frame } }, query)).toHaveProperty('error')
  expect((await snapshot()).revision).toBe(saved.revision)
  expect(fake.run).toHaveBeenCalledOnce()
  owner.isFocused.mockReturnValue(true)
  await command({ op: 'revoke', projectId })
  expect(await call(channel, query)).toEqual({ result: 'unknown' })
})

it.runIf(process.platform === 'darwin').each([false, true])(
  'preflights a new writer before admitting the draft and never sends on unlock (side=%s)',
  async side => {
    const { open, call, command, snapshot, home } = harness()
    expect(await open()).toBe(true)
    const projectId = (await command({ op: 'pick' })).activeProjectId!
    const first = { op: 'start', projectId, ...(side && { side: true }), agentId: 'codex', modelId: 'default', taskId: randomUUID(), prompt: '开始' }
    await command(first)
    await settle()
    const query = { projectId, conversationId: (await snapshot()).tasks[0].conversationId }
    const next = { ...first, ...query, taskId: randomUUID(), prompt: '保留草稿' }
    const read = () => call('workbench:codex-thread-state', query)
    expect(await read()).toEqual({ result: 'available' })
    const dir = join(home, '.codex', 'thread-writer-locks')
    mkdirSync(dir, { recursive: true })
    // O_EXLOCK on the synthetic native thread assigned by the fake adapter.
    const fd = openSync(join(dir, first.taskId + '.lock'),
      constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | 0x20, 0o600)
    try {
      await expect(command(next)).rejects.toThrow('本轮未发送')
      expect(await read()).toEqual({ result: 'busy' })
      expect((await snapshot()).tasks).toHaveLength(1)
      expect(fake.run).toHaveBeenCalledOnce()
    } finally {
      closeSync(fd)
    }
    expect(await read()).toEqual({ result: 'available' })
    expect(fake.run).toHaveBeenCalledOnce()
    await command(next)
    await settle()
    expect(fake.run).toHaveBeenCalledTimes(2)
    expect(fake.run.mock.calls[1][0].nativeId).toBe(first.taskId)
  },
)
