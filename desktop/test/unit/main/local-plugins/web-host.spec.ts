import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { parseCommand } from '../../../../src/main/local-plugins/channel'
import { createWebHost } from '../../../../src/main/local-plugins/web-host'
import type { NativeAction, NativeWeb } from '../../../../src/main/local-plugins/native'
import type { LocalSession } from '../../../../src/main/local-plugins/persistent'
import type { WebContext, WebLaunch } from '../../../../src/main/local-plugins/web-service'
import type { WebImage, WebRelease } from '../../../../src/main/local-plugins/web-install'
import { blocked, closed } from '../../../../src/main/local-plugins/task-result'
import { deferred } from '../../../../src/main/reader/transport'

vi.mock('electron', () => ({}))

it('accepts only row-scoped open and stop and a separate parameterless installation intent', () => {
  for (const action of ['openWeb', 'stopWeb']) {
    const row = { action, n: 1, row: 2 }
    expect(parseCommand(row, 1)).toEqual(row)
    for (const extra of [
      { url: 'https://test.invalid' },
      { port: 80 },
      { approved: true },
      { id: 1 },
      { row: 0 },
      { task: 1 },
    ]) {
      expect(parseCommand({ ...row, ...extra }, 1)).toBeUndefined()
    }
    expect(parseCommand(row, 2)).toBeUndefined()
  }
  expect(parseCommand({ action: 'installWeb', n: 1 }, 1)).toEqual({ action: 'installWeb', n: 1 })
  expect(parseCommand({ action: 'installWeb', n: 1, row: 1 }, 1)).toBeUndefined()
})

async function setup() {
  const pane = new AbortController(),
    login = new AbortController(),
    installed = new AbortController()
  const frame = { detached: false }
  const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: frame })
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: wc })
  const action = Object.freeze({ frame, owner, signal: pane.signal }) as unknown as NativeAction
  const hash = '1'.repeat(64)
  const item = Object.freeze({
    kind: 'local-web' as const,
    pluginId: 'app',
    name: 'Service',
    packageVersion: '1.0.0',
    bundleDigest: hash,
    sidebar: true,
    localId: 'local:1',
    localRevisionId: 'revision:1',
    version: 2,
    grantEpoch: 1,
    sourceId: 'source',
    programId: 'app',
    programVersion: '1.0.0',
    policyRevision: '1',
    programDigest: hash,
    enabled: true,
    state: 'ready' as const,
  })
  const context: WebContext = Object.freeze({
    item,
    scope: {},
    signal: installed.signal,
    owner: Object.freeze({
      userId: 1,
      realm: hash,
      loginScope: hash,
      deviceScope: hash,
      signal: login.signal,
    }),
  })
  const image: WebImage = Object.freeze({ handle: {}, entry: 'services/app', sha256: hash, byteLength: 1 })
  const permits = vi.fn<WebRelease['permits']>(() => true)
  const proof: WebRelease = Object.freeze({
    ...item,
    image,
    current: () => true,
    permits,
    archiveSha256: hash,
    pageSha256: hash,
  })
  const access = Object.freeze({ image, pageSha256: hash })
  const registry = {
    resolveWeb: (i: unknown) => (i === item ? context : undefined),
    webAccess: (c: unknown) => (c === context ? access : undefined),
  } as unknown as LocalSession
  const decision = deferred<boolean>()
  const issued = deferred<AbortSignal>()
  const launch = vi.fn<WebLaunch['launch']>(() => {
    throw new Error('unexpected launch')
  })
  const release = vi.fn(async () => closed as typeof closed | typeof blocked)
  const claim = vi.fn<NativeWeb['programs']['claim']>((ctx, original, approval) => {
    expect(ctx).toBe(context)
    expect(original).toBe(access)
    return Object.freeze({
      ...approval,
      pageSha256: hash,
      launch,
      accepts: () => false,
      async release() {
        await approval.release()
        return release()
      },
    })
  })
  const native: NativeWeb = {
    current: () => !login.signal.aborted,
    choose: async () => null,
    async approve(_action, _item, signal) {
      issued.resolve(signal)
      return decision.promise
    },
    programs: {
      claim,
      verify: async () => proof,
      custody: { pin: async () => null, release: async () => 'closed' },
      recover: async () => 'closed',
      close: async () => closed,
    },
  }
  const fence = vi.fn()
  const web = createWebHost(
    native,
    () => registry,
    () => !login.signal.aborted,
    fence,
  )
  await web.support.verify(item, image, login.signal)
  return { context, action, pane, item, web, decision, issued, permits, launch, release, claim, fence }
}

it.runIf(process.platform === 'darwin' && process.arch === 'arm64')(
  'coalesces a single approval and drains late denial when leaving the opening panel',
  async () => {
    const f = await setup()
    const first = f.web.open(f.action, f.item)
    expect(f.web.open(f.action, f.item)).toBe(first)
    const signal = await f.issued.promise
    expect(f.web.state(f.item)).toBe('opening')
    expect(f.web.support.idle(f.context.scope)).toBe(false)
    f.pane.abort()
    expect(signal.aborted).toBe(true)
    f.decision.resolve(true)
    expect(await first).toBe('denied')
    expect(f.claim).toHaveBeenCalledOnce()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledOnce()
    expect(await f.web.close()).toEqual(closed)
  },
)

it.runIf(process.platform === 'darwin' && process.arch === 'arm64').each(['services.start', 'pages.open'])(
  'rechecks %s independently after approval',
  async (capability) => {
    const f = await setup()
    const pending = f.web.open(f.action, f.item)
    await f.issued.promise
    f.permits.mockImplementation((_view, permission) => permission !== capability)
    f.decision.resolve(true)
    expect(await pending).toBe('denied')
    expect(f.launch).not.toHaveBeenCalled()
    expect(await f.web.close()).toEqual(closed)
  },
)

it.runIf(process.platform === 'darwin' && process.arch === 'arm64')(
  'does not stop from a stale view and blocks the writer on uncertain cleanup',
  async () => {
    const f = await setup()
    f.release.mockResolvedValue(blocked)
    const pending = f.web.open(f.action, f.item)
    await f.issued.promise
    const view = f.web.view(f.item)!
    expect(await f.web.stop(f.item, { ...view })).toBe('stale')
    expect(view.signal.aborted).toBe(false)
    const stop = f.web.stop(f.item, view)
    f.decision.resolve(false)
    expect(await stop).toBe('blocked')
    expect(await pending).toBe('blocked')
    expect(f.fence).toHaveBeenCalledOnce()
    expect(f.web.state(f.item)).toBe('blocked')
    expect(await f.web.close()).toEqual(blocked)
  },
)
