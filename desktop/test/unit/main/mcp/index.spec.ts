import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeTool, publishTool } from '@best/mcp-client'
import { discovery, publication } from './discovery.fixture'
import { CLOUD_TOOL_LIMITS, type McpInvocation } from '@best/contracts'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  enrollLocalMcp, startLocalMcp, type LocalEnrollmentMain, type LocalLease, type LocalMain, type LocalProfile, type LocalReview,
  type LocalSession, type LocalSetting, type LocalTurn,
} from '../../../../src/main/mcp'

const hooks = {waiting: () => {}, approved: async () => {}}
function dispatch(session: LocalSession, ...args: Parameters<LocalSession['invoke']>) {
  return session.invokeWithApproval(...args, hooks)
}

const { definitionHash } = publication
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
let resources = ''
let sha256 = '0'.repeat(64)
const sessions = new Set<LocalSession>()

function setup(mode = 'normal') {
  const exit = new AbortController()
  const revoked = new AbortController()
  const message = new AbortController()
  const lease: LocalLease = Object.freeze({
    userId: 1, sessionId: randomUUID(), deviceId: randomUUID(), windowId: 2, frameId: 0,
    leaseId: randomUUID(), generation: 1, expiresAt: Date.now() + 60_000, revoked: revoked.signal,
  })
  const turn: LocalTurn = Object.freeze({
    lease, assistantId: randomUUID(), conversationId: randomUUID(), destination: 'unit-test',
    expiresAt: lease.expiresAt, revoked: message.signal,
  })
  const binding = { connectionId: randomUUID(), serviceId: randomUUID(), revision: 1 }
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1'
  const request: McpInvocation = {
    ...binding, toolId, conversationId: turn.conversationId, assistantId: turn.assistantId,
    callId: randomUUID(), arguments: { m: 1.25 },
  }
  const profile: LocalProfile = {
    id: 'converter', binary: 'converter', sha256, argv: ['--stdio', mode],
    tools: [{ wireName: 'convert', definitionHash }],
  }
  const setting: LocalSetting = {
    userId: 1, deviceId: lease.deviceId, profileId: 'converter', bindings: [{ toolId, wireName: 'convert' }],
    directory: {
      protocolVersion: '2025-11-25',
      connection: {
        ...binding, transport: 'stdio', status: 'available', label: 'Local', hasCredential: false, enabled: true,
      },
      tools: { list: [{
        ...binding, id: toolId, transport: 'stdio', status: 'available', ...describeTool(publication), effect: 'read',
      }] },
    },
  }
  const reviews: LocalReview[] = []
  const main: LocalMain = {
    resources, profiles: [profile],
    current: () => lease,
    select: async () => setting,
    confirm: vi.fn(async () => true),
    authorize: candidate => candidate === turn,
    review: async (data, _signal, shown) => {
      shown()
      reviews.push(data)
      const { approvalId, callId, phase } = data.approval
      return { approvalId, callId, phase, decision: 'allow' }
    },
    canRelease: data => typeof data.result?.output.cm === 'number',
  }
  async function start() {
    const session = await startLocalMcp(main, exit.signal)
    sessions.add(session)
    return session
  }
  return { start, main, profile, setting, request, lease, turn, exit, revoked, message, reviews }
}

afterEach(async () => {
  await Promise.all([...sessions].map(session => session.close()))
  sessions.clear()
  if (resources) expect(readdirSync(resources).filter(item => item.startsWith('best-mcp-'))).toEqual([])
})

describe('Main-only local launch policy', () => {
  it('disables launch without an audited profile or all native controls', async () => {
    const { main, start } = setup()
    main.profiles = []
    await expect(start()).rejects.toMatchObject({ reason: 'unavailable', disabled: 'missing-controls' })
    expect(main.confirm).not.toHaveBeenCalled()
    const other = setup()
    Reflect.deleteProperty(other.main, 'canRelease')
    await expect(other.start()).rejects.toMatchObject({ disabled: 'missing-controls' })
    expect(other.main.confirm).not.toHaveBeenCalled()
  })

  it('requires a live immutable lease and a local selection before confirmation', async () => {
    for (const current of [null, { ...setup().lease }, Object.freeze({ ...setup().lease, windowId: 0 })]) {
      const { main, start } = setup()
      main.current = () => current
      await expect(start()).rejects.toMatchObject({ reason: 'denied' })
      expect(main.confirm).not.toHaveBeenCalled()
    }
    const { main, start } = setup()
    main.select = async () => null
    await expect(start()).rejects.toMatchObject({ reason: 'denied' })
    expect(main.confirm).not.toHaveBeenCalled()
  })

  it('rejects mismatched owner, device, directory, untrusted command fields or tool mapping', async () => {
    for (const bad of [
      { userId: 2 }, { deviceId: randomUUID() }, { profileId: 'missing' },
      { bindings: [] }, { command: 'blocked' }, { env: {} }, { argv: [] },
    ]) {
      const { main, setting, start } = setup()
      main.select = async () => ({ ...setting, ...bad })
      await expect(start()).rejects.toMatchObject({ reason: 'denied' })
      expect(main.confirm).not.toHaveBeenCalled()
    }
    const { main, setting, start } = setup()
    const unsafe = setup()
    unsafe.setting.directory.tools.list[0].description = '/synthetic/private'
    await expect(unsafe.start()).rejects.toMatchObject({ reason: 'denied' })
    expect(unsafe.main.confirm).not.toHaveBeenCalled()
    setting.directory.connection.hasCredential = true
    await expect(start()).rejects.toMatchObject({ reason: 'denied' })
    expect(main.confirm).not.toHaveBeenCalled()
  })

  it('rejects path traversal, shell syntax, duplicate profiles and invalid pins', async () => {
    for (const bad of [
      { binary: '../converter' }, { binary: '/bin/sh' }, { argv: ['--a', 'a;b'] },
      { argv: ['$(blocked)'] }, { sha256: 'bad' }, { tools: [] },
    ]) {
      const { main, profile, start } = setup()
      main.profiles = [{ ...profile, ...bad }]
      await expect(start()).rejects.toMatchObject({ reason: 'denied' })
      expect(main.confirm).not.toHaveBeenCalled()
    }
    const { main, profile, start } = setup()
    main.profiles = [profile, profile]
    await expect(start()).rejects.toMatchObject({ reason: 'denied' })
  })

  it('requires exact approval, never consumes a lease twice, and hides native exceptions', async () => {
    const { main, start } = setup()
    main.confirm = vi.fn(async () => false)
    await expect(start()).rejects.toMatchObject({ reason: 'denied' })
    await expect(start()).rejects.toMatchObject({ reason: 'denied' })
    expect(main.confirm).toHaveBeenCalledTimes(1)
    const other = setup()
    other.main.select = async () => { throw new Error('private synthetic error') }
    await expect(other.start()).rejects.toMatchObject({ message: 'unavailable' })
  })

  it('invalidates stale confirmation after a login switch and ignores late approval on exit', async () => {
    const a = setup()
    a.main.confirm = async () => {
      a.main.current = () => Object.freeze({ ...a.lease, userId: 2 })
      return true
    }
    await expect(a.start()).rejects.toMatchObject({ reason: 'unavailable' })
    const b = setup()
    let answer!: (ok: boolean) => void
    b.main.confirm = async () => new Promise<boolean>(resolve => {
      answer = resolve
      b.exit.abort()
    })
    await expect(b.start()).rejects.toMatchObject({ reason: 'cancelled' })
    answer(true)
  })
})

describe.runIf(process.platform === 'darwin')('restricted native stdio with the real MCP client', () => {
  beforeAll(() => {
    resources = mkdtempSync(join(realpathSync(tmpdir()), 'local-test-'))
    vi.stubEnv('TMPDIR', resources)
    vi.stubEnv('SYNTHETIC_SECRET', 'never-in-child')
    const binary = join(resources, 'converter')
    const source = fileURLToPath(new URL('./converter.c', import.meta.url))
    // Only an existing local compiler. Do not invoke an installer or a package runner.
    const compiler = [
      '/Library/Developer/CommandLineTools/usr/bin/clang',
      '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang',
    ].find(item => existsSync(item))
    if (!compiler) throw new Error('macOS tests require an existing Clang toolchain')
    const sdk = compiler.startsWith('/Library/')
      ? '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
      : '/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk'
    execFileSync(compiler, ['-isysroot', sdk, '-Wall', '-Wextra', '-Werror', source, '-o', binary], {
      env: { PATH: '/usr/bin:/bin', TMPDIR: resources, HOME: resources }, timeout: 10_000,
    })
    sha256 = digest(readFileSync(binary))
    symlinkSync(binary, join(resources, 'alias'))
    writeFileSync(join(resources, 'text'), 'not-a-binary', { mode: 0o700 })
  }, 15_000)

  afterAll(() => {
    vi.unstubAllEnvs()
    if (resources) rmSync(resources, { recursive: true, force: true })
    resources = ''
  })

  it('publishes only confirmed pins after live discovery, then binds the newly assigned IDs', async () => {
    const { main, turn, setting, request, exit } = setup()
    const enroll = vi.fn<LocalEnrollmentMain['enroll']>(async () => setting)
    const first: LocalEnrollmentMain = {
      ...main, enroll, confirm: async () => 'share-declaration-v1' as const,
      select: async lease => ({
        userId: lease.userId, deviceId: lease.deviceId, profileId: 'converter',
        protocolVersion: '2025-11-25', wireNames: ['convert'],
      }),
    }
    const session = await enrollLocalMcp(first, exit.signal)
    sessions.add(session)
    expect(enroll).toHaveBeenCalledOnce()
    expect(enroll.mock.calls[0][1]).toEqual({
      profileHash: expect.stringMatching(/^[0-9a-f]{64}$/), protocolVersion: '2025-11-25',
      tools: [publication], unsupported: [],
    })
    expect(await dispatch(session, turn, request, exit.signal)).toEqual({ callId: request.callId, output: { cm: 125 } })
  })

  it('never publishes an unexpected live definition or accepts a mismatched registration', async () => {
    for (const changed of [true, false]) {
      const { main, profile, setting, exit } = setup()
      const enroll = vi.fn<LocalEnrollmentMain['enroll']>(async () => ({ ...setting, userId: 5 }))
      const first: LocalEnrollmentMain = {
        ...main, enroll, confirm: async () => 'share-declaration-v1' as const,
        profiles: changed ? [{ ...profile, tools: [{ wireName: 'convert', definitionHash: '0'.repeat(64) }] }] : [profile],
        select: async lease => ({
          userId: lease.userId, deviceId: lease.deviceId, profileId: 'converter',
          protocolVersion: '2025-11-25', wireNames: ['convert'],
        }),
      }
      await expect(enrollLocalMcp(first, exit.signal)).rejects.toMatchObject({ reason: 'denied' })
      expect(enroll).toHaveBeenCalledTimes(changed ? 0 : 1)
    }
  })

  it('pins the file, its architecture, the definition and all arguments before discovery', async () => {
    for (const change of [
      { sha256: '0'.repeat(64) }, { binary: 'alias' }, { binary: 'text', sha256: digest('not-a-binary') },
      { tools: [{ wireName: 'convert', definitionHash: '0'.repeat(64) }] },
    ]) {
      const { start, main, profile } = setup()
      main.profiles = [{ ...profile, ...change }]
      await expect(start()).rejects.toThrow(/^(denied|unavailable)$/)
    }
  })

  it('confirms exact immutable data, discovers and releases only the reviewed structured conversion', async () => {
    const { main, setting, start, request, turn, reviews, profile } = setup()
    main.confirm = async (lease, chosen, pinned) => {
      expect(lease).toBe(turn.lease)
      expect(Object.isFrozen(pinned.argv)).toBe(true)
      expect(Object.isFrozen(chosen.directory.tools.list[0])).toBe(true)
      setting.directory.connection.revision++
      Object.assign(profile, { binary: 'changed' })
      return true
    }
    const session = await start()
    const pending = dispatch(session, turn, request, new AbortController().signal)
    request.arguments.m = 9
    expect(await pending).toEqual({ callId: request.callId, output: { cm: 125 } })
    expect(reviews.map(data => data.approval.phase)).toEqual(['invoke', 'release'])
    expect(reviews[0].result).toBeUndefined()
    expect(reviews[1].request.arguments).toEqual({ m: 1.25 })
    expect(Object.isFrozen(reviews[0].request.arguments)).toBe(true)
    expect(Object.isFrozen(reviews[1].result?.output)).toBe(true)
    expect(reviews[1].approval.approvalId).not.toBe(reviews[0].approval.approvalId)
    expect(JSON.stringify(session.directory)).not.toMatch(/converter|--stdio|sha256|wireName|definitionHash/)
    await expect(dispatch(session, turn, request, new AbortController().signal)).rejects.toMatchObject({ reason: 'denied' })
    expect(reviews).toHaveLength(2)
  })

  it('refuses unbound turns, injected fields, wrong routing, stale revisions and invalid input before review', async () => {
    const { start, turn, request, reviews } = setup()
    const session = await start()
    const signal = new AbortController().signal
    for (const change of [
      { connectionId: randomUUID() }, { revision: 2 }, { serviceId: randomUUID() }, { assistantId: randomUUID() },
      { conversationId: randomUUID() }, { command: 'blocked' }, { arguments: { m: 'bad' } },
    ]) {
      await expect(dispatch(session, turn, { ...request, ...change }, signal)).rejects.toThrow(/^(denied|invalid)$/)
    }
    await expect(dispatch(session, Object.freeze({ ...turn }), request, signal)).rejects.toMatchObject({ reason: 'denied' })
    await expect(dispatch(session, Object.freeze({ ...turn, lease: Object.freeze({ ...turn.lease }) }), request, signal))
      .rejects.toMatchObject({ reason: 'denied' })
    expect(reviews).toHaveLength(0)
  })

  it.each(['invoke', 'release', 'mismatch', 'policy'])('blocks %s rejection and never replays a spent call', async mode => {
    const { main, start, turn, request, reviews } = setup()
    const review = main.review
    if (mode === 'policy') main.canRelease = () => false
    main.review = async (data, signal, shown) => {
      const decision = await review(data, signal, shown)
      if (mode === 'mismatch') decision.approvalId = randomUUID()
      if (mode === decision.phase) decision.decision = 'deny'
      return decision
    }
    const session = await start()
    for (let i = 0; i < 2; i++) {
      await expect(dispatch(session, turn, request, new AbortController().signal)).rejects.toMatchObject({ reason: 'denied' })
    }
    expect(reviews).toHaveLength(mode === 'release' ? 2 : 1)
  })

  it('blocks path-shaped output before release even with a permissive review policy', async () => {
    const { main, profile, start, request, turn, reviews, exit } = setup('path')
    main.profiles = [{
      ...profile,
      tools: [{ wireName: 'convert', definitionHash: publishTool(discovery('string')).definitionHash }],
    }]
    main.canRelease = () => true
    const session = await start()
    await expect(dispatch(session, turn, request, exit.signal)).rejects.toMatchObject({ reason: 'denied' })
    expect(reviews).toHaveLength(1)
  })

  it('drops results revoked during release and stops on login replacement', async () => {
    const { main, start, request, turn, lease } = setup()
    const review = main.review
    main.review = async (data, signal, shown) => {
      if (data.result) main.current = () => Object.freeze({ ...lease, sessionId: randomUUID() })
      return review(data, signal, shown)
    }
    const session = await start()
    await expect(dispatch(session, turn, request, new AbortController().signal)).rejects.toMatchObject({ reason: 'unavailable' })
    expect(session.closed.aborted).toBe(true)
  })

  it('aborts the pending UI, ignores late decisions and refuses overlapping calls', async () => {
    const { main, start, turn, request, revoked } = setup()
    const session = await start()
    let pending!: AbortSignal
    main.review = async (_, signal) => {
      pending = signal
      return new Promise(() => {})
    }
    const run = dispatch(session, turn, request, new AbortController().signal)
    await expect(dispatch(session, turn, { ...request, callId: randomUUID() }, new AbortController().signal))
      .rejects.toMatchObject({ reason: 'unavailable' })
    revoked.abort()
    await expect(run).rejects.toMatchObject({ reason: 'cancelled' })
    expect(pending.aborted).toBe(true)
    expect(session.closed.aborted).toBe(true)
  })

  it('cancels an in-flight exchange, discards the late result and closes the client', async () => {
    const { start, turn, request, reviews } = setup('slow')
    const session = await start()
    const controller = new AbortController()
    const run = dispatch(session, turn, request, controller.signal)
    const timer = setTimeout(() => controller.abort(), 60)
    try {
      await expect(run).rejects.toMatchObject({ reason: 'cancelled' })
    } finally {
      clearTimeout(timer)
    }
    expect(reviews).toHaveLength(1)
    expect(session.closed.aborted).toBe(true)
  })

  it.each(['stderr', 'overflow', 'crash'])('stops on %s without leaking diagnostics', async mode => {
    const { start } = setup(mode)
    await expect(start()).rejects.toThrow(/^(cancelled|unavailable)$/)
  })

  it('invalidates a disconnected client instead of reconnecting', async () => {
    const { start, turn, request, reviews } = setup('exit')
    const session = await start()
    await expect(dispatch(session, turn, request, new AbortController().signal)).rejects.toThrow(/^(cancelled|unavailable)$/)
    expect(session.closed.aborted).toBe(true)
    expect(reviews).toHaveLength(1)
  })

  it('stops waiting on a turn deadline even when the native prompt does not respond', async () => {
    const { start, main, turn, request, exit } = setup()
    const session = await start()
    const short = Object.freeze({ ...turn, expiresAt: Date.now() + 60 })
    main.authorize = candidate => candidate === short
    main.review = async () => new Promise(() => {})
    await expect(dispatch(session, short, request, exit.signal)).rejects.toMatchObject({ reason: 'timeout' })
  })

  it('enforces the shared turn budget while preserving isolation across calls', async () => {
    const { start, turn, request, reviews, exit } = setup()
    const session = await start()
    for (let index = 0; index < CLOUD_TOOL_LIMITS.calls; index++) {
      const next = { ...request, callId: randomUUID(), arguments: { m: index } }
      expect(await dispatch(session, turn, next, exit.signal)).toEqual({ callId: next.callId, output: { cm: index * 100 } })
    }
    await expect(dispatch(session, turn, request, exit.signal)).rejects.toMatchObject({ reason: 'denied' })
    expect(reviews).toHaveLength(2 * CLOUD_TOOL_LIMITS.calls)
  })

  it('requires a displayed prompt and new handshake before dispatch', async () => {
    const { start, main, request, turn, exit } = setup()
    const session = await start()
    const approved = vi.fn(async () => {})
    const waiting = vi.fn()
    await expect(session.invoke(turn, request, exit.signal)).rejects.toMatchObject({ reason: 'unavailable' })
    const native = main.review
    main.review = (data, signal) => native(data, signal, () => {})
    await expect(session.invokeWithApproval(turn, request, exit.signal, { approved, waiting }))
      .rejects.toMatchObject({ reason: 'denied' })
    expect(approved).not.toHaveBeenCalled()
    expect(waiting).not.toHaveBeenCalled()
  })

  it('never advances after a late acknowledgement and dismisses the prompt on an early abort', async () => {
    const { start, request, turn, reviews } = setup()
    const session = await start()
    const controller = new AbortController()
    let resolve!: () => void
    const ack = new Promise<void>(done => { resolve = done })
    const approved = vi.fn(async () => {
      controller.abort()
      await ack
    })
    const waiting = vi.fn()
    await expect(session.invokeWithApproval(turn, request, controller.signal, { approved, waiting }))
      .rejects.toMatchObject({ reason: 'cancelled' })
    resolve()
    expect(waiting.mock.calls).toEqual([['invoke', true], ['invoke', false]])
    expect(approved).toHaveBeenCalledOnce()
    expect(reviews).toHaveLength(1)
  })

  it('forces an uncooperative process to exit and awaits cleanup exactly once', async () => {
    const { start, exit } = setup('stubborn')
    const session = await start()
    const before = Date.now()
    exit.abort()
    expect(session.closed.aborted).toBe(true)
    expect(session.close()).toBe(session.close())
    await session.close()
    expect(Date.now() - before).toBeLessThan(2000)
  })
})
