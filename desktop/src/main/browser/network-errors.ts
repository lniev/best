// Adapted from Orca MIT (desktop/third-party/orca-LICENSE.txt):
// src/main/browser/agent-browser/commands/agent-browser-navigation-settle.ts (abort detection).
export function isAbortedNavigationError(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const { code, errno } = error as { code?: unknown; errno?: unknown }
  return code === 'ERR_ABORTED' || errno === -3
}

const fallback = '网页加载失败，请检查地址和网络后重新加载。'
const reasons: [RegExp, string][] = [
  [/PROXY|TUNNEL|MANDATORY/, '代理连接失败，请检查代理设置后手动重试。'],
  [/INTERNET_DISCONNECTED|NETWORK_CHANGED/, '网络已断开，请检查网络后手动重试。'],
  [/NAME_NOT_RESOLVED|NAME_RESOLUTION/, '域名解析失败，请检查地址或网络。'],
  [/CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_FAILED|EMPTY_RESPONSE|ADDRESS_UNREACHABLE/,
    '无法连接到目标网站，请检查地址或网络后手动重试。'],
  [/TIMED_OUT/, '连接超时，请稍后手动重试。'],
  [/SSL|CERT|PRIVACY/, '网站证书无效或连接不安全，已阻止访问。'],
  [/BLOCKED|ADDRESS_INVALID|DISALLOWED|INVALID_URL|ACCESS_DENIED/, '该地址被阻止访问。'],
  [/REDIRECT/, '网页重定向异常。'],
]
// Chromium net errors are -100..-799 multiples of -100, plus -1, -2, -7, -21, -301.
const names: Record<number, string> = {
  1: 'CANCELLED', 2: 'FAILED', 3: 'ABORTED', 7: 'TIMED_OUT', 21: 'NETWORK_CHANGED',
  100: 'CONNECTION_CLOSED',
  101: 'CONNECTION_RESET', 102: 'CONNECTION_REFUSED', 103: 'CONNECTION_ABORTED',
  104: 'CONNECTION_FAILED', 105: 'NAME_NOT_RESOLVED', 106: 'INTERNET_DISCONNECTED',
  109: 'ADDRESS_UNREACHABLE', 118: 'CONNECTION_TIMED_OUT', 130: 'PROXY_CONNECTION_FAILED',
  137: 'NAME_RESOLUTION_FAILED', 138: 'NETWORK_ACCESS_DENIED', 200: 'CERT_COMMON_NAME_INVALID',
  201: 'CERT_DATE_INVALID', 202: 'CERT_AUTHORITY_INVALID', 300: 'INVALID_URL',
  301: 'DISALLOWED_URL_SCHEME', 302: 'INVALID_REDIRECT', 310: 'TOO_MANY_REDIRECTS',
  324: 'EMPTY_RESPONSE', 501: 'INSECURE_RESPONSE',
}
// Maps Chromium net error codes to a Chinese reason plus the ERR_ code.
export function networkError(code: number, reason?: string): { error: string; errorCode: string } {
  const short = Math.abs(code)
  const name = reason && /^ERR_[A-Z0-9_]+$/.test(reason)
    ? reason
    : 'ERR_' + (names[short] ?? 'FAILED')
  const error = `${reasons.find(([match]) => match.test(name))?.[1] ?? fallback}（${name}）`
  return { error, errorCode: name }
}
