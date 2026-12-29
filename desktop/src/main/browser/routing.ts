import type { SidebarBrowserState } from '@best/contracts'

export type ProxyConfig = NonNullable<SidebarBrowserState['library']>['proxy']
export type ProxyRule = { host: string; mode: 'manual' | 'direct'; server: string }
export type StoredProxyConfig = {
  mode: ProxyConfig['mode']
  server: string
  rules: ProxyRule[]
}

export const MAX_PROXY_RULES = 64
export const PROXY_ERROR =
  '请输入有效的代理地址（主机:端口，可选 http/https/socks5 前缀）'
export const PROXY_RULE_ERROR = '请输入有效的域名规则（合法主机名或 IPv4）'

const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

// Adapted from Orca 1.4.214 src/main/browser/sessions/proxy/browser-session-proxy.ts
// and src/main/network/proxy-session-apply.ts (MIT, desktop/third-party/orca-LICENSE.txt).
export function validateProxyServer(input: string): string {
  const raw = input.trim()
  if (!raw || raw.length > 300 || /[\p{Cc}\p{Cf}\p{Cs}\s]/u.test(raw))
    throw new Error(PROXY_ERROR)
  let scheme = 'http'
  let hostport = raw
  const schemeMatch = /^(https?|socks5):\/\//i.exec(raw)
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase()
    hostport = raw.slice(schemeMatch[0].length)
  } else if (raw.includes('://') || raw.includes('/')) {
    throw new Error(PROXY_ERROR)
  }
  if (!hostport || /[^A-Za-z0-9.:[\]-]/.test(hostport)) throw new Error(PROXY_ERROR)
  let host: string
  let portText: string
  const ipv6 = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(hostport)
  if (ipv6) {
    if (!ipv6[1] || !ipv6[1].includes(':')) throw new Error(PROXY_ERROR)
    host = '[' + ipv6[1] + ']'
    portText = ipv6[2]
    try {
      const parsed = new URL(`http://${host}:${portText}/`)
      if (!parsed.hostname.startsWith('[')) throw new Error(PROXY_ERROR)
    } catch {
      throw new Error(PROXY_ERROR)
    }
  } else {
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/.exec(hostport)
    if (!match) throw new Error(PROXY_ERROR)
    host = match[1]
    portText = match[2]
    if (
      host.length > 253 ||
      host
        .split('.')
        .some((label) => !HOST_LABEL.test(label))
    )
      throw new Error(PROXY_ERROR)
  }
  if (portText.length > 1 && portText.startsWith('0')) throw new Error(PROXY_ERROR)
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(PROXY_ERROR)
  return `${scheme}://${host}:${port}`
}

function pacProxyEntry(server: string): string {
  const normalized = validateProxyServer(server)
  const scheme = normalized.slice(0, normalized.indexOf('://'))
  const hostport = normalized.slice(scheme.length + 3)
  if (scheme === 'https') return `HTTPS ${hostport}`
  if (scheme === 'socks5') return `SOCKS5 ${hostport}`
  return `PROXY ${hostport}`
}

function validIpv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

export function validateRuleHost(input: string): string {
  if (typeof input !== 'string') throw new Error(PROXY_RULE_ERROR)
  const raw = input.trim()
  if (!raw || raw.length > 253 || /[\p{Cc}\p{Cf}\p{Cs}\s]/u.test(raw))
    throw new Error(PROXY_RULE_ERROR)
  let host = raw.toLowerCase()
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (!host || host.length > 253) throw new Error(PROXY_RULE_ERROR)
  const labels = host.split('.')
  if (labels.every((label) => /^\d+$/.test(label))) {
    if (!validIpv4(host)) throw new Error(PROXY_RULE_ERROR)
    return host
  }
  if (labels.some((label) => !HOST_LABEL.test(label))) throw new Error(PROXY_RULE_ERROR)
  return host
}

export function normalizeRules(input: unknown): ProxyRule[] {
  if (!Array.isArray(input) || input.length > MAX_PROXY_RULES)
    throw new Error(PROXY_RULE_ERROR)
  const seen = new Set<string>()
  const rules: ProxyRule[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error(PROXY_RULE_ERROR)
    const keys = Object.keys(item)
    if (keys.some((key) => key !== 'host' && key !== 'mode' && key !== 'server'))
      throw new Error(PROXY_RULE_ERROR)
    const { host, mode, server } = item as { host?: unknown; mode?: unknown; server?: unknown }
    const normalizedHost = validateRuleHost(host as string)
    if (mode !== 'direct' && mode !== 'manual') throw new Error(PROXY_RULE_ERROR)
    if (seen.has(normalizedHost)) throw new Error(PROXY_RULE_ERROR)
    seen.add(normalizedHost)
    if (mode === 'manual') {
      if (typeof server !== 'string') throw new Error(PROXY_ERROR)
      rules.push({ host: normalizedHost, mode, server: validateProxyServer(server) })
    } else {
      rules.push({ host: normalizedHost, mode, server: '' })
    }
  }
  return rules
}

// Rules apply only in manual/direct mode; system mode keeps but suspends them.
export function normalizeProxy(
  input: unknown,
  existing: ProxyRule[] = [],
): StoredProxyConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(PROXY_ERROR)
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) throw new Error(PROXY_ERROR)
  const { mode, server, rules } = input as {
    mode?: unknown
    server?: unknown
    rules?: unknown
  }
  if (mode !== undefined && mode !== 'system' && mode !== 'direct' && mode !== 'manual')
    throw new Error(PROXY_ERROR)
  if (server !== undefined && typeof server !== 'string') throw new Error(PROXY_ERROR)
  const normalizedRules = rules === undefined ? copyRules(existing) : normalizeRules(rules)
  if (mode === 'system' || mode === 'direct')
    return { mode, server: '', rules: normalizedRules }
  if (mode !== 'manual' || typeof server !== 'string') throw new Error(PROXY_ERROR)
  return { mode: 'manual', server: validateProxyServer(server), rules: normalizedRules }
}

export function copyRules(rules: ProxyRule[]): ProxyRule[] {
  return rules.map((rule) => ({ ...rule }))
}

export function ruleKey(rules: ProxyRule[]): string {
  return JSON.stringify(rules)
}

export function proxyKey(config: StoredProxyConfig): string {
  return `${config.mode}\0${config.server}\0${ruleKey(config.rules)}`
}

export function sameProxy(a: StoredProxyConfig, b: StoredProxyConfig): boolean {
  return proxyKey(a) === proxyKey(b)
}

export function buildPac(config: StoredProxyConfig): string | undefined {
  if (config.mode === 'system') return undefined
  if (config.mode === 'manual' && config.rules.length === 0) return undefined
  const fallback =
    config.mode === 'manual' ? pacProxyEntry(config.server) : 'DIRECT'
  const rules = [...config.rules]
    .sort((a, b) => {
      const depth = b.host.split('.').length - a.host.split('.').length
      if (depth) return depth
      if (a.host.length !== b.host.length) return b.host.length - a.host.length
      return a.host < b.host ? -1 : a.host > b.host ? 1 : 0
    })
    .map((rule) => ({
      host: rule.host,
      result: rule.mode === 'manual' ? pacProxyEntry(rule.server) : 'DIRECT',
    }))
  const data = JSON.stringify({ rules, fallback })
  const script = `function FindProxyForURL(url, host) {
  if (typeof host !== "string") host = "";
  host = host.toLowerCase();
  if (!host) { try { host = String(new URL(url).hostname).toLowerCase(); } catch (e) {} }
  var data = ${data};
  var bare = host.charAt(0) === "[" ? host.slice(1, -1) : host;
  if (bare === "localhost" || (bare.length > 10 && bare.slice(-10) === ".localhost") || /^127\\./.test(bare) || bare === "::" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") return "DIRECT";
  if (bare.charAt(0) === ":" && /^:0*$/.test(bare.slice(1))) return "DIRECT";
  var candidates = bare !== host ? [bare, host] : [host];
  var rules = data.rules;
  for (var j = 0; j < candidates.length; j++) {
    var target = candidates[j];
    if (target.slice(-1) === ".") target = target.slice(0, -1);
    for (var i = 0; i < rules.length; i++) {
      var h = rules[i].host;
      if (target === h || (target.length > h.length && target.slice(-h.length - 1) === "." + h)) return rules[i].result;
    }
  }
  return data.fallback;
}`
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return 'data:application/x-ns-proxy-autoconfig;base64,' + encoded
}

export function electronProxyConfig(config: StoredProxyConfig): {
  mode: 'system' | 'direct' | 'fixed_servers' | 'pac_script'
  proxyRules?: string
  pacScript?: string
} {
  if (config.mode === 'system') return { mode: 'system' }
  if (config.mode === 'direct') {
    const pacScript = buildPac(config)
    if (pacScript) return { mode: 'pac_script', pacScript }
    return { mode: 'direct' }
  }
  const pacScript = buildPac(config)
  if (pacScript) return { mode: 'pac_script', pacScript }
  return { mode: 'fixed_servers', proxyRules: validateProxyServer(config.server) }
}
