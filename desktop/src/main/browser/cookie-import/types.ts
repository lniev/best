import type {
  BrowserCookieFamily,
  BrowserCookieImportStatus,
  BrowserCookieImportSummary,
  BrowserCookieImportWarning,
  BrowserCookieSite,
  BrowserCookieSource,
  BrowserCookieSourceRef,
} from '@best/contracts'

export type SameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict'
export type CookiePriority = 'Low' | 'Medium' | 'High'
export type CookiePartitionKey = { topLevelSite: string; hasCrossSiteAncestor: boolean }
export type ChromiumKey = {
  mode: 'aes-128-cbc' | 'aes-256-gcm'
  keysByVersion: Record<string, Buffer>
  hostVerifiedKeysByVersion?: Record<string, Buffer>
  fallbackCbcKeysByVersion?: Record<string, Buffer>
  portalKeys?: Buffer[]
}

export type SourceCookie = {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite: SameSite
  expirationDate?: number
  partitionKey?: CookiePartitionKey
  priority?: CookiePriority
}

export type JarCookie = SourceCookie & { session?: boolean }
export type CookieImportWarning = BrowserCookieImportWarning

export type SourceRead = {
  cookies: SourceCookie[]
  warnings: BrowserCookieImportWarning[]
  meta?: { label: string; profileName: string }
}

export type CookieImportErrorCode =
  | 'browser-not-found'
  | 'profile-not-found'
  | 'database-not-found'
  | 'database-copy-failed'
  | 'database-changed'
  | 'permission-denied'
  | 'safari-full-disk-access'
  | 'keychain-denied'
  | 'no-cookies'
  | 'all-cookies-expired'
  | 'canceled'
  | 'blocked'
  | 'no-refresh-source'
  | 'not-authorized'
  | 'import-failed'

export class CookieImportError extends Error {
  constructor(
    readonly code: CookieImportErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CookieImportError'
  }
}

export type { BrowserCookieFamily, BrowserCookieImportStatus, BrowserCookieImportSummary, BrowserCookieImportWarning, BrowserCookieSite, BrowserCookieSource, BrowserCookieSourceRef }
