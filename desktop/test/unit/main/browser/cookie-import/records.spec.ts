import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  changedSites,
  createCookieRecordStore,
  fingerprintCookie,
  fingerprintCookies,
  type CookieImportRecord,
} from '../../../../../src/main/browser/cookie-import/records'
import type { JarCookie } from '../../../../../src/main/browser/cookie-import/types'

function cookie(overrides: Partial<JarCookie> = {}): JarCookie {
  return {
    name: 'sid', value: 'secret-value', domain: 'example.com', hostOnly: true,
    path: '/', secure: true, httpOnly: true, sameSite: 'lax', ...overrides,
  }
}

function recordFor(current: JarCookie[]): CookieImportRecord {
  const sites = Object.fromEntries([...fingerprintCookies(current).entries()].map(([site, cookies]) => [
    site, { importedAt: 1, cookies },
  ]))
  return {
    version: 1, source: { family: 'chrome', profile: 'Default', name: 'Default' },
    fullImportAt: 1, sites,
  }
}

it('stores only a short value hash in fingerprints', () => {
  const fingerprint = fingerprintCookie(cookie())
  expect(fingerprint.valueHash).toMatch(/^[A-Za-z0-9_-]{16}$/)
  expect(JSON.stringify(fingerprint)).not.toContain('secret-value')
})

it('detects changed, removed and newly added host-only cookies', () => {
  const record = recordFor([cookie()])
  expect(changedSites(record, [cookie()], 1000)).toEqual([])
  expect(changedSites(record, [cookie({ value: 'new-value' })], 1000)).toEqual(['example.com'])
  expect(changedSites(record, [], 1000)).toEqual(['example.com'])
  expect(changedSites(record, [cookie(), cookie({ name: 'new-login' })], 1000)).toEqual(['example.com'])
})

it('compares matching names in each partition independently across a record reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-record-partitions-'))
  const store = createCookieRecordStore(join(dir, 'record.json'))
  const first = cookie({ partitionKey: { topLevelSite: 'https://a.test', hasCrossSiteAncestor: true } })
  const second = cookie({ partitionKey: { topLevelSite: 'https://b.test', hasCrossSiteAncestor: true } })
  try {
    await store.write(recordFor([first, second]))
    const saved = await store.read()
    if (!saved) throw new Error('missing record')
    expect(changedSites(saved, [second, first], 1000)).toEqual([])
    expect(changedSites(saved, [second], 1000)).toEqual(['example.com'])
    expect(changedSites(saved, [{ ...first, value: 'local' }, second], 1000)).toEqual(['example.com'])
    expect(changedSites(saved, [cookie(), second], 1000)).toEqual(['example.com'])
    const nested = cookie({ partitionKey: { topLevelSite: 'https://a.test', hasCrossSiteAncestor: false } })
    expect(changedSites(saved, [nested, second], 1000)).toEqual(['example.com'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('writes a private atomic record, ignores corrupt files and forgets with a generation bump', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-record-test-'))
  const file = join(dir, 'record.json')
  try {
    const store = createCookieRecordStore(file)
    const record = recordFor([cookie()])
    await store.write(record)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(record)
    expect(readFileSync(file, 'utf8')).not.toContain('secret-value')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(store.generation()).toBe(1)
    expect((await store.read())?.source.family).toBe('chrome')
    writeFileSync(file, '{broken')
    expect(await store.read()).toBeNull()
    await store.forget()
    expect(store.generation()).toBe(2)
    expect(await store.read()).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
