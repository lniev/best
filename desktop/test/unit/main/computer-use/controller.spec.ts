import { createHash, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computerUseStateSchema, type ComputerUseGrant, type ComputerUseState } from '@best/contracts'
import { ComputerUseController } from '../../../../src/main/computer-use/controller'
import type { ComputerUseSession } from '../../../../src/main/computer-use/provider'
import type { HostTurn } from '../../../../src/main/agent/registry'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const RAW = 'Allow computer use to launch if needed, read, capture, and control Notes?'
const CODE = 'const secretCode = await win.getScreenshot()'
type Ask = (message: string, labels: string[], signal: AbortSignal) => Promise<number | null>
type CallResult = Awaited<ReturnType<ComputerUseSession['call']>>

const h = vi.hoisted(() => ({
  probe: vi.fn(),
  connect: vi.fn(),
  ask: undefined as Ask | undefined,
  call: undefined as ComputerUseSession['call'] | undefined,
}))
vi.mock('../../../../src/main/computer-use/provider', () => ({
  connectComputerUse: h.connect,
  probeComputerUse: h.probe,
}))

const controllers = new Set<ComputerUseController>()
const clients: Client[] = []
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function turnFor(permission: 'full-access' | 'read-only' = 'full-access', turnAbort?: AbortController) {
  const abort = turnAbort ?? new AbortController()
  const turn = {
    task: {
      id: randomUUID(), conversationId: randomUUID(), projectId: randomUUID(), modelId: 'vision',
      agentId: 'codex', prompt: '', permission, createdAt: 1, status: 'running', events: [], changes: [],
    },
    root: '/tmp', history: [], signal: abort.signal, active: vi.fn(),
    model: { id: 'vision', name: 'Vision', images: true },
  }
  return { turn: turn as unknown as HostTurn, turnAbort: abort }
}

type Bound = {
  turn: HostTurn
  turnAbort: AbortController
  bound: { mcp: { name: string; url: string; token: string }; dispose(): Promise<void> }
  client: Client
}

async function setup(enabled = true) {
  const published: ComputerUseState[] = []
  const saved: boolean[] = []
  const controller = new ComputerUseController({
    userId: 1, enabled, valid: () => true,
    publish: (state) => published.push(state), saveEnabled: (value) => saved.push(value),
  })
  controllers.add(controller)
  return { controller, saved }
}

async function bindOrFail(
  controller: ComputerUseController,
  permission: 'full-access' | 'read-only' = 'full-access',
  ownAbort = false,
) {
  const { turn, turnAbort } = turnFor(permission, ownAbort ? undefined : new AbortController())
  const bound = await controller.bind(turn, 'Codex', vi.fn())
  if (!bound) throw new Error('expected binding')
  const transport = new StreamableHTTPClientTransport(new URL(bound.mcp.url), {
    requestInit: { headers: { authorization: `Bearer ${bound.mcp.token}` } },
  })
  const client = new Client({ name: 'best-computer-use', version: '1.0.0' })
  await client.connect(transport)
  clients.push(client)
  return { turn, turnAbort, bound, client }
}

function call(client: Client, description = 'Take a screenshot') {
  return client
    .callTool({ name: 'cua_run_code', arguments: { code: CODE, description } }, undefined, {
      signal: AbortSignal.timeout(15_000),
    })
    .catch((error: unknown) => error)
}

async function waitState(controller: ComputerUseController, predicate: (state: ComputerUseState) => boolean) {
  for (let i = 0; i < 300; i += 1) {
    const state = await controller.request({ op: 'status' })
    if (predicate(state)) return state
    await tick()
  }
  throw new Error('timed out waiting for computer-use state')
}

/** Wait for a pending approval and decide it, while the tool call is in flight. */
async function decidePending(controller: ComputerUseController, choice: number | null = 0) {
  const state = await waitState(controller, (s) => s.approval !== undefined)
  await controller.request({ op: 'decide', id: state.approval!.id, choice })
}

/** A tool call fails when the MCP client reports an error, a streamable-HTTP session drops, or the tool returns isError. */
const failed = (result: unknown) =>
  result instanceof Error ||
  (typeof result === 'object' && result !== null && (result as { isError?: boolean }).isError === true)

beforeEach(() => {
  h.probe.mockReset().mockResolvedValue({
    installed: true, accessibility: true, screenRecording: true, locked: false, version: '1.0',
  })
  h.connect.mockReset().mockImplementation(async (_signal: AbortSignal, ask: Ask) => {
    h.ask = ask
    const session: ComputerUseSession = {
      call: (...params: Parameters<ComputerUseSession['call']>) => h.call!(...params),
      close: async () => {},
    }
    return session satisfies ComputerUseSession
  })
  h.call = async (name, _args, signal) => {
    const answer = await h.ask!(RAW, ['Allow for this session', 'Deny'], signal)
    const content: CallResult['content'] = [{ type: 'text', text: `asked:${answer}:${name}` }]
    if (answer === 0) content.push({ type: 'image', mimeType: 'image/png', data: PNG })
    return { content }
  }
})

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close().catch(() => {})))
  await Promise.allSettled([...controllers].map((controller) => controller.close()))
  controllers.clear()
  h.ask = undefined
  h.call = undefined
})

describe('ComputerUseController', () => {
  it('probes while disabled, refuses disabled and read-only bindings, and reuses one session per binding', async () => {
    const { controller, saved } = await setup(false)

    // status while disabled still probes, but binding is refused until enabled.
    expect(await controller.request({ op: 'status' })).toMatchObject({ enabled: false, installed: true, accessibility: true })
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(await controller.bind(turnFor().turn, 'Codex', vi.fn())).toBeUndefined()

    await controller.request({ op: 'enable', enabled: true })
    expect(saved).toEqual([true])
    expect(await controller.bind(turnFor('read-only').turn, 'Codex', vi.fn())).toBeUndefined()

    const a = await bindOrFail(controller)
    try {
      const first = call(a.client)
      await decidePending(controller)
      expect(failed(await first)).toBe(false)
      const second = call(a.client, 'Second call')
      await decidePending(controller)
      expect(failed(await second)).toBe(false)
      expect(h.connect).toHaveBeenCalledTimes(1)
    } finally {
      await a.bound.dispose()
    }
  })

  it('does not skip the preflight when an enabled controller binds without any status call', async () => {
    const { controller } = await setup(true)
    // First probe fails: the preflight must run before any binding or provider session is created.
    h.probe.mockResolvedValueOnce({
      installed: true, accessibility: false, screenRecording: true, locked: false, version: '1.0',
    })
    expect(await controller.bind(turnFor().turn, 'Codex', vi.fn())).toBeUndefined()
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.connect).not.toHaveBeenCalled()

    // A successful preflight allows binding, and turning the feature off revokes the old provider.
    const a = await bindOrFail(controller)
    expect(h.probe).toHaveBeenCalledTimes(2)
    await controller.request({ op: 'enable', enabled: false })
    expect(failed(await call(a.client, 'After disable'))).toBe(true)
    await a.bound.dispose()
  })

  it('waits for approval, rejects bad ids and non-session choices, exposes preview and returns MCP images', async () => {
    const { controller } = await setup(true)
    const a = await bindOrFail(controller)
    try {
      const reply = call(a.client, 'Take a screenshot')
      const waiting = await waitState(controller, (s) => s.phase === 'waiting' && s.approval !== undefined)
      const approval = waiting.approval!
      // Before the decision, nothing runs; the UI gets the preview text and only a session-scoped choice.
      expect(waiting.phase).toBe('waiting')
      expect(approval.choices).toEqual(['本轮允许'])
      expect(approval.message).toContain('Notes')
      expect(approval.message).not.toContain(RAW)
      expect(approval.message).toContain('在本轮')

      await expect(controller.request({ op: 'decide', id: randomUUID(), choice: 0 })).rejects.toThrow()
      await expect(controller.request({ op: 'decide', id: approval.id, choice: 1 })).rejects.toThrow()
      expect((await controller.request({ op: 'status' })).approval?.id).toBe(approval.id)
      await controller.request({ op: 'decide', id: approval.id, choice: 0 })

      const response = (await reply) as { isError?: boolean; content: unknown[] }
      expect(response.isError).toBeUndefined()
      expect(response.content).toEqual([
        { type: 'text', text: 'asked:0:cua_run_code' },
        { type: 'image', mimeType: 'image/png', data: PNG },
      ])
      const state = await controller.request({ op: 'status' })
      expect(state.preview?.dataUrl).toBe(`data:image/png;base64,${PNG}`)
      expect(state.allowedApps).toEqual(['Notes'])
      expect(state.history.map((entry) => entry.label)).toEqual(['Take a screenshot'])
      expect(JSON.stringify(state)).not.toContain(CODE)
      expect(JSON.stringify(state)).not.toContain('secretCode')
      expect(JSON.stringify(state)).not.toContain(RAW)
    } finally {
      await a.bound.dispose()
    }
  })

  it('marks an isError call failed and reuses the session for a corrected call', async () => {
    const { controller } = await setup(true)
    const a = await bindOrFail(controller)
    const base = h.call!
    let n = 0
    h.call = async (name, args, signal) => {
      n += 1
      if (n === 1) return { content: [{ type: 'text', text: 'boom' }], isError: true }
      return base(name, args, signal)
    }
    try {
      const first = call(a.client, 'First try')
      expect(failed(await first)).toBe(true)
      const state = await waitState(controller, (s) => s.phase === 'ready')
      expect(state.history.map((e) => e.status)).toEqual(['failed'])
      expect(state.history.some((e) => e.status === 'running')).toBe(false)
      const second = call(a.client, 'Second try')
      await decidePending(controller)
      expect(failed(await second)).toBe(false)
      expect(h.connect).toHaveBeenCalledTimes(1)
      await a.bound.dispose()
      expect((await controller.request({ op: 'status' })).allowedApps).toEqual([])
    } finally {
      await a.bound.dispose()
    }
  })

  it('refuses a busy second session, keeps the owner on foreign dispose, and stops after its own dispose', async () => {
    const { controller } = await setup()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    const a = await bindOrFail(controller)
    const b = await bindOrFail(controller)
    h.call = async (name, _args, signal) => {
      const answer = await h.ask!(RAW, ['Allow for this session', 'Deny'], signal)
      calls += 1
      if (calls === 1) await gate
      const content: CallResult['content'] = [{ type: 'text', text: `asked:${answer}:${name}` }]
      if (answer === 0) content.push({ type: 'image', mimeType: 'image/png', data: PNG })
      return { content }
    }
    try {
      const first = call(a.client, 'Hold owner')
      await decidePending(controller)
      await tick()
      // A is inside its running provider call; B must be refused and never start a provider call.
      const intruder = (await call(b.client, 'Intruder')) as { isError?: boolean; content: Array<{ text: string }> }
      expect(intruder.isError).toBe(true)
      expect(intruder.content[0].text).toContain('占用')
      expect(calls).toBe(1)

      // Disposing B is not disposing the owner: the task remains A's.
      await b.bound.dispose()
      expect((await controller.request({ op: 'status' })).taskId).toBe(a.turn.task.id)
      release?.()
      expect(failed(await first)).toBe(false)
      const owned = await controller.request({ op: 'status' })
      expect(owned.preview?.dataUrl).toBe(`data:image/png;base64,${PNG}`)

      // B can no longer operate; A still can.
      expect(failed(await call(b.client, 'B after dispose'))).toBe(true)
      const next = call(a.client, 'Owner continues')
      await decidePending(controller)
      expect(failed(await next)).toBe(false)

      // Owner's own dispose ends operations but keeps the last screenshot until an explicit clear.
      await a.bound.dispose()
      expect(await call(a.client, 'After dispose')).toBeInstanceOf(Error)
      const finished = await controller.request({ op: 'status' })
      expect(finished.taskId).toBeUndefined()
      expect(finished.preview?.dataUrl).toBe(`data:image/png;base64,${PNG}`)
      expect((await controller.request({ op: 'clear' })).preview).toBeUndefined()
    } finally {
      release?.()
      await b.client.close().catch(() => {})
    }
  })

  it('persists remembered local grants by path, forgets them, and keeps cloud/denied out', async () => {
    const APP = { name: 'Notes', id: 'a'.repeat(64), path: '/Applications/Notes.app/Contents/MacOS/Notes' }
    const PERSIST = ['Allow for this session', 'Deny']
    const question = (path: string) => `BEST_CUA_APP_V1 ${JSON.stringify({ ...APP, path })}\nread, capture, and control Notes`
    const subjectId = createHash('sha256').update(JSON.stringify([APP.id, APP.path])).digest('hex')
    let grants: ComputerUseGrant[] = []
    let saves = 0
    const make = (remembered = grants, save = true) => {
      const controller = new ComputerUseController({
        userId: 1, enabled: true, valid: () => true, publish: vi.fn(), saveEnabled: vi.fn(),
        cloudEnabled: true, remembered: structuredClone(remembered),
        savePreferences: save ? (_cloud, next) => {
          grants = structuredClone(next)
          saves += 1
        } : () => { throw new Error('must not persist') },
      })
      controllers.add(controller)
      return controller
    }
    const run = async (controller: ComputerUseController, path = APP.path) => {
      h.call = async (name, _args, signal) => {
        const picked = await h.ask!(question(path), PERSIST, signal)
        if (picked === null) return { isError: true, content: [{ type: 'text', text: `denied:${name}` }] }
        return { content: [{ type: 'text', text: `asked:${picked ?? 'null'}:${name}` }] }
      }
      const bound = await bindOrFail(controller)
      return { bound: bound.bound, client: bound.client, reply: call(bound.client) }
    }
    const expected = { id: expect.any(String), source: 'local', kind: 'app', name: 'Notes', subjectId }
    // Choosing 1 ("始终允许") persists a grant that hides the raw path and id.
    const a = make()
    const first = await run(a)
    const waiting = await waitState(a, (s) => s.approval !== undefined)
    expect(waiting.approval!.choices).toEqual(['本轮允许', '始终允许'])
    await a.request({ op: 'decide', id: waiting.approval!.id, choice: 1 })
    expect(failed(await first.reply)).toBe(false)
    const state = await a.request({ op: 'status' })
    expect([state.remembered, grants]).toEqual([[expected], [expected]])
    expect(JSON.stringify(state) + JSON.stringify(grants)).not.toContain(APP.path)
    expect(JSON.stringify(state) + JSON.stringify(grants)).not.toContain(APP.id)
    expect(computerUseStateSchema.safeParse(state).success).toBe(true)
    await first.bound.dispose()
    // A new controller loads the saved list and auto-approves without a dialog.
    const b = make()
    const auto = await run(b)
    expect(failed(await auto.reply)).toBe(false)
    expect((await b.request({ op: 'status' })).approval).toBeUndefined()
    await auto.bound.dispose()
    // Another path with the same name asks again; choice 0 (本轮允许) never persists.
    const c = make()
    const other = await run(c, '/Applications/Copy.app/Contents/MacOS/Notes')
    await decidePending(c, 0)
    expect(failed(await other.reply)).toBe(false)
    expect(grants).toEqual([expected])
    await other.bound.dispose()
    // Forget removes it; the next identical request asks again, and denial persists nothing.
    const d = make()
    expect((await d.request({ op: 'forget', id: grants[0]!.id })).remembered).toEqual([])
    const before = saves
    const denied = await run(d)
    await decidePending(d, null)
    expect(failed(await denied.reply)).toBe(true)
    expect([grants, saves]).toEqual([[], before])
    // The same binding is denied again without any second approval dialog: the provider
    // session is still used, but the controller refuses immediately with the same denial.
    let calls = 0
    const providerCall = h.call!
    h.call = async (name, args, signal) => {
      calls += 1
      return providerCall(name, args, signal)
    }
    const approvalsBefore = saves
    const again = call(denied.client)
    // Poll while the retry settles; a regression that reopens the dialog fails on the
    // recorded approval instead of hanging (answered at once so nothing stalls).
    const approvals: string[] = []
    for (let i = 0; i < 30; i += 1) {
      await tick()
      const state = await d.request({ op: 'status' })
      if (state.approval !== undefined) {
        approvals.push(state.approval.id)
        await d.request({ op: 'decide', id: state.approval.id, choice: null })
        break
      }
      if (calls === 1 && approvals.length === 0 && i >= 3) break
    }
    expect(approvals).toEqual([])
    expect(failed(await again)).toBe(true)
    expect(calls).toBe(1)
    expect((await d.request({ op: 'status' })).approval).toBeUndefined()
    expect([grants, saves]).toEqual([[], approvalsBefore])
    await denied.bound.dispose()
    // The next binding still asks for approval and can be granted again.
    const e = make()
    const regrant = await run(e)
    const regrantWaiting = await waitState(e, (s) => s.approval !== undefined)
    expect(regrantWaiting.approval?.choices).toEqual(['本轮允许', '始终允许'])
    await e.request({ op: 'decide', id: regrantWaiting.approval!.id, choice: 1 })
    expect(failed(await regrant.reply)).toBe(false)
    expect((await e.request({ op: 'status' })).approval).toBeUndefined()
    expect(grants).toEqual([expected])
    await regrant.bound.dispose()
    // A cloud grant with the same subject does not satisfy a local request.
    const cloudGrant: ComputerUseGrant = { id: randomUUID(), source: 'cloud', kind: 'app', name: 'Notes', subjectId }
    const cloud = make([cloudGrant], false)
    const cloudRun = await run(cloud)
    const cloudWaiting = await waitState(cloud, (s) => s.approval !== undefined)
    expect(cloudWaiting.approval!.choices).toEqual(['本轮允许', '始终允许'])
    await cloud.request({ op: 'decide', id: cloudWaiting.approval!.id, choice: null })
    expect(failed(await cloudRun.reply)).toBe(true)
    await cloudRun.bound.dispose()
    expect(grants).toEqual([expected])
    expect((await cloud.request({ op: 'status' })).remembered).toEqual([cloudGrant])
  })

  it('cancels pending approvals on stop, disable and aborted turn so stale consent fails', async () => {
    const { controller } = await setup()
    const cases: Array<{
      name: string
      cancel: (a: Bound) => Promise<void>
      check: (state: ComputerUseState) => void
    }> = [
      {
        name: 'stop',
        cancel: (a) => controller.request({ op: 'stop', taskId: a.turn.task.id }).then(() => {}),
        check: (state) => expect(state.phase).toBe('stopped'),
      },
      {
        name: 'disable',
        cancel: () => controller.request({ op: 'enable', enabled: false }).then(() => {}),
        check: (state) => expect(state.enabled).toBe(false),
      },
      {
        name: 'aborted turn',
        cancel: (a) => {
          a.turnAbort.abort()
          return Promise.resolve()
        },
        check: (state) => expect(state.approval).toBeUndefined(),
      },
    ]
    for (const item of cases) {
      if (!(await controller.request({ op: 'status' })).enabled) await controller.request({ op: 'enable', enabled: true })
      const a = await bindOrFail(controller, 'full-access', item.name === 'aborted turn')
      const reply = call(a.client, `Pending ${item.name}`)
      const waiting = await waitState(controller, (s) => s.approval !== undefined)
      const id = waiting.approval!.id
      await item.cancel(a)
      item.check(await waitState(controller, (s) => s.approval === undefined))
      // The old consent id is stale, the pending call fails, and nothing can be re-approved.
      await expect(controller.request({ op: 'decide', id, choice: 0 })).rejects.toThrow()
      expect(failed(await reply)).toBe(true)
      await a.client.close().catch(() => {})
    }
  })
})
