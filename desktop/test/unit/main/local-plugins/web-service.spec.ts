import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Server } from 'node:http'
import { createServer, createConnection, type AddressInfo } from 'node:net'
import { validatePluginPackage } from '@best/contracts'
import { inspectLocalReader } from '../../../../src/main/local-plugins/manifest'
import { afterEach, expect, it, vi } from 'vitest'
import { blocked, closed } from '../../../../src/main/local-plugins/task-result'
import {
  createWebServices,
  type WebContext,
  type WebLaunch,
  type WebPlatform,
  type WebView,
} from '../../../../src/main/local-plugins/web-service'
import { deferred } from '../../../../src/main/reader/transport'

const supported = process.platform === 'darwin' && process.arch === 'arm64'
const mac = it.runIf(supported)
const html = (name: string) => '<!doctype html><meta charset="utf-8"><title>Sample</title><main>' + name + '</main>'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

// Only this test owns the fixed, unsigned sample. No executable input,
// environment, path, endpoint or approval is supplied by a page.
const sample = String.raw`
const [name, mode] = process.argv.slice(1)
const html = '<!doctype html><meta charset="utf-8"><title>Sample</title><main>' + (mode === 'wrong-page' ? 'Other' : name) + '</main>'
let line = ''
process.stdin.on('data', (bytes) => {
  line += bytes
  if (!line.includes('\n')) return
  const [protocol,id,nonce,method,path] = JSON.parse(line)
  if (mode === 'crash' || protocol !== 'Best.web.v1' || method !== 'GET' || path !== '/') process.exit(1)
  const frame = [protocol,mode === 'wrong-id' ? 'old' : id,mode === 'wrong-nonce' ? 'other' : nonce,200,'text/html',html]
  const answer = JSON.stringify(frame) + '\n'
  if (mode === 'late') {
    process.on('SIGTERM', () => {})
    setInterval(() => {},1000)
    setTimeout(() => process.stdout.write(answer),2100)
  } else if (mode === 'oversized') process.stdout.write('x'.repeat(8193))
  else if (mode === 'extra') process.stdout.write(answer+answer)
  else if (mode === 'self-ready') process.stdout.write('READY\n')
  else process.stdout.write(answer)
})
`
const cleanup = new Set<() => Promise<unknown>>()
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([...cleanup].map((close) => close()))
  cleanup.clear()
})

function workspace() {
  const login = new AbortController()
  const owner = Object.freeze({
    userId: 1,
    realm: sha('realm'),
    loginScope: sha('login'),
    deviceScope: sha('device'),
    signal: login.signal,
  })
  const registry = new Map<WebContext, { view: WebView; grant: WebLaunch }>()
  const platform: WebPlatform = {
    current: (ctx) => registry.has(ctx),
    claim: vi.fn((ctx, candidate) => {
      const record = registry.get(ctx)
      return record && record.view === candidate ? record.grant : null
    }),
  }
  const services = createWebServices(owner, platform)
  cleanup.add(services.close)

  function install(name: 'Alpha' | 'Beta' = 'Alpha', mode = 'ok', scope = Object.freeze({})) {
    const installation = new AbortController()
    const permission = new AbortController()
    const panel = new AbortController()
    const view = Object.freeze({ signal: panel.signal })
    const context: WebContext = Object.freeze({
      owner,
      scope,
      signal: installation.signal,
      item: Object.freeze({
        kind: 'local-web',
        pluginId: name.toLowerCase(),
        packageVersion: '1.0.0',
        name,
        sidebar: false,
        bundleDigest: sha(name),
        sourceId: 'approved',
        programId: 'app',
        programVersion: '1.0.0',
        policyRevision: '1',
        programDigest: sha(sample),
        localId: 'local:' + randomUUID(),
        localRevisionId: 'revision:' + randomUUID(),
        version: 2,
        grantEpoch: 1,
        enabled: true,
        state: 'ready',
      }),
    })
    let child: ChildProcessWithoutNullStreams | undefined
    const exited = deferred<void>()
    let accepted = false
    const approve = vi.fn(async () => true)
    const launch = vi.fn(() => {
      child = spawn(process.execPath, ['-e', sample, name, mode], { env: {}, shell: false, stdio: 'pipe' })
      child.once('close', () => exited.resolve())
      return child
    })
    const release = vi.fn(async () => {
      if (child) {
        if (!accepted && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await exited.promise
      }
      return mode === 'unproved' ? blocked : closed
    })
    const current = vi.fn(() => !permission.signal.aborted)
    const grant: WebLaunch = Object.freeze({
      signal: permission.signal,
      pageSha256: sha(html(name)),
      approve,
      launch,
      current,
      accepts: (candidate: ChildProcessWithoutNullStreams) => {
        if (accepted || mode === 'untrusted' || child !== candidate) return false
        accepted = true
        return true
      },
      release,
    })
    registry.set(context, { view, grant })
    return {
      context,
      view,
      installation,
      panel,
      permission,
      current,
      approve,
      launch,
      release,
      child: () => child!,
      open: () => services.open(context, view),
      stop: () => services.stop(context),
    }
  }
  return { services, owner, login, install, registry, platform }
}

it('keeps the existing service declaration outside static install, SDK and reader execution', async () => {
  const declaration = {
    schemaVersion: 1,
    id: 'web-sample',
    name: 'Sample',
    packageVersion: '1.0.0',
    views: [
      {
        id: 'local',
        surface: 'workspace',
        kind: 'page',
        source: { type: 'service', service: 'app', path: '/' },
        requiresService: 'app',
      },
    ],
    services: [{ id: 'app', kind: 'web', target: 'darwin-arm64', entry: 'services/app' }],
    permissions: ['services.start', 'pages.open'].map((action) => ({ view: 'local', action, target: 'app' })),
  }
  const files = [{ kind: 'file' as const, path: 'plugin.json', bytes: Buffer.from(JSON.stringify(declaration)) }]
  const preview = await validatePluginPackage(files)
  expect(preview.installable).toBe(false)
  expect(preview.entries).toEqual([])
  expect(preview.unsupported).toContain('service')
  expect(preview.sdk).toBeUndefined()
  await expect(inspectLocalReader(files)).rejects.toThrow()
})

it('denies missing production authority, reader grants, wrong identity, stale records and caller targets', async () => {
  const w = workspace()
  const f = w.install()
  const absent = createWebServices(w.owner, null)
  expect(await absent.open(f.context, f.view)).toBeNull()
  await absent.close()
  const reader = Object.freeze({ ...f.context, item: Object.freeze({ ...f.context.item, kind: 'local-reader' }) })
  expect(await w.services.open(reader as unknown as WebContext, f.view)).toBeNull()
  for (const patch of [
    { owner: Object.freeze({ ...w.owner }) },
    { signal: new AbortController().signal },
    { path: '/tmp/app' },
    { item: Object.freeze({ ...f.context.item, version: 1 }) },
  ]) {
    expect(await w.services.open(Object.freeze({ ...f.context, ...patch }), f.view)).toBeNull()
  }
  for (const extra of [
    { url: 'https://other.invalid' },
    { port: 80 },
    { program: 'test' },
    { entry: 'services/reader' },
  ])
    expect(await w.services.open(f.context, Object.freeze({ ...f.view, ...extra }))).toBeNull()
  expect(w.platform.claim).not.toHaveBeenCalled()
  expect(f.launch).not.toHaveBeenCalled()
  if (!supported) expect(await f.open()).toBeNull()
})

mac('coalesces only the exact view, serves distinct processes once and isolates shutdown', async () => {
  const w = workspace()
  const a = w.install()
  const b = w.install('Beta')
  const pending = a.open()
  expect(a.open()).toBe(pending)
  expect(await w.services.open(a.context, b.view)).toBeNull()
  const [first, second] = await Promise.all([pending, b.open()])
  expect(first?.current()).toBe(true)
  expect(second?.current()).toBe(true)
  expect(a.child()).not.toBe(b.child())
  expect(a.approve).toHaveBeenCalledTimes(1)
  expect(a.launch).toHaveBeenCalledTimes(1)
  expect(a.open()).toBe(pending)
  expect(first!.take(b.view)).toBeNull()
  const page = first!.take(a.view)!
  expect(new TextDecoder().decode(page.bytes)).toBe(html('Alpha'))
  expect(page.policy).toContain("default-src 'none'")
  expect(first!.take(a.view)).toBeNull()
  expect(await w.services.stop(Object.freeze({ ...a.context }))).toEqual(blocked)
  expect(first!.current()).toBe(true)
  a.panel.abort()
  expect(first!.signal.aborted).toBe(true)
  expect(await first!.close()).toEqual(closed)
  expect(a.child().exitCode).toBe(0)
  expect(w.services.idle(a.context.scope)).toBe(true)
  expect(new TextDecoder().decode(second!.take(b.view)!.bytes)).toBe(html('Beta'))
  expect(await w.services.close()).toEqual(closed)
  expect(second!.signal.aborted).toBe(true)
  expect(b.child().exitCode).toBe(0)
  expect(a.release).toHaveBeenCalledTimes(1)
  expect(b.release).toHaveBeenCalledTimes(1)
})

mac('requires a current one-shot claim and approval before even binding a socket', async () => {
  const w = workspace()
  const listen = vi.spyOn(Server.prototype, 'listen')
  const denied = w.install()
  denied.approve.mockResolvedValue(false)
  expect(await denied.open()).toBeNull()
  expect(await denied.open()).toBeNull()
  expect(denied.approve).toHaveBeenCalledTimes(1)
  expect(denied.launch).not.toHaveBeenCalled()
  const cancelled = w.install()
  const decision = deferred<boolean>()
  cancelled.approve.mockReturnValue(decision.promise)
  const pending = cancelled.open()
  cancelled.installation.abort()
  expect(await pending).toBeNull()
  decision.resolve(true)
  await Promise.resolve()
  expect(cancelled.launch).not.toHaveBeenCalled()
  const stale = w.install()
  stale.approve.mockImplementation(async () => {
    w.registry.delete(stale.context)
    return true
  })
  expect(await stale.open()).toBeNull()
  expect(stale.launch).not.toHaveBeenCalled()
  expect(listen).not.toHaveBeenCalled()
})

mac('rejects missing gesture and a grant lost during launch, with no bytes written', async () => {
  const w = workspace()
  const f = w.install()
  expect(await w.services.open(f.context, Object.freeze({ signal: new AbortController().signal }))).toBeNull()
  expect(f.approve).not.toHaveBeenCalled()
  const start = f.launch.getMockImplementation()!
  f.launch.mockImplementation(() => {
    const child = start()
    vi.spyOn(child.stdin, 'write')
    f.permission.abort()
    return child
  })
  expect(await f.open()).toBeNull()
  expect(f.child().stdin.write).not.toHaveBeenCalled()
  expect(f.release).toHaveBeenCalledTimes(1)
  expect(w.services.idle(f.context.scope)).toBe(true)
})

mac('does not close, use or replace a different listener on bind conflict', async () => {
  const original = createServer((socket) => socket.end('untouched'))
  original.listen(0, '127.0.0.1')
  await once(original, 'listening')
  const { port } = original.address() as AddressInfo
  try {
    const listen = Server.prototype.listen
    vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
      return listen.call(this, { host: '127.0.0.1', port, exclusive: true })
    })
    const f = workspace().install()
    expect(await f.open()).toBeNull()
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledTimes(1)
    const client = createConnection({ host: '127.0.0.1', port })
    expect((await once(client, 'data'))[0].toString()).toBe('untouched')
    await once(client, 'close')
  } finally {
    original.close()
    await once(original, 'close')
  }
})

mac.each(['installation', 'permission', 'login', 'panel', 'close'] as const)(
  'withdraws the page and observes actual exit on %s',
  async (reason) => {
    const w = workspace()
    const f = w.install()
    const page = (await f.open())!
    if (reason === 'close') void w.services.close()
    else if (reason === 'login') w.login.abort()
    else f[reason].abort()
    expect(page.signal.aborted).toBe(true)
    expect(page.take(f.view)).toBeNull()
    expect(await f.stop()).toEqual(closed)
    expect(f.child().exitCode).toBe(0)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(await f.open()).toBeNull()
  },
)

mac.each(['untrusted', 'wrong-id', 'wrong-nonce', 'self-ready', 'wrong-page', 'oversized', 'extra', 'crash'])(
  'rejects %s and releases the instance',
  async (mode) => {
    const w = workspace()
    const f = w.install('Alpha', mode)
    expect(await f.open()).toBeNull()
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.child().exitCode ?? f.child().signalCode).not.toBeNull()
    expect(w.services.idle(f.context.scope)).toBe(true)
  },
)

mac(
  'discards a real late reply after the ready deadline and escalates an unresponsive child',
  async () => {
    const w = workspace()
    const f = w.install('Alpha', 'late')
    const pending = f.open()
    await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1))
    const seen = vi.fn()
    f.child().stdout.on('data', seen)
    expect(await pending).toBeNull()
    expect(seen).toHaveBeenCalledTimes(1)
    expect(f.child().signalCode).toBe('SIGKILL')
    expect(w.services.idle(f.context.scope)).toBe(true)
    const next = w.install('Beta', 'ok', f.context.scope)
    const fresh = await next.open()
    expect(fresh?.current()).toBe(true)
    expect(await f.stop()).toEqual(blocked)
    expect(fresh?.current()).toBe(true)
    expect(next.approve).toHaveBeenCalledTimes(1)
  },
  8000,
)

mac('stops on unexpected exit and denies access after loss of platform trust', async () => {
  const w = workspace()
  const a = w.install()
  const b = w.install('Beta')
  const [page, other] = await Promise.all([a.open(), b.open()])
  a.child().kill('SIGTERM')
  await vi.waitFor(() => expect(page?.signal.aborted).toBe(true))
  expect(await a.stop()).toEqual(closed)
  b.current.mockImplementationOnce(() => {
    throw new Error('unavailable')
  })
  expect(other?.take(b.view)).toBeNull()
  expect(other?.current()).toBe(false)
  await vi.waitFor(() => expect(other?.signal.aborted).toBe(true))
  expect(await b.stop()).toEqual(closed)
})

mac('does not free a scope on a missing release receipt, even after a late success', async () => {
  const w = workspace()
  const f = w.install()
  const proof = deferred<typeof closed>()
  f.approve.mockResolvedValue(false)
  f.release.mockReturnValue(proof.promise)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = f.open()
    await vi.advanceTimersByTimeAsync(3100)
    expect(await pending).toBeNull()
    expect(await f.stop()).toEqual(blocked)
    proof.resolve(closed)
    await Promise.resolve()
    expect(w.services.idle(f.context.scope)).toBe(false)
    expect(await w.services.close()).toEqual(blocked)
  } finally {
    vi.useRealTimers()
  }
})

mac('keeps uncertain cleanup fenced across a new login and never transfers the view', async () => {
  const w = workspace()
  const f = w.install('Alpha', 'unproved')
  const page = await f.open()
  expect(await page!.close()).toEqual(blocked)
  expect(f.child().exitCode).toBe(0)
  expect(await w.services.close()).toEqual(blocked)
  const next = workspace().install('Beta', 'ok', f.context.scope)
  expect(await next.open()).toBeNull()
  expect(next.approve).not.toHaveBeenCalled()
})
