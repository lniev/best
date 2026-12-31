import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createCookieImportService } from '../../../../../src/main/browser/cookie-import/service'
import type { CookieJar } from '../../../../../src/main/browser/cookie-import/writer'
import type { SourceCookie } from '../../../../../src/main/browser/cookie-import/types'

function cookie(domain: string, value = 'source'): SourceCookie {
  return {
    name: 'sid', value, domain, hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'lax',
  }
}

function fakeJar(initial: SourceCookie[] = []) {
  let cookies = initial.map((item) => ({ ...item }))
  const jar: CookieJar = {
    readAll: vi.fn(async () => cookies.map((item) => ({ ...item }))),
    write: vi.fn(async (list: SourceCookie[]) => {
      for (const item of list) {
        const index = cookies.findIndex((old) =>
          old.name === item.name && old.domain === item.domain && old.path === item.path)
        if (index >= 0) cookies[index] = { ...item }
        else cookies.push({ ...item })
      }
      return { written: list.length, rejected: 0 }
    }),
    remove: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  }
  return {
    jar,
    set(value: SourceCookie) {
      const index = cookies.findIndex((old) => old.name === value.name && old.domain === value.domain)
      if (index >= 0) cookies[index] = { ...value }
      else cookies.push({ ...value })
    },
  }
}

function setup(readCookies: SourceCookie[], beforeRead?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'best-cookie-service-'))
  const recordFile = join(dir, 'import.json')
  let clock = 1_700_000_000_000
  const jar = fakeJar()
  const source = { family: 'chrome' as const, profile: 'Default' }
  const service = createCookieImportService({
    partition: 'persist:test',
    session: {} as never,
    recordFile,
    now: () => clock,
    detect: async () => [{
      family: 'chrome', label: 'Google Chrome',
      profiles: [{ id: 'Default', name: 'Default' }], selectedProfile: 'Default',
    }],
    read: async () => {
      await beforeRead?.()
      return {
        cookies: readCookies,
        warnings: [],
        meta: { label: 'Google Chrome', profileName: 'Default' },
      }
    },
    listSites: async () => [],
    createJar: async () => jar.jar,
  })
  return {
    service, source, jar, recordFile, dir,
    advance: (ms: number) => { clock += ms },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

it('imports only selected sites and records the source', async () => {
  const { service, source, jar, cleanup } = setup([
    cookie('example.com'), cookie('other.org', 'other'),
  ])
  try {
    const first = await service.import({ source, sites: ['example.com'] })
    expect(first.ok).toBe(true)
    expect(jar.jar.write).toHaveBeenCalledWith([expect.objectContaining({ domain: 'example.com' })])
    if (!first.ok) throw new Error('expected ok')
    expect(first.summary.importedCookies).toBe(1)
    expect(first.status?.source.profileName).toBe('Default')
    expect(first.status?.siteCount).toBe(1)
    expect((await service.status())?.source.profile).toBe('Default')
  } finally {
    cleanup()
  }
})

it('keeps local changes until a one-time confirmation is presented for exactly the preserved sites', async () => {
  const { service, source, jar, cleanup } = setup([cookie('example.com'), cookie('other.org')])
  try {
    expect((await service.import({ source })).ok).toBe(true)
    jar.set(cookie('example.com', 'best-new-login'))
    const kept = await service.refresh()
    expect(kept.ok).toBe(true)
    if (!kept.ok) throw new Error('expected ok')
    expect(kept.summary.refresh?.keptChangedSites).toEqual(['example.com'])
    expect(kept.summary.refresh?.refreshedSites).toEqual([])
    expect(kept.summary.refresh?.upToDateSites).toEqual(['other.org'])
    const confirmationId = kept.summary.refresh?.confirmationId
    if (!confirmationId) throw new Error('expected confirmation')
    expect(await jar.jar.readAll()).toContainEqual(cookie('example.com', 'best-new-login'))

    vi.mocked(jar.jar.write).mockClear()
    const refreshed = await service.refresh({ confirmationId })
    expect(refreshed.ok).toBe(true)
    if (!refreshed.ok) throw new Error('expected ok')
    expect(refreshed.summary.refresh?.refreshedSites).toEqual(['example.com'])
    expect(refreshed.summary.refresh?.keptChangedSites).toEqual([])
    expect(jar.jar.write).toHaveBeenCalledWith([cookie('example.com')])
    await expect(service.refresh({ confirmationId })).resolves.toMatchObject({ ok: false, code: 'blocked' })
    expect(jar.jar.write).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
  }
})

it.each(['invalid', 'expired', 'changed'])('rejects stale confirmations before writing (%s)', async (reason) => {
  const { service, source, jar, cleanup, advance } = setup([cookie('example.com')])
  try {
    expect((await service.import({ source })).ok).toBe(true)
    jar.set(cookie('example.com', 'local'))
    const kept = await service.refresh()
    if (!kept.ok || !kept.summary.refresh?.confirmationId) throw new Error('expected confirmation')
    const confirmationId = kept.summary.refresh.confirmationId
    if (reason === 'expired') advance(120_001)
    if (reason === 'changed') jar.set(cookie('example.com', 'newer-local'))
    const before = await jar.jar.readAll()
    vi.mocked(jar.jar.write).mockClear()
    await expect(service.refresh({
      confirmationId: reason === 'invalid' ? '00000000-0000-4000-8000-000000000000' : confirmationId,
    })).resolves.toMatchObject({ ok: false, code: 'blocked' })
    expect(jar.jar.write).not.toHaveBeenCalled()
    expect(await jar.jar.readAll()).toEqual(before)
  } finally {
    cleanup()
  }
})

it('does not write when the destination changes during a refresh', async () => {
  const readCookies = [cookie('example.com')]
  let onRead: (() => void) | undefined
  const { service, source, jar, cleanup } = setup(readCookies, async () => { onRead?.() })
  try {
    expect((await service.import({ source })).ok).toBe(true)
    readCookies[0] = cookie('example.com', 'new-source')
    onRead = () => jar.set(cookie('example.com', 'new-local'))
    vi.mocked(jar.jar.write).mockClear()
    await expect(service.refresh()).resolves.toMatchObject({ ok: false, code: 'blocked' })
    expect(jar.jar.write).not.toHaveBeenCalled()
    expect(await jar.jar.readAll()).toEqual([cookie('example.com', 'new-local')])
  } finally {
    cleanup()
  }
})

it('keeps local data and reports missing source data instead of declaring it current', async () => {
  const readCookies = [cookie('example.com'), cookie('other.org'), { ...cookie('other.org'), name: 'second' }]
  const { service, source, jar, cleanup } = setup(readCookies)
  try {
    expect((await service.import({ source })).ok).toBe(true)
    const before = await jar.jar.readAll()
    readCookies.pop()
    readCookies.shift()
    await expect(service.refresh()).resolves.toMatchObject({
      ok: true,
      summary: { refresh: { missingSites: ['example.com', 'other.org'], upToDateSites: [], refreshedSites: [] } },
    })
    expect(await jar.jar.readAll()).toEqual(before)
    readCookies.length = 0
    vi.mocked(jar.jar.write).mockClear()
    await expect(service.refresh()).resolves.toMatchObject({
      ok: true,
      summary: { refresh: { missingSites: ['example.com', 'other.org'], upToDateSites: [], refreshedSites: [] } },
    })
    expect(jar.jar.write).not.toHaveBeenCalled()
    expect(await jar.jar.readAll()).toEqual(before)
  } finally {
    cleanup()
  }
})

it('only records confirmed sites on a partial import and none on a fully rejected import', async () => {
  const { service, source, jar, cleanup } = setup([cookie('example.com'), cookie('other.org')])
  try {
    vi.mocked(jar.jar.write).mockResolvedValueOnce({ written: 0, rejected: 2 })
    await expect(service.import({ source })).resolves.toMatchObject({ ok: false, code: 'import-failed' })
    expect(await service.status()).toBeNull()
    vi.mocked(jar.jar.write).mockImplementationOnce(async (list) => {
      jar.set(list[0])
      return { written: 1, rejected: 1 }
    })
    await expect(service.import({ source })).resolves.toMatchObject({
      ok: true, status: { siteCount: 1 },
      summary: {
        importedCookies: 1, skippedCookies: 1, domains: ['example.com'],
        warnings: [{ code: 'write-rejected', count: 1 }],
      },
    })
    expect((await service.status())?.siteCount).toBe(1)
  } finally {
    cleanup()
  }
})

it('separates failed sites from refreshed sites on a partially rejected refresh', async () => {
  const rows = [cookie('example.com'), cookie('other.org')]
  const { service, source, jar, cleanup } = setup(rows)
  try {
    expect((await service.import({ source })).ok).toBe(true)
    rows[0] = cookie('example.com', 'updated')
    rows[1] = cookie('other.org', 'updated')
    vi.mocked(jar.jar.write).mockImplementationOnce(async (list) => {
      jar.set(list[0])
      return { written: 1, rejected: 1 }
    })
    await expect(service.refresh()).resolves.toMatchObject({
      ok: true, status: { siteCount: 2 },
      summary: {
        importedCookies: 1, skippedCookies: 1, domains: ['example.com'],
        refresh: { refreshedSites: ['example.com'], failedSites: ['other.org'], upToDateSites: [] },
      },
    })
  } finally {
    cleanup()
  }
})

it.each(['original', 'changed'])('does not report fully rejected writes as current for %s values', async (value) => {
  const rows = [cookie('example.com', 'original'), cookie('other.org', 'original')]
  const { service, source, jar, cleanup } = setup(rows)
  try {
    expect((await service.import({ source })).ok).toBe(true)
    rows[0] = cookie('example.com', value)
    rows[1] = cookie('other.org', value)
    vi.mocked(jar.jar.write).mockResolvedValueOnce({ written: 0, rejected: 2 })
    await expect(service.refresh()).resolves.toMatchObject({
      ok: true, summary: {
        importedCookies: 0, skippedCookies: 2,
        warnings: [{ code: 'write-rejected', count: 2 }],
        refresh: { failedSites: ['example.com', 'other.org'], upToDateSites: [], refreshedSites: [] },
      },
    })
    expect((await service.status())?.lastRefreshedAt).toBeUndefined()
  } finally {
    cleanup()
  }
})

it('returns an empty error for a site without cookies and forgets the record', async () => {
  const { service, source, cleanup } = setup([cookie('example.com')])
  try {
    const missing = await service.import({ source, sites: ['missing.test'] })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe('no-cookies')
    expect((await service.import({ source })).ok).toBe(true)
    await service.forget()
    expect(await service.status()).toBeNull()
    const refresh = await service.refresh()
    expect(refresh.ok).toBe(false)
    if (!refresh.ok) expect(refresh.code).toBe('no-refresh-source')
  } finally {
    cleanup()
  }
})

it('respects the selected sites for a file and leaves the browser import record unchanged', async () => {
  const { service, jar, dir, cleanup } = setup([])
  try {
    const file = join(dir, 'fixture.json')
    writeFileSync(file, JSON.stringify({
      cookies: [
        { ...cookie('.example.com', 'from-file'), hostOnly: false, expirationDate: 1_900_000_000 },
        cookie('other.org', 'outside-selection'),
      ],
    }))
    await expect(service.importFile(file, ['absent.test'])).resolves.toMatchObject({ ok: false, code: 'no-cookies' })
    expect(jar.jar.write).not.toHaveBeenCalled()
    await expect(service.importFile(file, ['example.com'])).resolves.toMatchObject({
      ok: true, status: null, summary: { importedCookies: 1, domains: ['example.com'] },
    })
    expect(jar.jar.write).toHaveBeenCalledWith([expect.objectContaining({ domain: '.example.com' })])
    expect(await service.status()).toBeNull()
  } finally {
    cleanup()
  }
})

it('cancels an in-flight import before any destination write', async () => {
  const started = Promise.withResolvers<void>()
  const barrier = Promise.withResolvers<void>()
  const { service, source, jar, cleanup } = setup([cookie('example.com')], async () => {
    started.resolve()
    await barrier.promise
  })
  try {
    const pending = service.import({ source })
    await started.promise
    service.cancel()
    barrier.resolve()
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'canceled' })
    expect(jar.jar.write).not.toHaveBeenCalled()
    expect(await service.status()).toBeNull()
  } finally {
    barrier.resolve()
    cleanup()
  }
})

it.each([true, false])('never reports a cancellation once a write has started (flush succeeds: %s)', async (succeeds) => {
  const { service, source, jar, cleanup } = setup([cookie('example.com')])
  const started = Promise.withResolvers<void>()
  const barrier = Promise.withResolvers<void>()
  vi.mocked(jar.jar.flush).mockImplementationOnce(async () => {
    started.resolve()
    await barrier.promise
    if (!succeeds) throw new Error('simulated flush failure')
  })
  try {
    const pending = service.import({ source })
    await started.promise
    service.cancel()
    barrier.resolve()
    expect(await pending).toMatchObject(succeeds
      ? { ok: true, summary: { importedCookies: 1 } }
      : { ok: false, code: 'import-failed' })
    expect(jar.jar.write).toHaveBeenCalledTimes(1)
  } finally {
    barrier.resolve()
    cleanup()
  }
})
