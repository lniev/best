import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as turn } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openMacWeb, type WebDistribution, type WebApproval } from '../../../../src/main/local-plugins/mac-web'
import { bindWebRelease } from '../../../../src/main/local-plugins/web-install'
import { deferred } from '../../../../src/main/reader/transport'

const mock = vi.hoisted(() => ({
  spawn: vi.fn(),
  verify: vi.fn(),
  inspector: { current: vi.fn(), validate: vi.fn(), accept: vi.fn(), idle: vi.fn(), close: vi.fn() },
}))
vi.mock('node:child_process', () => ({ spawn: mock.spawn }))
vi.mock('../../../../src/main/local-plugins/web-release', () => ({
  webDistribution: (pins: WebDistribution) => ({ pins }),
  webExecutable: '/fixed/web',
  openWebInspector: () => mock.inspector,
  createWebInstallSource: vi.fn(),
  verifyWeb: mock.verify,
}))
const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const

beforeEach(() => {
  mock.inspector.current.mockReturnValue(true)
  mock.inspector.accept.mockReturnValue(true)
  mock.inspector.idle.mockReturnValue(true)
})
afterEach(() => {
  vi.resetAllMocks()
  vi.useRealTimers()
})

async function setup(open = openMacWeb) {
  const login = new AbortController(),
    view = new AbortController(),
    session = new AbortController()
  const binding = Object.freeze({ userId: 3, loginScope: 'a'.repeat(64), realm: 'b'.repeat(64), signal: login.signal })
  const owner = Object.freeze({ ...binding, deviceScope: 'c'.repeat(64), signal: session.signal })
  const policy = {
    sourceId: 'sample',
    programId: 'com.best.desktop.web-service',
    programVersion: '1.0.0',
    packageVersion: '1.0.0',
    policyRevision: '1',
    programSha256: 'd'.repeat(64),
    archiveSha256: 'e'.repeat(64),
    pageSha256: 'f'.repeat(64),
  } as WebDistribution
  const programs = open(binding, owner.deviceScope, policy)!
  const definition = {
    pluginId: 'local',
    name: 'Service',
    sidebar: true,
    packageVersion: '1.0.0',
    bundleDigest: '0'.repeat(64),
  }
  const item = Object.freeze({
    ...definition,
    kind: 'local-web' as const,
    state: 'ready' as const,
    enabled: true,
    grantEpoch: 2,
    version: 2,
    sourceId: policy.sourceId,
    programId: policy.programId,
    programVersion: policy.programVersion,
    programDigest: policy.programSha256,
    policyRevision: policy.policyRevision,
    localId: 'web',
    localRevisionId: 'revision',
  })
  const ctx = Object.freeze({ item, owner, scope: {}, signal: new AbortController().signal })
  mock.verify.mockResolvedValue({ archiveSha256: policy.archiveSha256, definition, byteLength: 2 })
  const pair = await programs.custody.pin(
    { assets: [], manifest: Buffer.from('{}'), program: Buffer.from('ab'), releaseProof: Buffer.alloc(64) },
    owner.signal,
  )
  const image = Object.freeze({ ...pair!.image })
  const proof = await programs.verify(definition, image, owner.signal)
  const access = Object.freeze({ image, pageSha256: policy.pageSha256 })
  const approval = {
    signal: view.signal,
    current: vi.fn(() => true),
    approve: vi.fn(async () => true),
    release: vi.fn(async () => closed),
  }
  const child = Object.assign(new EventEmitter(), {
    pid: 19,
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(() => true),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  mock.spawn.mockReturnValue(child)
  const end = () => {
    child.exitCode = 0
    child.emit('exit', 0, null)
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy()
    child.emit('close', 0, null)
  }
  async function finish() {
    expect(await programs.custody.release(image.handle)).toBe('closed')
    expect(proof!.current()).toBe(false)
    expect(await programs.close()).toEqual(closed)
  }
  return {
    login,
    session,
    view,
    binding,
    owner,
    policy,
    programs,
    ctx,
    approval,
    child,
    access,
    definition,
    proof,
    image,
    end,
    finish,
  }
}

it('issues only L19 Web releases for the original image and exact declared roles', async () => {
  const f = await setup()
  const proof = bindWebRelease(f.proof, f.image, f.policy.archiveSha256, () => true)!
  expect(proof.pageSha256).toBe(f.policy.pageSha256)
  expect(proof.current()).toBe(true)
  expect(proof.permits('local', 'pages.open', 'app')).toBe(true)
  expect(proof.permits('local', 'services.start', 'app')).toBe(true)
  expect(proof.permits('local', 'services.start', 'reader' as never)).toBe(false)
  expect(proof.permits('local', 'files.selectRead' as never, 'app')).toBe(false)
  expect(await f.programs.verify(f.definition, Object.freeze({ ...f.image }), f.owner.signal)).toBeNull()
  expect(await f.programs.verify(f.definition, f.image, f.login.signal)).toBeNull()
  expect(f.programs.claim(f.ctx, { ...f.access, pageSha256: '1'.repeat(64) }, f.approval)).toBeNull()
  expect(f.programs.claim(f.ctx, { ...f.access, image: { ...f.image } }, f.approval)).toBeNull()
  expect(
    f.programs.claim(
      Object.freeze({ ...f.ctx, owner: Object.freeze({ ...f.owner, userId: 4 }) }),
      f.access,
      f.approval,
    ),
  ).toBeNull()
  expect(
    f.programs.claim(
      Object.freeze({ ...f.ctx, item: Object.freeze({ ...f.ctx.item, programId: 'com.best.desktop.reader' }) }),
      f.access,
      f.approval,
    ),
  ).toBeNull()
  expect(mock.spawn).not.toHaveBeenCalled()
  f.session.abort()
  expect(proof.current()).toBe(false)
  expect(proof.permits('local', 'pages.open', 'app')).toBe(false)
  await f.finish()
})

it.each(['denied', 'expired', 'approval revoked', 'context lost', 'late decision', 'host changed'])(
  'does not launch on %s',
  async (mode) => {
    const f = await setup()
    const pending = new AbortController()
    if (mode === 'denied') f.approval.approve.mockResolvedValue(false)
    if (mode === 'late decision')
      f.approval.approve.mockImplementation(async () => {
        f.view.abort()
        return true
      })
    const grant = f.programs.claim(f.ctx, f.access, f.approval)!
    expect(Object.isFrozen(grant)).toBe(true)
    expect(() => grant.launch()).toThrow()
    const approved = await grant.approve(pending.signal)
    if (mode === 'expired') pending.abort()
    if (mode === 'approval revoked') f.approval.current.mockReturnValue(false)
    if (mode === 'context lost') f.session.abort()
    if (mode === 'host changed') mock.inspector.current.mockReturnValue(false)
    expect(approved).toBe(!['denied', 'late decision'].includes(mode))
    expect(await grant.approve(pending.signal)).toBe(false)
    expect(() => grant.launch()).toThrow()
    expect(await grant.release()).toEqual(closed)
    expect(mock.spawn).not.toHaveBeenCalled()
    expect(f.approval.release).toHaveBeenCalledOnce()
    expect(f.programs.claim(f.ctx, f.access, f.approval)).toBeNull()
    mock.inspector.current.mockReturnValue(true)
    await f.finish()
  },
)

it('waits for an outstanding prompt and cannot act on its late result', async () => {
  const f = await setup()
  const answer = deferred<boolean>()
  f.approval.approve.mockReturnValue(answer.promise)
  const grant = f.programs.claim(f.ctx, f.access, f.approval)!
  const approval = grant.approve(new AbortController().signal)
  await turn()
  const stop = grant.release()
  expect(grant.signal.aborted).toBe(true)
  answer.resolve(true)
  expect(await approval).toBe(false)
  expect(await stop).toEqual(closed)
  expect(mock.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it('transfers exactly once to L18 and never signals a transferred child', async () => {
  const f = await setup()
  const grant = f.programs.claim(f.ctx, f.access, f.approval)!
  expect(f.programs.claim(f.ctx, f.access, { ...f.approval })).toBeNull()
  expect(await grant.approve(new AbortController().signal)).toBe(true)
  const child = grant.launch()
  expect(() => grant.launch()).toThrow()
  expect(grant.accepts({ ...child } as typeof child)).toBe(false)
  expect(grant.accepts(child)).toBe(true)
  expect(grant.accepts(child)).toBe(false)
  expect(mock.inspector.accept).toHaveBeenCalledWith(f.child.pid)
  const [command, args, options] = mock.spawn.mock.calls[0]
  expect(command).toBe('/usr/bin/sandbox-exec')
  expect(args.at(-1)).toBe('/fixed/web')
  expect(options.shell).toBe(false)
  expect(options.cwd).toBe('/fixed')
  expect(Object.keys(options.env).sort()).toEqual(['LANG', 'NODE_V8_COVERAGE', '__CF_USER_TEXT_ENCODING'])
  const done = vi.fn()
  const cleanup = grant.release()
  expect(cleanup).toBe(grant.release())
  void cleanup.then(done)
  await turn()
  expect(done).not.toHaveBeenCalled()
  expect(f.child.kill).not.toHaveBeenCalled()
  f.end()
  expect(await cleanup).toEqual(closed)
  expect(f.child.kill).not.toHaveBeenCalled()
  expect(f.approval.release).toHaveBeenCalledOnce()
  await f.finish()
})

it.each(['bad child', 'unclaimed', 'reentrant revoke'])(
  'stops only the owned child before handoff on %s',
  async (mode) => {
    const f = await setup()
    const grant = f.programs.claim(f.ctx, f.access, f.approval)!
    expect(await grant.approve(new AbortController().signal)).toBe(true)
    if (mode === 'bad child') mock.inspector.accept.mockReturnValue(false)
    if (mode === 'reentrant revoke')
      mock.inspector.accept.mockImplementation(() => {
        void grant.release()
        return true
      })
    if (mode === 'unclaimed') grant.launch()
    else expect(() => grant.launch()).toThrow()
    const stop = grant.release()
    await turn()
    expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(f.child.kill).toHaveBeenCalledOnce()
    expect(f.child.stdin.readableLength).toBe(0)
    f.end()
    expect(await stop).toEqual(closed)
    await f.finish()
  },
)

it('preserves the fence on unknown cleanup despite a late owner receipt', async () => {
  vi.resetModules()
  const { openMacWeb: factory } = await import('../../../../src/main/local-plugins/mac-web')
  const f = await setup(factory)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const receipt = deferred<typeof closed>()
  const approval: WebApproval = { ...f.approval, release: () => receipt.promise }
  const grant = f.programs.claim(f.ctx, f.access, approval)!
  const stop = grant.release()
  await vi.advanceTimersByTimeAsync(2500)
  expect(await stop).toEqual(blocked)
  receipt.resolve(closed)
  expect(await f.programs.close()).toEqual(blocked)
  expect(factory(f.binding, f.owner.deviceScope, f.policy)).toBeNull()
})
