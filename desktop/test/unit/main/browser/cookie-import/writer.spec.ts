import { expect, it } from 'vitest'
import { fromCdpCookie, toCdpCookie } from '../../../../../src/main/browser/cookie-import/writer'

it('maps host-only, partitioned and same-site cookie attributes to CDP', () => {
  const cookie = toCdpCookie({
    name: 'sid', value: 'secret', domain: 'example.com', hostOnly: true,
    path: '/a', secure: true, httpOnly: true, sameSite: 'strict',
    expirationDate: 1_900_000_000,
  })
  expect(cookie).toMatchObject({
    url: 'https://example.com/', name: 'sid', value: 'secret', path: '/a',
    secure: true, httpOnly: true, sameSite: 'Strict', expires: 1_900_000_000,
  })
  expect(cookie).not.toHaveProperty('domain')
  const domainCookie = toCdpCookie({
    name: 'sid', value: 'secret', domain: '.example.com', hostOnly: false,
    path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction',
    partitionKey: { topLevelSite: 'https://top.test', hasCrossSiteAncestor: true },
  })
  expect(domainCookie).toMatchObject({
    domain: '.example.com',
    sameSite: 'None',
    partitionKey: { topLevelSite: 'https://top.test', hasCrossSiteAncestor: true },
  })
  expect(domainCookie).not.toHaveProperty('expires')
})

it('maps CDP cookie responses back to the record shape', () => {
  const cookie = fromCdpCookie({
    name: 'sid', value: 'secret', domain: '.example.com', path: '/',
    expires: -1, session: true, secure: true, httpOnly: true, sameSite: 'Lax',
    partitionKey: { topLevelSite: 'https://top.test', hasCrossSiteAncestor: false },
  })
  expect(cookie).toMatchObject({
    name: 'sid', domain: '.example.com', hostOnly: false, sameSite: 'lax', session: true,
    partitionKey: { topLevelSite: 'https://top.test', hasCrossSiteAncestor: false },
  })
  expect(cookie?.expirationDate).toBeUndefined()
})
