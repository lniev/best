import { listChromiumSites } from './chromium'
import { listFirefoxSites } from './firefox'
import { parseBinaryCookies } from './safari'
import { resolveCookieSource, type SourceDiscoveryOptions } from './sources'
import { siteCounts } from './sites'
import type { BrowserCookieSite, BrowserCookieSourceRef } from './types'
import { readFileSync } from 'node:fs'
import { CookieImportError } from './types'

export async function listCookieSourceSites(
  ref: BrowserCookieSourceRef,
  options: SourceDiscoveryOptions & { now?: () => number } = {},
): Promise<BrowserCookieSite[]> {
  const source = await resolveCookieSource(ref, options)
  const now = options.now?.() ?? Date.now()
  if (source.kind === 'chromium') return listChromiumSites(source, { now: () => now })
  if (source.kind === 'firefox') return listFirefoxSites(source, { now: () => now })
  let buffer: Buffer
  try {
    buffer = readFileSync(source.cookiesPath)
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined
    if (code === 'EACCES' || code === 'EPERM') {
      throw new CookieImportError(
        'safari-full-disk-access',
        'macOS 拒绝访问 Safari 的 Cookie。请在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”中允许 Everon，然后重启 Everon。',
      )
    }
    throw new CookieImportError('import-failed', '无法读取 Safari 的 Cookie。')
  }
  return siteCounts(parseBinaryCookies(buffer), now / 1000)
}
