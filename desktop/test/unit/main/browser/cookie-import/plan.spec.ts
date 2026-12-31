import { expect, it } from 'vitest'
import { planCookieWrites } from '../../../../../src/main/browser/cookie-import/plan'
import type { SourceCookie } from '../../../../../src/main/browser/cookie-import/types'

const base: SourceCookie = {
  name: 'session',
  value: 'value',
  domain: 'example.com',
  hostOnly: true,
  path: '/',
  secure: true,
  httpOnly: true,
  sameSite: 'lax',
}

function cookie(overrides: Partial<SourceCookie> = {}): SourceCookie {
  return { ...base, ...overrides }
}

it('keeps session cookies and drops expired and invalid cookies', () => {
  const plan = planCookieWrites([
    cookie(),
    cookie({ name: 'expired', expirationDate: 100 }),
    cookie({ name: 'bad\nname' }),
    cookie({ name: 'bad-domain', domain: 'not a host' }),
  ], 1000)
  expect(plan.writes.map((item) => item.name)).toEqual(['session'])
  expect(plan.skipped.expired).toBe(1)
  expect(plan.skipped.invalid).toBe(1)
  expect(plan.skipped.invalidHost).toBe(1)
})

it('enforces __Host- and __Secure- prefix constraints', () => {
  const plan = planCookieWrites([
    cookie({ name: '__Host-ok' }),
    cookie({ name: '__Host-bad-domain', hostOnly: false, domain: '.example.com' }),
    cookie({ name: '__Host-bad-path', path: '/a' }),
    cookie({ name: '__Host-insecure', secure: false }),
    cookie({ name: '__Secure-ok' }),
    cookie({ name: '__Secure-bad', secure: false }),
  ], 1000)
  expect(plan.writes.map((item) => item.name)).toEqual(['__Host-ok', '__Secure-ok'])
  expect(plan.skipped.invalid).toBe(4)
})

it('skips Google integrity cookies only on Google domains', () => {
  const plan = planCookieWrites([
    cookie({ name: 'SIDCC', domain: '.google.com', hostOnly: false }),
    cookie({ name: 'AEC', domain: 'accounts.google.com' }),
    cookie({ name: 'AEC', domain: '.example.com', hostOnly: false }),
  ], 1000)
  expect(plan.writes.map((item) => item.name)).toEqual(['AEC'])
  expect(plan.skipped.googleIntegrity).toBe(2)
})

it('deduplicates the same cookie slot and keeps the last row', () => {
  const plan = planCookieWrites([
    cookie({ value: 'old' }),
    cookie({ value: 'new' }),
  ], 1000)
  expect(plan.writes).toHaveLength(1)
  expect(plan.writes[0].value).toBe('new')
})
