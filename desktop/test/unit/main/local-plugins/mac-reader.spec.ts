import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReaderContext } from '../../../../src/main/local-plugins/installations'
import type { NativeAction } from '../../../../src/main/local-plugins/native'
import { openMacReader, type ReaderDistribution } from '../../../../src/main/local-plugins/mac-reader'
import { localOrigin } from '../../../../src/main/config'
import { deferred } from '../../../../src/main/reader/transport'

const doubles = vi.hoisted(() => ({
  prompt: vi.fn(),
  spawn: vi.fn(),
  verify: vi.fn(),
  inspector: {
    current: vi.fn(),
    idle: vi.fn(),
    check: vi.fn(),
    accept: vi.fn(),
    close: vi.fn(),
  },
}))
vi.mock('node:child_process', () => ({ spawn: doubles.spawn }))
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => '/Library/Best/Best.app/Contents/Resources/app.asar',
    hasSingleInstanceLock: () => true,
  },
  dialog: { showMessageBox: doubles.prompt },
}))
vi.mock('../../../../src/main/local-plugins/reader-release', async (original) => ({
  ...(await original<typeof import('../../../../src/main/local-plugins/reader-release')>()),
  distribution: (pins: ReaderDistribution) => ({ pins }),
  openInspector: () => doubles.inspector,
  verifyArchive: doubles.verify,
}))

beforeEach(() => {
  vi.stubGlobal(
    'process',
    Object.create(process, { type: { value: 'browser' }, arch: { value: 'arm64' }, platform: { value: 'darwin' } }),
  )
  doubles.inspector.current.mockReturnValue(true)
  doubles.inspector.idle.mockReturnValue(true)
  doubles.inspector.accept.mockReturnValue(true)
  doubles.prompt.mockResolvedValue({ response: 1 })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

async function setup(open = openMacReader) {
  const lifetime = new AbortController()
  const login = new AbortController()
  const view = new AbortController()
  const binding = Object.freeze({
    realm: 'a'.repeat(64),
    loginScope: 'b'.repeat(64),
    userId: 1,
    signal: lifetime.signal,
  })
  const device = 'c'.repeat(64)
  const pins = {
    programSha256: 'e'.repeat(64),
    sourceId: 'example',
    policyRevision: '1',
    packageVersion: '1.0.0',
  } as ReaderDistribution
  const frame = { parent: null, detached: false, isDestroyed: () => false, origin: localOrigin, url: localOrigin + '/' }
  const wc = { mainFrame: frame, isDestroyed: () => false, isLoadingMainFrame: () => false }
  const owner = { webContents: wc, isFocused: () => true, isVisible: () => true, isDestroyed: () => false }
  const action = { frame, owner, signal: view.signal } as unknown as NativeAction
  const definition = {
    name: 'local',
    pluginId: 'document-compare',
    packageVersion: pins.packageVersion,
    bundleDigest: 'f'.repeat(64),
    requestsResult: false,
    progress: false,
    sidebar: true,
  }
  const item = Object.freeze({
    ...definition,
    state: 'ready',
    enabled: true,
    programDigest: pins.programSha256,
    kind: 'local-reader',
    policyRevision: '1',
    sourceId: 'example',
    programId: 'com.best.desktop.reader',
    programVersion: '1.0.0',
  })
  const context = Object.freeze({
    item,
    signal: new AbortController().signal,
    scope: {},
    owner: Object.freeze({ ...binding, deviceScope: device, signal: login.signal }),
  }) as ReaderContext
  const host = open(binding, device, pins)!
  expect(openMacReader(binding, device, null)).toBeNull()
  doubles.verify.mockResolvedValue({ archive: '0'.repeat(64), definition, byteLength: 24 })
  const bytes = Buffer.from('sample')
  const pin = await host.custody.pin({ manifest: bytes, program: bytes, releaseProof: bytes, assets: [] }, login.signal)
  const image = Object.freeze({ ...pin!.image })
  const release = await host.verify(definition, image, login.signal)
  expect(release?.current()).toBe(true)
  const comparison = host.comparison(action, context)!
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 9,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  })
  const end = async () => {
    child.emit('exit', 0, null)
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy()
    child.emit('close', 0, null)
  }
  doubles.spawn.mockReturnValue(child)
  const finish = async () => {
    expect(await comparison.release()).toEqual({ state: 'closed' })
    expect(await host.custody.release(image.handle)).toBe('closed')
    expect(release?.current()).toBe(false)
    expect(await host.close()).toEqual({ state: 'closed' })
  }
  return { view, context, login, host, comparison, action, definition, image, child, end, finish }
}

it('binds the C6 frozen image by handle and cannot reissue verification to a clone or another login', async () => {
  const f = await setup()
  expect(await f.host.verify(f.definition, Object.freeze({ ...f.image }), f.login.signal)).toBeNull()
  expect(await f.host.verify(f.definition, f.image, new AbortController().signal)).toBeNull()
  expect(await f.host.verify({ ...f.definition, pluginId: 'other' }, f.image, f.login.signal)).toBeNull()
  expect(f.host.comparison(f.action, f.context)).toBeNull()
  expect(
    f.host.comparison(
      { ...f.action },
      Object.freeze({ ...f.context, owner: Object.freeze({ ...f.context.owner, userId: 2 }) }),
    ),
  ).toBeNull()
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(doubles.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it.each(['denied', 'lost', 'busy', 'replaced'])('never spawns for %s', async (reason) => {
  const f = await setup()
  if (reason === 'denied') doubles.prompt.mockResolvedValue({ response: 0 })
  if (reason === 'busy') doubles.inspector.idle.mockReturnValueOnce(false)
  if (reason === 'lost') f.view.abort()
  const yes = await f.comparison.approve(f.view.signal)
  expect(yes).toBe(reason === 'replaced')
  if (yes)
    doubles.inspector.check.mockImplementationOnce(() => {
      throw Error('stale')
    })
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(await f.comparison.approve(f.view.signal)).toBe(false)
  expect(doubles.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it('cancels an outstanding approval and cannot spend a late answer', async () => {
  const f = await setup()
  const late = deferred<{ response: number }>()
  doubles.prompt.mockReturnValue(late.promise)
  const approved = f.comparison.approve(f.view.signal)
  await Promise.resolve()
  const discarded = f.comparison.discard()
  late.resolve({ response: 1 })
  expect(await approved).toBe(false)
  expect(await discarded).toEqual({ state: 'closed' })
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(doubles.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it('spawns only the fixed sandbox image once and retains authority across page close and process cleanup', async () => {
  const f = await setup()
  expect(await f.comparison.approve(f.view.signal)).toBe(true)
  const instance = f.comparison.launch(f.image)
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(f.comparison.accepts({ ...instance })).toBe(false)
  expect(f.comparison.accepts(instance)).toBe(true)
  expect(f.comparison.accepts(instance)).toBe(false)
  const [command, args, options] = doubles.spawn.mock.calls[0]
  expect(command).toBe('/usr/bin/sandbox-exec')
  expect(createHash('sha256').update(args[3]).digest('hex')).toBe(
    'c0f4d374ca61b90505b5ac25a5c32b7450ae0d3a0af145899d9921c1a60930c6',
  )
  expect(args.at(-1)).toBe('/Library/Best/Best.app/Contents/Helpers/BestReader')
  expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
  expect(options.shell).toBe(false)
  expect(Object.keys(options.env)).toEqual(['LANG', '__CF_USER_TEXT_ENCODING', 'NODE_V8_COVERAGE'])
  f.view.abort()
  expect(instance.current()).toBe(true)
  await f.end()
  expect(await instance.cleanup()).toEqual({ state: 'closed' })
  expect(instance.current()).toBe(true)
  expect(f.child.kill).not.toHaveBeenCalled()
  expect(doubles.spawn).toHaveBeenCalledOnce()
  await f.finish()
})

it('reaps a mismatched actual child before returning discard proof', async () => {
  const f = await setup()
  doubles.inspector.accept.mockReturnValue(false)
  expect(await f.comparison.approve(f.view.signal)).toBe(true)
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(f.child.kill).toHaveBeenCalledWith('SIGKILL')
  const discarded = f.comparison.discard()
  await f.end()
  expect(await discarded).toEqual({ state: 'closed' })
  expect(f.child.kill).toHaveBeenCalledOnce()
  await f.finish()
})

it('checks the pending ticket again between approval and launch', async () => {
  const f = await setup()
  const pending = new AbortController()
  expect(await f.comparison.approve(pending.signal)).toBe(true)
  pending.abort()
  expect(() => f.comparison.launch(f.image)).toThrow()
  expect(doubles.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it('refuses an image swapped after approval, even with the same handle and fields', async () => {
  const f = await setup()
  expect(await f.comparison.approve(f.view.signal)).toBe(true)
  expect(() => f.comparison.launch(Object.freeze({ ...f.image }))).toThrow()
  expect(doubles.spawn).not.toHaveBeenCalled()
  await f.finish()
})

it('allows another claimed action from the same panel only after reclaim, with a fresh approval', async () => {
  const f = await setup()
  expect(await f.comparison.approve(f.view.signal)).toBe(true)
  expect(f.host.comparison(f.action, f.context)).toBeNull()
  await f.comparison.discard()
  const next = f.host.comparison(f.action, f.context)!
  expect(() => next.launch(f.image)).toThrow()
  doubles.prompt.mockResolvedValueOnce({ response: 0 })
  expect(await next.approve(f.view.signal)).toBe(false)
  expect(doubles.prompt).toHaveBeenCalledTimes(2)
  expect(doubles.spawn).not.toHaveBeenCalled()
  expect(await next.release()).toEqual({ state: 'closed' })
  await f.finish()
})

it('keeps an uncertain exit blocked even when a late close arrives', async () => {
  vi.resetModules()
  const isolated = await import('../../../../src/main/local-plugins/mac-reader')
  const f = await setup(isolated.openMacReader)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    expect(await f.comparison.approve(f.view.signal)).toBe(true)
    doubles.inspector.accept.mockReturnValue(false)
    expect(() => f.comparison.launch(f.image)).toThrow()
    const receipt = f.comparison.discard()
    await vi.advanceTimersByTimeAsync(201)
    expect(await receipt).toEqual({ state: 'blocked' })
    await f.end()
    expect(await f.comparison.release()).toEqual({ state: 'blocked' })
    expect(await f.host.close()).toEqual({ state: 'blocked' })
    expect(f.host.comparison({ ...f.action }, f.context)).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})
