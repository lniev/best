import { generateKeySync } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { digest, encodeSnapshot } from '../../../../src/main/local-plugins/archive'
import {
  openLocalInstallations,
  type LocalSession,
  type PersistentHost,
  type Snapshot,
} from '../../../../src/main/local-plugins/persistent'
import type { LocalLogin } from '../../../../src/main/local-plugins/installations'

let root: string
let key: ReturnType<typeof generateKeySync>
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'private-reader-')))
  key = generateKeySync('aes', { length: 256 })
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' }, arch: { value: 'arm64' } }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

function sample(version = '1.0.0', id = 'compare', sidebar = true): Snapshot {
  const source = readFileSync(new URL('../../../../../docs/design/plugins/manifest.md', import.meta.url), 'utf8')
  const manifest = JSON.parse(
    [...source.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/g)].find(
      (m) => JSON.parse(m[1]).id === 'document-compare',
    )![1],
  )
  manifest.id = id
  manifest.packageVersion = version
  if (sidebar) manifest.entrypoints = { sidebar: { view: 'local' } }
  return {
    manifest: Buffer.from(JSON.stringify(manifest)),
    program: Buffer.from('inert private program ' + version),
    releaseProof: Buffer.from('local issuer proof'),
    assets: [
      { entry: 'ui/index.html', bytes: Buffer.from('<p>本机状态</p>') },
      { entry: 'services/private/data.txt', bytes: Buffer.from('only this revision ' + version) },
    ],
  }
}

function fixture(patch: Partial<LocalLogin> = {}) {
  const end = new AbortController()
  const owner = Object.freeze({
    userId: 7,
    realm: 'a'.repeat(64),
    deviceScope: 'b'.repeat(64),
    loginScope: 'c'.repeat(64),
    signal: end.signal,
    ...patch,
  })
  const pins = new Set<object>()
  const host: PersistentHost = {
    login: () => owner,
    storage: { root, key, current: () => true },
    idle: () => true,
    recover: vi.fn<PersistentHost['recover']>(async () => 'closed'),
    cleanup: vi.fn<PersistentHost['cleanup']>(async () => 'closed'),
    custody: {
      pin: vi.fn<PersistentHost['custody']['pin']>(async (snapshot) => {
        const handle = Object.freeze({})
        pins.add(handle)
        return {
          digest: digest(encodeSnapshot(snapshot)),
          image: {
            entry: 'services/reader',
            handle,
            byteLength: snapshot.program.length,
            sha256: digest(snapshot.program),
          },
        }
      }),
      release: vi.fn<PersistentHost['custody']['release']>(async (handle) =>
        pins.delete(handle) ? 'closed' : 'blocked',
      ),
    },
    verify: vi.fn<PersistentHost['verify']>(async (definition, image) => ({
      bundleDigest: definition.bundleDigest,
      image,
      sourceId: 'synthetic',
      programId: 'reader',
      programVersion: '1',
      policyRevision: 'p1',
      current: () => pins.has(image.handle),
    })),
  }
  return { host, end, pins, open: () => openLocalInstallations(host) }
}
async function install(s: LocalSession, snapshot = sample()) {
  return s.commit(await s.prepare(snapshot))
}
async function enable(s: LocalSession, snapshot = sample()) {
  const item = (await s.change(await install(s, snapshot), 'enable'))!
  const context = s.resolve(item)!
  expect(s.current(context)).toBe(true)
  return { item, context }
}

describe('private reader sessions', () => {
  it.each(['login', 'storage'])('closes all gates immediately if the %s lease is lost', async (kind) => {
    const f = fixture()
    let owned = true
    f.host.storage = { ...f.host.storage, current: () => owned }
    const s = await f.open()
    const { context } = await enable(s)
    if (kind === 'storage') owned = false
    else f.host.login = () => null
    expect(s.current(context)).toBe(false)
    expect(context.signal.aborted).toBe(true)
    await expect(s.close()).rejects.toThrow()
  })
  it('keeps a possibly live native pin in quarantine until proved recovery', async () => {
    const f = fixture()
    const s = await f.open()
    const { context, item } = await enable(s)
    const handle = s.image(context)!.handle
    vi.mocked(f.host.cleanup).mockResolvedValueOnce('blocked')
    await expect(s.change(item, 'disable')).rejects.toThrow()
    await expect(s.close()).rejects.toThrow()
    expect(f.host.custody.release).not.toHaveBeenCalledWith(handle)
    const next = fixture()
    next.host.recover = async (restored) => {
      if (restored) {
        expect(restored.localRevisionId).toBe(item.localRevisionId)
        expect(f.pins.delete(handle)).toBe(true)
      }
      return 'closed'
    }
    const reopened = await next.open()
    expect(reopened.list()[0].enabled).toBe(false)
    expect(f.pins.size).toBe(0)
    await reopened.close()
  })
  it('waits for a late native pin and releases it on logout before opening another writer', async () => {
    const f = fixture()
    const s = await f.open()
    const original = f.host.custody.pin
    let start!: () => void, done!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      done = resolve
    })
    f.host.custody.pin = async (snapshot, signal) => {
      start()
      await barrier
      return original(snapshot, signal)
    }
    const choosing = s.prepare(sample())
    await started
    f.end.abort()
    const closing = s.close()
    await expect(fixture().open()).rejects.toThrow()
    done()
    await expect(choosing).rejects.toThrow()
    await closing
    expect(f.pins.size).toBe(0)
    const r = await fixture().open()
    expect(r.list()).toEqual([])
    await r.close()
  })

  it('rejects a changed native digest even when the static UI stayed the same', async () => {
    const f = fixture()
    const s = await f.open()
    const pin = f.host.custody.pin
    f.host.custody.pin = async (snapshot, signal) => ({ ...(await pin(snapshot, signal))!, digest: '0'.repeat(64) })
    await expect(s.prepare(sample())).rejects.toThrow()
    expect(f.host.verify).not.toHaveBeenCalled()
    expect(f.pins.size).toBe(0)
    await s.close()
  })
  it('reopens the exact immutable installation and obtains new custody, proof and context', async () => {
    const fetch = vi.fn(() => {
      throw new Error('unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const first = fixture()
    const s = await first.open()
    const snapshot = sample()
    const hash = digest(encodeSnapshot(snapshot))
    const pending = enable(s, snapshot)
    snapshot.program.fill(0)
    snapshot.assets[1].bytes.fill(0)
    const { item, context } = await pending
    const image = s.image(context)!
    s.replacePins([item])
    await s.close()
    expect(first.pins.size).toBe(0)
    expect(context.signal.aborted).toBe(true)
    const next = fixture({ loginScope: 'd'.repeat(64) })
    const reopened = await next.open()
    const [current] = reopened.list()
    expect(next.host.verify).toHaveBeenCalledTimes(1)
    expect(await vi.mocked(next.host.custody.pin).mock.results[0].value).toMatchObject({ digest: hash })
    expect(current.localId).toBe(item.localId)
    expect(current.localRevisionId).toBe(item.localRevisionId)
    expect(current.grantEpoch).toBeGreaterThan(item.grantEpoch)
    expect(reopened.pins()).toEqual([current])
    const restored = reopened.resolve(current)!
    expect(restored.scope).toBe(context.scope)
    expect(reopened.image(restored)?.handle).not.toBe(image.handle)
    expect(reopened.current(context)).toBe(false)
    expect(reopened.resolve(item)).toBeUndefined()
    await reopened.close()
    const bytes = readFileSync(join(root, readdirSync(root)[0]))
    for (const text of ['inert private program', 'local issuer proof', 'only this revision', '本机状态', item.localId])
      expect(bytes.includes(text)).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('exposes nothing to another account, device or realm', async () => {
    const first = fixture()
    const session = await first.open()
    const item = await install(session)
    await session.close()
    const original = join(root, readdirSync(root)[0])
    const bytes = readFileSync(original)
    for (const change of [{ userId: 8 }, { realm: 'd'.repeat(64) }, { deviceScope: '5'.repeat(64) }]) {
      const other = await fixture(change).open()
      expect(other.list()).toEqual([])
      await expect(other.change(item, 'remove')).rejects.toThrow()
      await install(other)
      await other.close()
    }
    expect(readFileSync(original)).toEqual(bytes)
  })

  it('automatically fences on logout and leaves the enabled preference without old grants', async () => {
    const first = fixture()
    const s = await first.open()
    const { item, context } = await enable(s)
    const preview = await s.prepare(sample('2.0.0'))
    first.end.abort()
    expect(s.current(context)).toBe(false)
    expect(context.signal.aborted).toBe(true)
    await s.close()
    expect(first.host.cleanup).toHaveBeenCalledWith(context.scope, item, 'logout')
    const r = await fixture().open()
    await expect(r.commit(preview)).rejects.toThrow()
    expect(r.list()[0].enabled).toBe(true)
    expect(r.image(context)).toBeUndefined()
    await r.close()
  })

  it('refuses missing custody, stale signed resources and revoked publisher proofs', async () => {
    await expect(openLocalInstallations(null)).rejects.toThrow()
    const first = fixture()
    const s = await first.open()
    await enable(s)
    await s.close()
    const missing = fixture()
    vi.mocked(missing.host.custody.pin).mockResolvedValueOnce(null)
    await expect(missing.open()).rejects.toThrow()
    const denied = fixture()
    vi.mocked(denied.host.verify).mockResolvedValueOnce(null)
    await expect(denied.open()).rejects.toThrow()
    expect(denied.pins.size).toBe(0)
    const drift = fixture()
    const pin = drift.host.custody.pin
    drift.host.custody.pin = async (snapshot, signal) => {
      const pinned = await pin(snapshot, signal)
      snapshot.assets[0].bytes.fill(0)
      return pinned
    }
    await expect(drift.open()).rejects.toThrow()
    expect(drift.pins.size).toBe(0)
    const recovered = await fixture().open()
    expect(recovered.list()[0].enabled).toBe(false)
    await recovered.close()
  })

  it('does not persist a cancelled selection or re-use a preview', async () => {
    const f = fixture()
    const s = await f.open()
    const preview = await s.prepare(sample())
    await s.cancel(preview)
    await expect(s.commit(preview)).rejects.toThrow()
    expect(f.pins.size).toBe(0)
    await s.close()
    const reopened = await fixture().open()
    expect(reopened.list()).toEqual([])
    await reopened.close()
  })

  it('preserves local pin order across disable and re-enable, dropping removed sidebars', async () => {
    const s = await fixture().open()
    const first = await enable(s)
    const second = await enable(s, sample('1.0.0', 'other'))
    s.replacePins([second.item, first.item])
    expect(() => s.replacePins([second.item, second.item])).toThrow()
    const off = (await s.change(second.item, 'disable'))!
    s.replacePins([first.item])
    const on = await s.change(off, 'enable')
    expect(s.pins()).toEqual([on, first.item])
    await install(s, sample('2.0.0', 'other', false))
    await s.close()
    const r = await fixture().open()
    expect(r.pins().map((i) => i.pluginId)).toEqual(['compare'])
    await r.close()
  })

  it('does not consume work on busy upgrade, then publishes one new revision atomically', async () => {
    const f = fixture()
    const s = await f.open()
    const { item, context } = await enable(s)
    f.host.idle = () => false
    await expect(install(s, sample('2.0.0'))).rejects.toThrow()
    expect(s.current(context)).toBe(true)
    f.host.idle = () => true
    const next = await install(s, sample('2.0.0'))
    expect(next.localRevisionId).not.toBe(item.localRevisionId)
    expect(s.current(context)).toBe(false)
    await s.close()
    const r = await fixture().open()
    expect(r.list()[0]).toMatchObject({
      enabled: true,
      localId: item.localId,
      localRevisionId: next.localRevisionId,
      packageVersion: '2.0.0',
    })
    await r.close()
  })

  it('invalidates a duplicate upgrade without releasing the in-flight reservation', async () => {
    const f = fixture()
    const s = await f.open()
    await enable(s)
    const preview = await s.prepare(sample('2.0.0'))
    let done!: () => void
    vi.mocked(f.host.cleanup).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = () => resolve('closed')
        }),
    )
    const change = s.commit(preview)
    await expect(s.commit(preview)).rejects.toThrow()
    await expect(s.cancel(preview)).rejects.toThrow()
    done()
    await expect(change).resolves.toMatchObject({ packageVersion: '2.0.0' })
    await s.close()
  })

  it.each(['disable', 'revoke', 'remove'] as const)('persists priority of %s over a pending switch', async (action) => {
    const f = fixture()
    const s = await f.open()
    const { item } = await enable(s)
    const preview = await s.prepare(sample('2.0.0'))
    let done!: () => void
    vi.mocked(f.host.cleanup).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = () => resolve('closed')
        }),
    )
    const change = s.commit(preview)
    const stop = s.change(item, action)
    done()
    await expect(change).rejects.toThrow()
    await stop
    await s.close()
    const r = await fixture().open()
    if (action === 'remove') expect(r.list()).toEqual([])
    else expect(r.list()[0]).toMatchObject({ packageVersion: '1.0.0', enabled: false })
    await r.close()
  })

  it('recovers a failed upgrade only after explicit cleanup proof and a fresh verification', async () => {
    const f = fixture()
    const s = await f.open()
    const { item } = await enable(s)
    vi.mocked(f.host.cleanup).mockResolvedValueOnce('blocked')
    await expect(install(s, sample('2.0.0'))).rejects.toThrow()
    await expect(s.close()).rejects.toThrow()
    const unknown = fixture()
    vi.mocked(unknown.host.recover).mockImplementation(async (item) => (item ? 'blocked' : 'closed'))
    await expect(unknown.open()).rejects.toThrow()
    expect(unknown.host.verify).not.toHaveBeenCalled()
    const r = await fixture().open()
    expect(r.list()[0]).toMatchObject({ localRevisionId: item.localRevisionId, enabled: false })
    await r.close()
  })

  it('recovers failed removal without touching original, export, or a new installation', async () => {
    const original = join(root, 'original.txt'),
      saved = join(root, 'saved.txt')
    writeFileSync(original, 'original')
    writeFileSync(saved, 'saved')
    const f = fixture()
    const s = await f.open()
    const { item, context } = await enable(s)
    vi.mocked(f.host.cleanup).mockRejectedValueOnce(new Error('private failure'))
    await expect(s.change(item, 'remove')).rejects.toThrow('本机插件不可用')
    expect(s.current(context)).toBe(false)
    await expect(s.close()).rejects.toThrow()
    const g = fixture()
    const reopened = await g.open()
    expect(reopened.list()).toEqual([])
    expect(g.host.custody.pin).not.toHaveBeenCalled()
    await expect(reopened.change(item, 'remove')).rejects.toThrow()
    const next = await install(reopened)
    expect(next.localId).not.toBe(item.localId)
    await expect(reopened.change(item, 'remove')).rejects.toThrow()
    await reopened.change(next, 'remove')
    await expect(reopened.change(next, 'remove')).rejects.toThrow()
    await reopened.close()
    expect(readFileSync(original, 'utf8')).toBe('original')
    expect(readFileSync(saved, 'utf8')).toBe('saved')
  })
})
