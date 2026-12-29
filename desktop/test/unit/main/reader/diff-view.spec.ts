import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { openDiffView, type DiffAccess, type DiffSave } from '../../../../src/main/reader/diff-view'
import { createDiffSession, type DiffSession } from '../../../../src/main/reader/projection'
import { deferred } from '../../../../src/main/reader/transport'

class Port extends EventEmitter {
  sent: unknown[] = []
  close = vi.fn()
  start = vi.fn()
  postMessage(data: unknown) {
    this.sent.push(data)
  }
  send(data: unknown) {
    this.emit('message', { data, ports: [] })
  }
}
vi.mock('electron', () => ({
  MessageChannelMain: class {
    port1 = new Port()
    port2 = { peer: this.port1, close: vi.fn() }
  },
}))

async function setup() {
  const login = new AbortController(),
    opening = new AbortController()
  const grants = new Map<DiffSession, { action: string; current: () => boolean }>()
  const proofs: Promise<{ state: string }>[] = []
  const projection = createDiffSession(
    { fileBytes: 8192, inputBytes: 8192, ttlMs: 1000, cleanupMs: 500 },
    {
      signal: login.signal,
      current: () => !login.signal.aborted,
      permits(session, action) {
        const grant = grants.get(session)
        return grant?.action === action && grant.current()
      },
    },
  )
  const pair = Object.freeze([Buffer.alloc(0), Buffer.from('a'.repeat(4096) + '尾')] as const)
  expect(projection.policy.accepts(pair)).toBe(true)
  const receipt = projection.policy.project(
    { changed: true, spans: [{ leftStart: 0, leftEnd: 0, rightStart: 0, rightEnd: pair[1].length }] },
    pair,
  )
  pair[1].fill(0)
  const diff = await projection.commit(receipt, { state: 'closed' }, new AbortController().signal)
  const port = () => frame.postMessage.mock.calls[0][2][0].peer
  const frame = {
    origin: 'https://best.invalid',
    url: 'https://best.invalid/#/chat',
    detached: false,
    parent: null as object | null,
    isDestroyed: () => false,
    postMessage: vi.fn((_topic: string, _data: unknown, _ports: { peer: Port }[]) => {}),
  }
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  })
  const owner = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
  }) as unknown as Electron.BrowserWindow
  const back = vi.fn()
  const access: DiffAccess = {
    signal: login.signal,
    current: () => !login.signal.aborted,
    diff,
    register(session, action, current, proof) {
      if (!current()) return
      grants.set(session, { action, current })
      proofs.push(proof)
      return () => {
        grants.delete(session)
      }
    },
  }
  function open(save: DiffSave | null = null) {
    return openDiffView(owner, access, opening.signal, save, back)
  }
  return { projection, open, grants, proofs, port, back, access, wc, frame, owner, login, opening }
}

it('registers before transfer, strips cursor data and rereads previous pages with the same verified session', async () => {
  const f = await setup()
  const read = vi.fn(f.access.diff.page)
  const access = { ...f.access, diff: Object.freeze({ page: read, save: f.access.diff.save }) }
  const view = openDiffView(f.owner, access, f.opening.signal, null, f.back)!
  expect(f.open()).toBeNull()
  expect(f.grants.size).toBe(1)
  expect(f.frame.postMessage.mock.calls[0].slice(0, 2)).toEqual(['best:document-diff', null])
  const port = f.port()
  for (const op of ['first', 'next', 'previous']) {
    port.send(op)
    await tick()
  }
  expect(read.mock.calls.map((c) => !!c[1])).toEqual([false, true, false])
  expect(new Set(read.mock.calls.map((c) => c[0])).size).toBe(1)
  expect(port.sent[0]).toEqual(port.sent[2])
  expect(Object.keys(port.sent[0] as object).sort()).toEqual(['hasNext', 'header', 'rows'])
  expect(port.sent[1]).toMatchObject({ hasNext: false, rows: [{ line: 1, continued: true, text: '尾' }] })
  port.send('save')
  await tick()
  expect(port.sent.at(-1)).toBe('refused')
  port.send('back')
  expect(f.back).toHaveBeenCalledOnce()
  expect(await view.closed).toEqual({ state: 'closed' })
  expect(f.grants.size).toBe(0)
  expect(f.open()).toBeNull()
  port.send('first')
  expect(read).toHaveBeenCalledTimes(3)
  await f.projection.close()
})

it.each(['origin', 'frame', 'login', 'generation', 'registration', 'other document', 'login route'])(
  'refuses %s before issuing a port',
  async (reason) => {
    const f = await setup()
    if (reason === 'origin') f.frame.origin = 'https://plugin.invalid'
    if (reason === 'frame') f.frame.parent = {}
    if (reason === 'other document') f.frame.url = 'https://best.invalid/package'
    if (reason === 'login route') f.frame.url = 'https://best.invalid/#/login'
    if (reason === 'login') f.login.abort()
    if (reason === 'generation') f.opening.abort()
    if (reason === 'registration') Object.assign(f.access, { register: () => undefined })
    expect(f.open()).toBeNull()
    expect(f.frame.postMessage).not.toHaveBeenCalled()
    await f.projection.close()
  },
)

it.each(['owner', 'navigation', 'hash', 'replace', 'generation', 'back'])(
  'drops pending content on %s and waits for cleanup',
  async (reason) => {
    const f = await setup()
    const view = f.open()!
    const port = f.port()
    port.send('first')
    if (reason === 'owner') f.login.abort()
    if (reason === 'navigation') f.wc.emit('did-start-navigation')
    if (reason === 'hash') f.wc.emit('did-navigate-in-page')
    if (reason === 'replace') f.wc.mainFrame = { ...f.frame }
    if (reason === 'generation') f.opening.abort()
    if (reason === 'back') port.send('back')
    await tick()
    expect(port.sent).toEqual(reason === 'back' ? [] : ['expire'])
    expect(f.grants.size).toBe(0)
    if (reason !== 'back') port.send('cleared')
    expect(await view.closed).toEqual({ state: 'closed' })
    expect(f.back).toHaveBeenCalledTimes(Number(reason === 'back'))
    await f.projection.close()
  },
)

it.each(['previous', 'next', 'save', 'first twice', 'object'])(
  'rejects %s without a valid predecessor or command shape',
  async (reason) => {
    const f = await setup()
    const view = f.open()!
    const port = f.port()
    if (reason === 'first twice') port.send('first')
    port.send(reason === 'first twice' ? 'first' : reason === 'object' ? { op: 'save', approved: true } : reason)
    expect(port.sent).toEqual(['expire'])
    port.send('cleared')
    await view.closed
    expect(f.grants.size).toBe(0)
    await f.projection.close()
  },
)

it('does not treat a dropped display port as proof of cleanup', async () => {
  const f = await setup()
  const view = f.open()!
  f.port().emit('close')
  expect(await view.closed).toEqual({ state: 'blocked' })
  expect(f.grants.size).toBe(0)
  expect(openDiffView(f.owner, f.access, new AbortController().signal, null, f.back)).toBeNull()
  await f.projection.close()
})

it('uses a separate save grant and waits for release before acknowledging a return', async () => {
  const f = await setup()
  const release = deferred<{ state: 'closed' }>()
  const native = {
    select: async () => null,
    confirm: vi.fn(),
    stage: vi.fn(),
    write: vi.fn(),
    seal: vi.fn(),
    publish: vi.fn(),
    current: vi.fn(),
    release: vi.fn(() => release.promise),
  }
  const permission = new AbortController()
  const view = f.open({
    signal: permission.signal,
    originals: Object.freeze([Object.freeze({ device: 1n, inode: 1n }), Object.freeze({ device: 1n, inode: 2n })]),
    current: (r) => f.access.diff === r.result,
    claim: () => native,
    block: vi.fn(),
  })!
  const p = f.port()
  p.send('first')
  await tick()
  p.send('save')
  await tick()
  expect([...f.grants.values()].map((g) => g.action)).toEqual(['view', 'save'])
  const sessions = [...f.grants.keys()]
  expect(sessions[0]).not.toBe(sessions[1])
  expect(native.release).toHaveBeenCalledExactlyOnceWith('unchanged')
  permission.abort()
  expect(sessions[0].signal.aborted).toBe(false)
  expect(sessions[1].signal.aborted).toBe(true)
  p.send('back')
  expect(sessions.every((s) => s.signal.aborted)).toBe(true)
  expect(f.back).not.toHaveBeenCalled()
  release.resolve({ state: 'closed' })
  expect(await view.closed).toEqual({ state: 'closed' })
  expect(await Promise.all(f.proofs)).toEqual([{ state: 'closed' }, { state: 'closed' }])
  expect(f.back).toHaveBeenCalledOnce()
  expect(p.sent).toHaveLength(1)
  await f.projection.close()
})
