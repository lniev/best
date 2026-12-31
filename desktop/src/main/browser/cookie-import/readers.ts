import { readChromiumCookies } from './chromium'
import { readFirefoxCookies } from './firefox'
import { readSafariCookies } from './safari'
import { resolveCookieSource, type SourceDiscoveryOptions } from './sources'
import type { BrowserCookieSourceRef, SourceRead } from './types'

export async function readCookieSource(
  ref: BrowserCookieSourceRef,
  options: SourceDiscoveryOptions & { now?: () => number } = {},
): Promise<SourceRead> {
  const source = await resolveCookieSource(ref, options)
  if (source.kind === 'chromium') return readChromiumCookies(source, { now: options.now })
  if (source.kind === 'firefox') return readFirefoxCookies(source, { now: options.now })
  return readSafariCookies(source, { now: options.now })
}
