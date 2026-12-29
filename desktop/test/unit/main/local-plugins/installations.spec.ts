import { pluginParamsSchema, pluginResourcesSchema, type PluginManifest } from '@best/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createLocalInstallations,
  type LocalHost,
  type LocalImage,
  type LocalLogin,
  type LocalRelease,
} from '../../../../src/main/local-plugins/installations'

function bundle(packageVersion = '1.0.0') {
  const manifest: PluginManifest = {
    schemaVersion: 1,
    sdkMajor: 1,
    packageVersion,
    id: 'compare',
    name: '文档对比',
    views: [
      {
        id: 'local',
        surface: 'workspace',
        kind: 'page',
        source: { type: 'bundle', path: 'ui/index.html' },
        requiresService: 'reader',
      },
    ],
    services: [
      {
        id: 'reader',
        kind: 'file',
        target: 'darwin-arm64',
        entry: 'services/reader',
        operations: [{ id: 'compare', inputScope: 'pair', mode: 'task', result: 'localRef' }],
      },
    ],
    fileScopes: [{ id: 'pair', count: 2, mode: 'read', extensions: ['.md', '.txt'] }],
    permissions: [
      { view: 'local', action: 'services.start', target: 'reader' },
      { view: 'local', action: 'files.selectRead', target: 'pair' },
      { view: 'local', action: 'services.call', target: 'reader.compare' },
      { view: 'local', action: 'tasks.observe', target: 'reader.compare' },
      { view: 'local', action: 'tasks.cancel', target: 'reader.compare' },
    ],
  }
  return [
    { kind: 'file' as const, path: 'plugin.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
    { kind: 'file' as const, path: 'ui/index.html', bytes: new TextEncoder().encode('<p>状态</p>') },
  ]
}
function login(overrides: Partial<LocalLogin> = {}) {
  const end = new AbortController()
  const owner = Object.freeze({
    userId: 7,
    realm: 'a'.repeat(64),
    deviceScope: 'b'.repeat(64),
    loginScope: 'c'.repeat(64),
    signal: end.signal,
    ...overrides,
  })
  return { owner, end }
}
function setup() {
  const session = login()
  const image: LocalImage = {
    entry: 'services/reader',
    sha256: 'e'.repeat(64),
    byteLength: 123,
    handle: Object.freeze({}),
  }
  const release: Omit<LocalRelease, 'bundleDigest' | 'image'> = {
    sourceId: 'publisher',
    programId: 'org.example.reader',
    programVersion: '1.2.3',
    policyRevision: 'policy-1',
    current: vi.fn(() => true),
  }
  const host = {
    login: vi.fn<LocalHost['login']>(() => session.owner),
    verify: vi.fn<LocalHost['verify']>(async (definition, input) =>
      input.handle === image.handle ? { ...release, bundleDigest: definition.bundleDigest, image: input } : null,
    ),
    idle: vi.fn<LocalHost['idle']>(() => true),
    cleanup: vi.fn<LocalHost['cleanup']>(async () => 'closed'),
  }
  const registry = createLocalInstallations(host)
  async function install() {
    return registry.commit(await registry.prepare(bundle(), image))
  }
  async function enable() {
    const item = (await registry.change(await install(), 'enable'))!
    const context = registry.resolve(item)!
    return { item, context }
  }
  return { host, session, image, registry, install, enable, release }
}
function platform(os: string, arch: string) {
  vi.stubGlobal('process', Object.create(process, { platform: { value: os }, arch: { value: arch } }))
}
beforeEach(() => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') platform('darwin', 'arm64')
})
afterEach(() => vi.unstubAllGlobals())

describe('private reader installations', () => {
  it.each([
    ['linux', 'arm64'],
    ['darwin', 'x64'],
  ])('does not attempt verification on %s %s', async (os, arch) => {
    platform(os, arch)
    const { registry, host, install } = setup()
    expect(registry.list()).toEqual([])
    await expect(install()).rejects.toThrow()
    expect(host.verify).not.toHaveBeenCalled()
  })

  it('refuses a valid release record borrowed from a different snapshot or program pin', async () => {
    const { registry, host, image, release } = setup()
    host.verify.mockImplementationOnce(async (_definition, input) => ({
      ...release,
      bundleDigest: 'f'.repeat(64),
      image: input,
    }))
    await expect(registry.prepare(bundle(), image)).rejects.toThrow()
    host.verify.mockImplementationOnce(async (definition, input) => ({
      ...release,
      bundleDigest: definition.bundleDigest,
      image: { ...input },
    }))
    await expect(registry.prepare(bundle(), image)).rejects.toThrow()
    expect(registry.list()).toEqual([])
  })

  it('does not publish a replacement when proof is lost during cleanup', async () => {
    const { registry, host, image, enable, release } = setup()
    const { item, context } = await enable()
    const preview = await registry.prepare(bundle('3.0.0'), image)
    host.cleanup.mockImplementationOnce(async () => {
      vi.mocked(release.current).mockReturnValue(false)
      return 'closed'
    })
    await expect(registry.commit(preview)).rejects.toThrow()
    expect(context.signal.aborted).toBe(true)
    expect(registry.list()[0]).toMatchObject({ localRevisionId: item.localRevisionId, enabled: false })
  })

  it('does not return an image when revalidation synchronously ends the login', async () => {
    const { registry, enable, release, session } = setup()
    const { context } = await enable()
    vi.mocked(release.current).mockImplementationOnce(() => {
      session.end.abort()
      return true
    })
    expect(registry.image(context)).toBeUndefined()
    expect(context.signal.aborted).toBe(true)
  })

  it('honors reentrant revocation from the original authority signal during an upgrade', async () => {
    const { registry, enable, image } = setup()
    const { item, context } = await enable()
    let revoked: ReturnType<typeof registry.change> | undefined
    context.signal.addEventListener(
      'abort',
      () => {
        revoked = registry.change(item, 'revoke')
      },
      { once: true },
    )
    await expect(registry.commit(await registry.prepare(bundle('2.0.0'), image))).rejects.toThrow()
    await expect(revoked).resolves.toMatchObject({ enabled: false, localRevisionId: item.localRevisionId })
    expect(registry.list()[0].localRevisionId).toBe(item.localRevisionId)
  })
  it('keeps the two-file bundle and private program out of upload, catalog and task-lease routes', async () => {
    const fetch = vi.fn(() => {
      throw new Error('unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    const { host, registry, image } = setup()
    const preview = await registry.prepare(bundle(), image)
    expect(registry.list()).toEqual([])
    expect(host.verify).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'compare', sidebar: false, progress: false, requestsResult: false }),
      image,
      expect.any(AbortSignal),
    )
    const item = await registry.commit(preview)
    expect(item).toMatchObject({
      kind: 'local-reader',
      enabled: false,
      version: 1,
      grantEpoch: 1,
      programVersion: '1.2.3',
    })
    expect(pluginParamsSchema.safeParse({ installationId: item.localId }).success).toBe(false)
    expect(pluginParamsSchema.safeParse({ installationId: item.localRevisionId }).success).toBe(false)
    expect(pluginResourcesSchema.safeParse(item).success).toBe(false)
    expect(JSON.stringify(registry.list())).not.toMatch(/services\/|handle|files|base64|reader.compare|taskId/)
    expect(registry.resolve(item)).toBeUndefined()
    const enabled = (await registry.change(item, 'enable'))!
    const context = registry.resolve(enabled)!
    expect(registry.image(context)?.handle).toBe(image.handle)
    expect(host.cleanup).not.toHaveBeenCalled()
    await registry.change(enabled, 'remove')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not trust missing authority, detached handles or verifier errors', async () => {
    const { host, image, registry } = setup()
    await expect(createLocalInstallations(null).prepare(bundle(), image)).rejects.toThrow()
    await expect(registry.prepare(bundle(), { ...image, handle: {} })).rejects.toThrow()
    host.verify.mockRejectedValueOnce(new Error('private diagnostics'))
    await expect(registry.prepare(bundle(), image)).rejects.toThrow('本机插件验证失败')
    expect(registry.list()).toEqual([])
    for (const bad of [{ entry: 'other' }, { sha256: 'bad' }, { byteLength: 0 }, { handle: null }])
      await expect(registry.prepare(bundle(), { ...image, ...bad } as LocalImage)).rejects.toThrow()
    expect(host.verify).toHaveBeenCalledTimes(2)
  })

  it('accepts only the original one-shot preview and rechecks the release at commit', async () => {
    const { host, image, registry, release } = setup()
    const preview = await registry.prepare(bundle(), image)
    await expect(registry.commit({ ...preview })).rejects.toThrow()
    registry.cancel(preview)
    await expect(registry.commit(preview)).rejects.toThrow()
    const next = await registry.prepare(bundle(), image)
    vi.mocked(release.current).mockReturnValueOnce(false)
    await expect(registry.commit(next)).rejects.toThrow()
    await expect(registry.commit(next)).rejects.toThrow()
    host.verify.mockImplementationOnce(async (definition, input) => ({
      ...release,
      bundleDigest: definition.bundleDigest,
      image: input,
      policyRevision: '',
    }))
    await expect(registry.prepare(bundle(), image)).rejects.toThrow()
    expect(registry.list()).toEqual([])
  })

  it('rejects simultaneous confirmations and pre-uninstall previews even after removal', async () => {
    const { registry, image } = setup()
    const a = await registry.prepare(bundle(), image)
    const b = await registry.prepare(bundle(), image)
    const c = await registry.prepare(bundle(), image)
    const item = await registry.commit(a)
    await expect(registry.commit(a)).rejects.toThrow()
    await expect(registry.commit(b)).rejects.toThrow()
    await registry.change(item, 'remove')
    await expect(registry.commit(c)).rejects.toThrow()
  })

  it('isolates accounts, device keys and authentication realms, even for the same package', async () => {
    const { registry, enable, host, session } = setup()
    const original = await enable()
    expect(registry.current({ ...original.context })).toBe(false)
    expect(registry.resolve({ ...original.item })).toBeUndefined()
    for (const change of [{ userId: 9 }, { deviceScope: 'd'.repeat(64) }, { realm: 'f'.repeat(64) }]) {
      host.login.mockReturnValue(login(change).owner)
      expect(registry.list()).toEqual([])
      expect(registry.image(original.context)).toBeUndefined()
      await expect(registry.change(original.item, 'remove')).rejects.toThrow()
      const other = await enable()
      expect(other.item.localId).not.toBe(original.item.localId)
      expect(registry.list()).toEqual([other.item])
    }
    host.login.mockReturnValue(session.owner)
    expect(registry.list()).toEqual([original.item])
  })

  it('loses session access immediately but keeps the installation on the same Mac', async () => {
    const { registry, enable, host, session, image } = setup()
    const { item, context } = await enable()
    const preview = await registry.prepare(bundle('2.0.0'), image)
    session.end.abort()
    expect(context.signal.aborted).toBe(true)
    expect(registry.list()).toEqual([])
    expect(host.cleanup).toHaveBeenCalledWith(context.scope, item, 'logout')
    host.login.mockReturnValue(login({ loginScope: '9'.repeat(64) }).owner)
    await expect(registry.commit(preview)).rejects.toThrow()
    const [again] = registry.list()
    expect(again.localId).toBe(item.localId)
    expect(again.grantEpoch).toBeGreaterThan(item.grantEpoch)
    expect(registry.current(context)).toBe(false)
    expect(registry.resolve(item)).toBeUndefined()
    expect(registry.resolve(again)?.scope).toBe(context.scope)
  })

  it('checks the owner after asynchronous release verification', async () => {
    const { registry, host, release, session, install } = setup()
    host.verify.mockImplementationOnce(async (definition, input) => {
      session.end.abort()
      return { ...release, bundleDigest: definition.bundleDigest, image: input }
    })
    await expect(install()).rejects.toThrow()
    expect(registry.list()).toEqual([])
  })

  it('rejects equal or lower versions, publisher replacement and stale upgrade confirmation', async () => {
    const { registry, host, enable, release, image } = setup()
    const { item, context } = await enable()
    for (const version of ['1.0.0', '01.00.0', '0.9.9'])
      await expect(registry.prepare(bundle(version), image)).rejects.toThrow()
    for (const altered of [{ sourceId: 'elsewhere' }, { programId: 'another' }]) {
      host.verify.mockImplementationOnce(async (definition, input) => ({
        ...release,
        bundleDigest: definition.bundleDigest,
        image: input,
        ...altered,
      }))
      await expect(registry.prepare(bundle('2.0.0'), image)).rejects.toThrow()
    }
    const stale = await registry.prepare(bundle('2.0.0'), image)
    const disabled = await registry.change(item, 'disable')
    await expect(registry.commit(stale)).rejects.toThrow()
    expect(context.signal.aborted).toBe(true)
    expect(disabled?.enabled).toBe(false)
    expect((await registry.commit(await registry.prepare(bundle('2.0.0'), image))).enabled).toBe(false)
  })

  it('requires a new confirmation after a busy reader and rotates the revision on upgrade', async () => {
    const { registry, host, enable, image } = setup()
    const { item, context } = await enable()
    const first = await registry.prepare(bundle('2.0.0'), image)
    host.idle.mockReturnValueOnce(false)
    await expect(registry.commit(first)).rejects.toThrow()
    expect(registry.current(context)).toBe(true)
    await expect(registry.commit(first)).rejects.toThrow()
    const next = await registry.commit(await registry.prepare(bundle('2.0.0'), image))
    expect(next.localId).toBe(item.localId)
    expect(next.localRevisionId).not.toBe(item.localRevisionId)
    expect(next.version).toBe(item.version + 1)
    expect(next.grantEpoch).toBe(item.grantEpoch + 1)
    expect(next.enabled).toBe(true)
    expect(context.signal.aborted).toBe(true)
    expect(registry.current(context)).toBe(false)
    expect(registry.resolve(next)?.scope).toBe(context.scope)
  })

  it.each(['disable', 'revoke', 'remove'] as const)('prioritizes %s during upgrade cleanup', async (action) => {
    const { registry, host, enable, image } = setup()
    const { item, context } = await enable()
    let finish!: () => void
    host.cleanup.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve('closed')
        }),
    )
    const pending = registry.commit(await registry.prepare(bundle('2.0.0'), image))
    expect(context.signal.aborted).toBe(true)
    const priority = registry.change(item, action)
    expect(registry.resolve(item)).toBeUndefined()
    finish()
    await expect(pending).rejects.toThrow()
    await priority
    if (action === 'remove') expect(registry.list()).toEqual([])
    else expect(registry.list()[0]).toMatchObject({ enabled: false, packageVersion: '1.0.0' })
  })

  it('invalidates immediately on policy loss and never revives a stale context', async () => {
    const { registry, enable, release } = setup()
    const { item, context } = await enable()
    vi.mocked(release.current).mockImplementationOnce(() => {
      throw new Error('private')
    })
    expect(registry.image(context)).toBeUndefined()
    expect(context.signal.aborted).toBe(true)
    expect(registry.current(context)).toBe(false)
    await Promise.resolve()
    expect(registry.resolve(item)).toBeUndefined()
    expect(registry.list()[0].enabled).toBe(false)
  })

  it('keeps failed cleanup fenced against reinstall or stale operations', async () => {
    const { registry, host, enable, install } = setup()
    const { item, context } = await enable()
    host.cleanup.mockResolvedValueOnce('blocked')
    await expect(registry.change(item, 'remove')).rejects.toThrow()
    expect(context.signal.aborted).toBe(true)
    const [blocked] = registry.list()
    expect(blocked.state).toBe('blocked')
    await expect(registry.change(blocked, 'enable')).rejects.toThrow()
    await expect(install()).rejects.toThrow()
  })

  it('reinstalls with fresh identities and preserves the native exclusion scope', async () => {
    const { registry, enable } = setup()
    const old = await enable()
    await registry.change(old.item, 'remove')
    const next = await enable()
    expect(registry.image(old.context)).toBeUndefined()
    expect(old.context.scope).toBe(next.context.scope)
    expect(next.item.localId).not.toBe(old.item.localId)
    expect(next.item.localRevisionId).not.toBe(old.item.localRevisionId)
    await expect(registry.change(old.item, 'remove')).rejects.toThrow()
  })
})
