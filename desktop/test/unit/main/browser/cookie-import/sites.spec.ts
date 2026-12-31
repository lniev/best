import { expect, it } from 'vitest'
import { cookieMatchesSites, siteCounts, siteOfHost } from '../../../../../src/main/browser/cookie-import/sites'

it('groups hosts by a small public-suffix-aware registrable domain', () => {
  expect(siteOfHost('www.example.com')).toBe('example.com')
  expect(siteOfHost('accounts.google.com')).toBe('google.com')
  expect(siteOfHost('www.example.co.uk')).toBe('example.co.uk')
  expect(siteOfHost('app.github.io')).toBe('app.github.io')
  expect(siteOfHost('.example.com')).toBe('example.com')
  expect(siteOfHost('localhost')).toBe('localhost')
  expect(siteOfHost('127.0.0.1')).toBe('127.0.0.1')
  expect(siteOfHost('bad host')).toBeNull()
  expect(siteOfHost('')).toBeNull()
})

it('matches subdomains and counts only unexpired cookies', () => {
  const sites = new Set(['example.com'])
  expect(cookieMatchesSites({
    name: 'a', value: 'b', domain: '.www.example.com', hostOnly: false,
    path: '/', secure: true, httpOnly: true, sameSite: 'lax',
  }, sites)).toBe(true)
  expect(siteCounts([
    { domain: 'www.example.com', expirationDate: 2000 },
    { domain: 'example.com', expirationDate: 2000 },
    { domain: 'other.org', expirationDate: 2000 },
    { domain: 'expired.org', expirationDate: 1 },
  ], 1000)).toEqual([
    { site: 'example.com', cookies: 2 },
    { site: 'other.org', cookies: 1 },
  ])
})
