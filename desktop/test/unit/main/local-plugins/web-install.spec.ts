import { generateKeySync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validatePluginPackage, type PluginManifest } from '@best/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { digest, encodeSnapshot, type Snapshot } from '../../../../src/main/local-plugins/archive'
import {
  openLocalInstallations,
  type PersistentHost,
  type LocalSession,
} from '../../../../src/main/local-plugins/persistent'
import { inspectLocalWeb, type WebSupport, type WebRelease } from '../../../../src/main/local-plugins/web-install'
import { createWebServices, type WebContext } from '../../../../src/main/local-plugins/web-service'
import { createDeviceOpener, type DeviceProtection } from '../../../../src/main/local-plugins/device-writer'

const docs = readFileSync(new URL('../../../../../docs/design/plugins/services.md', import.meta.url), 'utf8')
const fragment = JSON.parse(docs.match(/\x60{3}json\n([\s\S]*?)\n\x60{3}/)![1])
function definition(): PluginManifest {
  return { schemaVersion: 1, id: 'service-page', name: '服务页', packageVersion: '1.0.0', ...structuredClone(fragment) }
}
function snapshot(version = '1.0.0', id = 'service-page'): Snapshot {
  const manifest = { ...definition(), id, packageVersion: version, entrypoints: { sidebar: { view: 'local' } } }
  return {
    manifest: Buffer.from(JSON.stringify(manifest)),
    program: Buffer.from('inert app ' + version),
    assets: [],
    releaseProof: Buffer.from('web-fixture'),
  }
}
function reader(id = 'reader', version = '1.0.0'): Snapshot {
  const source = readFileSync(new URL('../../../../../docs/design/plugins/manifest.md', import.meta.url), 'utf8')
  const manifest = JSON.parse(
    [...source.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/g)].find(
      (m) => JSON.parse(m[1]).id === 'document-compare',
    )![1],
  )
  return {
    manifest: Buffer.from(JSON.stringify({ ...manifest, id, packageVersion: version })),
    program: Buffer.from('inert reader'),
    assets: [{ entry: 'ui/index.html', bytes: Buffer.from('<p>status</p>') }],
    releaseProof: Buffer.from('reader-fixture'),
  }
}

describe('local web service declaration', () => {
  it('accepts the exact v1 service fragment with no static page, SDK or implied sidebar', async () => {
    const bytes = Buffer.from(JSON.stringify(definition()))
    const legacy = await validatePluginPackage([{ kind: 'file', path: 'plugin.json', bytes }])
    expect(legacy.installable).toBe(false)
    expect(legacy.sdk).toBeUndefined()
    const value = await inspectLocalWeb(bytes)
    expect(Object.isFrozen(value)).toBe(true)
    expect(value).toEqual({
      pluginId: 'service-page',
      packageVersion: '1.0.0',
      name: '服务页',
      sidebar: false,
      bundleDigest: legacy.digest,
    })
    expect((await inspectLocalWeb(snapshot().manifest)).sidebar).toBe(true)
  })
  const invalid: [string, (m: PluginManifest) => void][] = [
    [
      'wrong host',
      (m) => {
        m.minHostVersion = '100.0.0'
      },
    ],
    [
      'SDK',
      (m) => {
        m.sdkMajor = 1
      },
    ],
    [
      'reader image',
      (m) => {
        m.services![0].entry = 'services/reader'
      },
    ],
    [
      'wrong platform',
      (m) => {
        m.services![0].target = 'linux-x64'
      },
    ],
    [
      'unexpected path',
      (m) => {
        const v = m.views[0]
        if (v.kind === 'page') v.source.path = '/other'
      },
    ],
    [
      'address',
      (m) => {
        Object.assign(m.views[0], { address: 'localhost' })
      },
    ],
    [
      'port',
      (m) => {
        Object.assign(m.services![0], { port: 2000 })
      },
    ],
    [
      'start only',
      (m) => {
        m.permissions!.pop()
      },
    ],
    [
      'open only',
      (m) => {
        m.permissions!.shift()
      },
    ],
    [
      'file capability',
      (m) => {
        m.fileScopes = [{ id: 'pair', count: 2, mode: 'read', extensions: ['.txt'] }]
      },
    ],
    [
      'chat',
      (m) => {
        m.entrypoints = { chat: { panels: ['local'] } }
      },
    ],
    [
      'extra view',
      (m) => {
        m.views.push({ ...m.views[0], id: 'other' })
      },
    ],
    [
      'extra service',
      (m) => {
        m.services!.push({ ...m.services![0], id: 'other' })
      },
    ],
    [
      'bindings',
      (m) => {
        m.bindings = [{ id: 'site', kind: 'page', label: 'Site' }]
      },
    ],
    [
      'MCP',
      (m) => {
        m.mcp = [{ id: 'read', transport: 'remote', label: 'Read' }]
      },
    ],
    [
      'skills',
      (m) => {
        m.skills = [{ id: 'other', path: 'skills/other' }]
      },
    ],
  ]
  it.each(invalid)('refuses %s', async (_label, mutate) => {
    const m = definition()
    mutate(m)
    await expect(inspectLocalWeb(Buffer.from(JSON.stringify(m)))).rejects.toThrow()
  })
})

let root: string
let key: ReturnType<typeof generateKeySync>
const page = digest('<p>ok</p>')
function fixture(userId = 7) {
  const end = new AbortController()
  const owner = Object.freeze({
    userId,
    deviceScope: 'a'.repeat(64),
    realm: 'b'.repeat(64),
    loginScope: randomBytes(32).toString('hex'),
    signal: end.signal,
  })
  const readerPins = new Set<object>(),
    webPins = new Map<object, string>()
  const permissions = new Set(['services.start', 'pages.open'])
  const host: PersistentHost = {
    storage: { root, key, current: () => true },
    login: () => owner,
    recover: vi.fn(async () => 'closed' as const),
    idle: () => true,
    cleanup: vi.fn(async () => 'closed' as const),
    custody: {
      pin: vi.fn<PersistentHost['custody']['pin']>(async (input) => {
        const handle = Object.freeze({})
        readerPins.add(handle)
        return {
          image: { handle, entry: 'services/reader', sha256: digest(input.program), byteLength: input.program.length },
          digest: digest(encodeSnapshot(input)),
        }
      }),
      release: vi.fn<PersistentHost['custody']['release']>(async (handle) =>
        readerPins.delete(handle) ? 'closed' : 'blocked',
      ),
    },
    verify: vi.fn<PersistentHost['verify']>(async (def, image) => ({
      sourceId: 'reader',
      programId: 'reader',
      programVersion: '1',
      policyRevision: 'reader-v1',
      bundleDigest: def.bundleDigest,
      image,
      current: () => readerPins.has(image.handle),
    })),
  }
  const web: WebSupport = {
    idle: vi.fn(() => true),
    cleanup: vi.fn(async () => 'closed' as const),
    recover: vi.fn(async () => 'closed' as const),
    custody: {
      pin: vi.fn<WebSupport['custody']['pin']>(async (input) => {
        if (!Buffer.from(input.releaseProof).equals(Buffer.from('web-fixture'))) return null
        const handle = Object.freeze({})
        const hash = digest(encodeSnapshot(input))
        webPins.set(handle, hash)
        return {
          image: { handle, entry: 'services/app', sha256: digest(input.program), byteLength: input.program.length },
          digest: hash,
        }
      }),
      release: vi.fn<WebSupport['custody']['release']>(async (handle) =>
        webPins.delete(handle) ? 'closed' : 'blocked',
      ),
    },
    verify: vi.fn<WebSupport['verify']>(async (def, image) =>
      Object.freeze({
        kind: 'local-web',
        sourceId: 'web',
        programId: 'app',
        programVersion: '1',
        policyRevision: 'web-v1',
        image,
        pageSha256: page,
        bundleDigest: def.bundleDigest,
        archiveSha256: webPins.get(image.handle)!,
        current: () => webPins.has(image.handle),
        permits: (view, action, target) => view === 'local' && target === 'app' && permissions.has(action),
      } satisfies WebRelease),
    ),
  }
  const common = { login: host.login, storage: host.storage, recover: host.recover }
  return { host, web, common, webPins, readerPins, permissions, end, open: () => openLocalInstallations(host, web) }
}
async function enable(s: LocalSession, input = snapshot()) {
  const preview = await s.prepareWeb(input)
  expect(s.resolveWeb(preview.next)).toBeUndefined()
  const installed = await s.commit(preview)
  expect(installed.enabled).toBe(false)
  expect(s.resolveWeb(installed)).toBeUndefined()
  const item = (await s.change(installed, 'enable'))!
  const context: WebContext = s.resolveWeb(item)!
  expect(s.currentWeb(context)).toBe(true)
  return { context, item }
}

describe('local web installations', () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'web-install-')))
    key = generateKeySync('aes', { length: 256 })
    if (process.platform !== 'darwin' || process.arch !== 'arm64')
      vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' }, arch: { value: 'arm64' } }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(root, { recursive: true, force: true })
  })

  it('accepts a web-only host and hands an exact context to L18 without granting startup', async () => {
    const f = fixture()
    const s = await openLocalInstallations(f.common, f.web)
    const { context, item } = await enable(s)
    expect(context.owner.signal).toBe(vi.mocked(f.web.verify).mock.calls[0][2])
    expect(s.resolve(item)).toBeUndefined()
    expect(s.currentWeb(Object.freeze({ ...context }))).toBe(false)
    expect(s.webAccess(context)).toMatchObject({ pageSha256: page, image: { entry: 'services/app' } })
    expect(f.host.verify).not.toHaveBeenCalled()
    const launch = vi.fn(() => {
      throw new Error('unexpected process')
    })
    const release = vi.fn(async () => ({ state: 'closed' as const }))
    const approve = vi.fn(
      async (signal: AbortSignal) =>
        new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true })),
    )
    const services = createWebServices(context.owner, {
      current: s.currentWeb,
      claim: (ctx) =>
        Object.freeze({
          pageSha256: s.webAccess(ctx)!.pageSha256,
          signal: ctx.signal,
          current: () => s.currentWeb(ctx),
          approve,
          launch,
          accepts: () => false,
          release,
        }),
    })
    f.web.idle = services.idle
    f.web.cleanup = async (scope, _item, _reason, prior) => {
      expect(prior).toBe(context)
      expect(scope).toBe(context.scope)
      return prior ? (await services.stop(prior)).state : 'blocked'
    }
    expect(approve).not.toHaveBeenCalled()
    const open = services.open(context, Object.freeze({ signal: new AbortController().signal }))
    expect(approve).toHaveBeenCalledTimes(1)
    expect(services.idle(context.scope)).toBe(false)
    const upgrade = await s.prepareWeb(snapshot('2.0.0'))
    await expect(s.commit(upgrade)).rejects.toThrow()
    expect(s.currentWeb(context)).toBe(true)
    await s.change(item, 'revoke')
    expect(await open).toBeNull()
    expect(context.signal.aborted).toBe(true)
    expect(release).toHaveBeenCalledTimes(1)
    expect(launch).not.toHaveBeenCalled()
    expect(services.idle(context.scope)).toBe(true)
    await services.close()
    await s.close()
  })

  it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')(
    'reconciles web records through the original C16 device interface',
    async () => {
      const vault = new Map<string, string>()
      const protection: DeviceProtection = {
        async isAsyncEncryptionAvailable() {
          return true
        },
        async encryptStringAsync(value) {
          const ref = randomBytes(32)
          vault.set(ref.toString('hex'), value)
          return ref
        },
        async decryptStringAsync(ref) {
          const result = vault.get(ref.toString('hex'))
          if (!result) throw new Error()
          return { result, shouldReEncrypt: false }
        },
      }
      const opener = createDeviceOpener(
        { isReady: () => true, isPackaged: true, hasSingleInstanceLock: () => true, getPath: () => root },
        protection,
        { current: () => true },
      )!
      async function signedIn() {
        const f = fixture()
        const { realm, userId, loginScope, signal } = f.host.login()!
        const binding = Object.freeze({ realm, userId, loginScope, signal })
        const device = (await opener(binding))!
        const owner = Object.freeze({ ...binding, deviceScope: device.deviceScope })
        const session = await openLocalInstallations(
          { login: () => owner, storage: device.storage, recover: device.recover },
          f.web,
        )
        return {
          session,
          async close() {
            f.end.abort()
            await session.close()
            expect(await device.close()).toEqual({ state: 'closed' })
          },
        }
      }
      const first = await signedIn()
      const { context, item } = await enable(first.session)
      await first.close()
      const second = await signedIn()
      const [restored] = second.session.list()
      expect(restored).toMatchObject({
        kind: 'local-web',
        localId: item.localId,
        localRevisionId: item.localRevisionId,
      })
      expect(second.session.resolveWeb(restored)?.owner.deviceScope).toBe(context.owner.deviceScope)
      expect(second.session.currentWeb(context)).toBe(false)
      await second.close()
    },
  )

  it('rejects a new signed page hash for an existing revision, even with an unchanged program', async () => {
    const first = await fixture().open()
    await enable(first)
    await first.close()
    const next = fixture()
    const verify = next.web.verify
    next.web.verify = async (...args) => {
      const proof = await verify(...args)
      return proof && { ...proof, pageSha256: digest('<p>other</p>') }
    }
    await expect(next.open()).rejects.toThrow()
    expect(next.webPins.size).toBe(0)
  })

  it('does not commit after late revocation and cannot reuse the consent on a subsequent install', async () => {
    const f = fixture()
    const s = await f.open()
    const preview = await s.prepareWeb(snapshot())
    f.permissions.clear()
    await expect(s.commit(preview)).rejects.toThrow()
    f.permissions.add('services.start')
    f.permissions.add('pages.open')
    await expect(s.commit(preview)).rejects.toThrow()
    expect(s.list()).toEqual([])
    expect(f.webPins.size).toBe(0)
    await s.close()
  })

  it('invalidates the previous view on disable and requires a fresh grant generation', async () => {
    const f = fixture()
    const s = await f.open()
    const { item, context } = await enable(s)
    const second = await enable(s, snapshot('1.0.0', 'another-app'))
    const off = (await s.change(item, 'disable'))!
    expect(context.signal.aborted).toBe(true)
    expect(s.currentWeb(second.context)).toBe(true)
    expect(s.resolveWeb(off)).toBeUndefined()
    const on = (await s.change(off, 'enable'))!
    const current = s.resolveWeb(on)!
    expect(current).not.toBe(context)
    expect(current.scope).toBe(context.scope)
    expect(current.item.grantEpoch).toBeGreaterThan(context.item.grantEpoch)
    expect(s.currentWeb(context)).toBe(false)
    await s.close()
  })

  it('rejects incorrect role, extra resources and absent web verifier before any reader pin', async () => {
    const f = fixture()
    await expect(openLocalInstallations(f.common, null)).rejects.toThrow()
    const s = await openLocalInstallations(f.host)
    await expect(s.prepareWeb(snapshot())).rejects.toThrow()
    await expect(s.prepare(snapshot())).rejects.toThrow()
    expect(f.host.custody.pin).not.toHaveBeenCalled()
    await s.close()
    const mixed = await f.open()
    await expect(mixed.prepareWeb(reader())).rejects.toThrow()
    await expect(
      mixed.prepareWeb({ ...snapshot(), assets: [{ entry: 'ui/index.html', bytes: Buffer.from('<p>extra</p>') }] }),
    ).rejects.toThrow()
    expect(f.web.custody.pin).not.toHaveBeenCalled()
    await expect(mixed.prepareWeb({ ...snapshot(), releaseProof: reader().releaseProof })).rejects.toThrow()
    expect(f.web.verify).not.toHaveBeenCalled()
    await mixed.close()
  })

  it.each(['kind', 'archiveSha256', 'pageSha256', 'bundleDigest', 'image', 'permits'] as const)(
    'blocks a stale or mismatched %s proof and releases only its own pin',
    async (field) => {
      const f = fixture()
      const original = f.web.verify
      f.web.verify = async (...args) => {
        const proof = await original(...args)
        if (!proof) return null
        const bad = {
          ...proof,
          [field]:
            field === 'image'
              ? { ...proof.image }
              : field === 'kind'
                ? 'local-reader'
                : field === 'permits'
                  ? () => false
                  : field === 'pageSha256'
                    ? 'invalid'
                    : 'f'.repeat(64),
        }
        return bad
      }
      const s = await f.open()
      await expect(s.prepareWeb(snapshot())).rejects.toThrow()
      expect(f.webPins.size).toBe(0)
      expect(f.readerPins.size).toBe(0)
      expect(s.list()).toEqual([])
      await s.close()
    },
  )

  it('refuses a borrowed reader handle without claiming or releasing its custody', async () => {
    const f = fixture()
    const s = await f.open()
    const item = await s.commit(await s.prepare(reader()))
    const ctx = s.resolve((await s.change(item, 'enable'))!)!
    const original = s.image(ctx)!
    f.web.custody.pin = async (input) => ({
      digest: digest(encodeSnapshot(input)),
      image: {
        entry: 'services/app',
        sha256: digest(input.program),
        byteLength: input.program.byteLength,
        handle: original.handle,
      },
    })
    await expect(s.prepareWeb(snapshot())).rejects.toThrow()
    expect(f.web.verify).not.toHaveBeenCalled()
    expect(f.web.custody.release).not.toHaveBeenCalled()
    expect(f.host.custody.release).not.toHaveBeenCalled()
    expect(s.image(ctx)).toBe(original)
    await s.close()
    expect(f.host.custody.release).toHaveBeenCalledExactlyOnceWith(original.handle)
  })

  it('keeps reader capabilities, web state, scopes and cleanup disjoint across a restart', async () => {
    const f = fixture()
    const s = await f.open()
    const { context, item } = await enable(s)
    const oldReader = await s.commit(await s.prepare(reader()))
    const readerItem = (await s.change(oldReader, 'enable'))!
    const readerContext = s.resolve(readerItem)!
    expect(s.resolveWeb(readerItem)).toBeUndefined()
    expect(readerContext.scope).not.toBe(context.scope)
    expect(s.image(readerContext)?.entry).toBe('services/reader')
    const previousImage = s.webAccess(context)!.image
    expect(previousImage.entry).toBe('services/app')
    await expect(s.prepareWeb(snapshot('2.0.0', 'reader'))).rejects.toThrow()
    await expect(s.prepare(reader('service-page', '2.0.0'))).rejects.toThrow()
    expect(s.current(readerContext)).toBe(true)
    expect(s.currentWeb(context)).toBe(true)
    s.replacePins([item])
    await s.close()
    const next = fixture()
    const r = await next.open()
    const [current] = r.pins()
    const active = r.resolveWeb(current)!
    expect(current.localId).toBe(item.localId)
    expect(current.localRevisionId).toBe(item.localRevisionId)
    expect(active.scope).toBe(context.scope)
    expect(r.currentWeb(context)).toBe(false)
    expect(r.webAccess(active)!.image.handle).not.toBe(previousImage.handle)
    expect(next.host.verify).toHaveBeenCalledTimes(1)
    expect(next.web.verify).toHaveBeenCalledTimes(1)
    const other = r.resolve(r.list().find((row) => row.kind === 'local-reader')!)!
    await r.change(current, 'remove')
    expect(r.current(other)).toBe(true)
    expect(next.host.cleanup).not.toHaveBeenCalled()
    expect(next.readerPins.size).toBe(1)
    expect(next.webPins.size).toBe(0)
    await r.close()
  })

  it('does not adopt an existing web installation on a reader-only login or overwrite hidden pins', async () => {
    const first = await fixture().open()
    const { item } = await enable(first)
    first.replacePins([item])
    await first.close()
    const f = fixture()
    const legacy = await openLocalInstallations(f.host)
    expect(legacy.list()).toEqual([])
    expect(legacy.pins()).toEqual([])
    legacy.replacePins([])
    await expect(legacy.prepare(reader(item.pluginId, '2.0.0'))).rejects.toThrow()
    expect(f.host.custody.pin).not.toHaveBeenCalled()
    await legacy.close()
    const r = await fixture().open()
    expect(r.pins()[0].localId).toBe(item.localId)
    await r.close()
  })

  it('requires the same issuer on upgrade, changes revision and shuts down only the old scope', async () => {
    const f = fixture()
    const s = await f.open()
    const { item, context } = await enable(s)
    const other = await enable(s, snapshot('1.0.0', 'second'))
    const issue = f.web.verify
    f.web.verify = async (...args) => {
      const p = await issue(...args)
      return p ? { ...p, sourceId: 'other' } : null
    }
    await expect(s.prepareWeb(snapshot('2.0.0'))).rejects.toThrow()
    expect(s.currentWeb(context)).toBe(true)
    f.web.verify = issue
    const updated = await s.commit(await s.prepareWeb(snapshot('2.0.0')))
    expect(updated.localId).toBe(item.localId)
    expect(updated.localRevisionId).not.toBe(item.localRevisionId)
    expect(updated.version).toBe(item.version + 1)
    expect(updated.grantEpoch).toBe(item.grantEpoch + 1)
    expect(context.signal.aborted).toBe(true)
    expect(s.currentWeb(other.context)).toBe(true)
    const next = s.resolveWeb(updated)!
    expect(next.scope).toBe(context.scope)
    expect(s.webAccess(context)).toBeUndefined()
    await s.close()
    const reopened = await fixture().open()
    const restored = reopened.list().find((i) => i.pluginId === item.pluginId)!
    expect(restored.localRevisionId).toBe(updated.localRevisionId)
    expect(reopened.currentWeb(next)).toBe(false)
    expect(reopened.resolveWeb(restored)?.scope).toBe(context.scope)
    await reopened.close()
  })

  it.each(['services.start', 'pages.open'])(
    'revokes the prior object on loss of %s without a new grant',
    async (action) => {
      const f = fixture()
      const s = await f.open()
      const { context, item } = await enable(s)
      f.permissions.delete(action)
      expect(s.webAccess(context)).toBeUndefined()
      expect(context.signal.aborted).toBe(true)
      expect(f.web.cleanup).toHaveBeenCalledWith(context.scope, item, 'revoke', context)
      f.permissions.add(action)
      expect(s.currentWeb(context)).toBe(false)
      await s.close()
    },
  )

  it('requires fresh authority on another login and never resurrects stale approvals or handles', async () => {
    const first = fixture()
    const s = await first.open()
    const { item, context } = await enable(s)
    first.end.abort()
    expect(s.currentWeb(context)).toBe(false)
    await s.close()
    const other = await fixture(8).open()
    expect(other.list()).toEqual([])
    await other.close()
    const f = fixture()
    vi.mocked(f.web.verify).mockResolvedValueOnce(null)
    await expect(f.open()).rejects.toThrow()
    expect(f.webPins.size).toBe(0)
    const recovered = await fixture().open()
    expect(recovered.list()[0]).toMatchObject({ localId: item.localId, enabled: false })
    expect(recovered.resolveWeb(item)).toBeUndefined()
    await recovered.close()
  })

  it('keeps unconfirmed cleanup blocked and recovers removal before a fresh installation', async () => {
    const f = fixture()
    const s = await f.open()
    const { context, item } = await enable(s)
    vi.mocked(f.web.cleanup).mockResolvedValueOnce('blocked')
    await expect(s.change(item, 'remove')).rejects.toThrow()
    expect(context.signal.aborted).toBe(true)
    expect(f.web.custody.release).not.toHaveBeenCalled()
    await expect(s.close()).rejects.toThrow()
    const unsafe = fixture()
    vi.mocked(unsafe.web.recover).mockImplementation(async (prior) => (prior ? 'blocked' : 'closed'))
    await expect(unsafe.open()).rejects.toThrow()
    const next = fixture()
    const restored = await next.open()
    expect(restored.list()).toEqual([])
    expect(next.web.custody.pin).not.toHaveBeenCalled()
    const replacement = await enable(restored)
    expect(replacement.item.localId).not.toBe(item.localId)
    expect(replacement.context.scope).toBe(context.scope)
    expect(restored.currentWeb(context)).toBe(false)
    await restored.close()
  })
})
