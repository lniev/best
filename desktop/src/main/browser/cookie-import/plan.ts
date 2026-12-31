import { cookieIdentity, isGoogleIntegrityCookie, siteOfHost } from './sites'
import type { SourceCookie } from './types'

export type CookiePlanSkip = {
  expired: number
  invalid: number
  googleIntegrity: number
  invalidHost: number
}

export function cookieSlot(cookie: SourceCookie): string {
  return cookieIdentity(cookie)
}

function hasBadCookieChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127 || code === 59) return true
  }
  return false
}

function validCookieText(value: string): boolean {
  if (hasBadCookieChars(value)) return false
  if (/^[ \t]|[ \t]$/.test(value)) return false
  return true
}

function validCookiePair(cookie: SourceCookie): boolean {
  if (!cookie.name || hasBadCookieChars(cookie.name) || cookie.name.includes('=')) return false
  if (hasBadCookieChars(cookie.value) || /^[ \t]|[ \t]$/.test(cookie.name) || /^[ \t]|[ \t]$/.test(cookie.value)) return false
  if (Buffer.byteLength(cookie.name) + Buffer.byteLength(cookie.value) > 4096) return false
  if (cookie.name.startsWith('__Host-')) {
    if (!cookie.secure || !cookie.hostOnly || (cookie.path || '/') !== '/') return false
  }
  if (cookie.name.startsWith('__Secure-') && !cookie.secure) return false
  return validCookieText(cookie.name) && validCookieText(cookie.value)
}

function validCookieDomain(cookie: SourceCookie): boolean {
  const host = cookie.domain.startsWith('.') ? cookie.domain.slice(1) : cookie.domain
  return siteOfHost(host) !== null
}

export function planCookieWrites(cookies: SourceCookie[], nowSeconds: number): {
  writes: SourceCookie[]
  skipped: CookiePlanSkip
} {
  const skipped: CookiePlanSkip = { expired: 0, invalid: 0, googleIntegrity: 0, invalidHost: 0 }
  const slots = new Map<string, SourceCookie>()
  for (const cookie of cookies) {
    if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSeconds) {
      skipped.expired += 1
      continue
    }
    if (isGoogleIntegrityCookie(cookie.name, cookie.domain)) {
      skipped.googleIntegrity += 1
      continue
    }
    if (!validCookiePair(cookie)) {
      skipped.invalid += 1
      continue
    }
    if (!validCookieDomain(cookie)) {
      skipped.invalidHost += 1
      continue
    }
    slots.set(cookieSlot(cookie), cookie)
  }
  return { writes: [...slots.values()], skipped }
}
