import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  BrowserCookieFamily,
  BrowserCookieSource,
  BrowserCookieSourceRef,
} from './types'
import { CookieImportError } from './types'
import { installedBrowserFamilies } from '../installed-browsers'

export type SourceDiscoveryOptions = {
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
}

export type SourceListOptions = SourceDiscoveryOptions & { includeUnavailable?: boolean }

// Only the picker requests diagnostics. Never expose a filesystem path or an
// OS error message, and never synthesize a selectable profile for an app.
class SourceStatus {
  reason: NonNullable<BrowserCookieSource['unavailable']> = 'no-profile'

  record(error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    if (code === 'EPERM' || code === 'EACCES') this.reason = 'permission-denied'
    else if (this.reason !== 'permission-denied') this.reason = 'read-failed'
  }

  checkDirectory(path: string) {
    try {
      if (!statSync(path).isDirectory()) {
        if (this.reason !== 'permission-denied') this.reason = 'read-failed'
        return
      }
      accessSync(path, constants.R_OK | constants.X_OK)
    } catch (error) {
      this.record(error)
    }
  }
}

export type ResolvedCookieSource = {
  family: BrowserCookieFamily
  label: string
  profile: string
  profileName: string
  kind: 'chromium' | 'firefox' | 'safari'
  cookiesPath: string
  profileDir?: string
  platform?: NodeJS.Platform
  localStatePath?: string
  keyProvider?: 'mac-keychain' | 'windows-dpapi' | 'linux-secret-service'
  keychainIdentifier?: string
  keychain?: { service: string; account: string }
}

type ChromiumDefinition = {
  family: Exclude<BrowserCookieFamily, 'firefox' | 'safari'>
  label: string
  macRoot: string
  winRoot?: string
  linuxRoots?: string[]
  secretServiceApp?: string
  keychainService: string
  keychainAccount: string
}

const CHROMIUM_BROWSERS: ChromiumDefinition[] = [
  {
    family: 'chrome', label: 'Google Chrome', macRoot: 'Google/Chrome',
    winRoot: 'Google/Chrome/User Data', linuxRoots: ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable'],
    secretServiceApp: 'chrome', keychainService: 'Chrome Safe Storage', keychainAccount: 'Chrome',
  },
  {
    family: 'edge', label: 'Microsoft Edge', macRoot: 'Microsoft Edge',
    winRoot: 'Microsoft/Edge/User Data', linuxRoots: ['microsoft-edge', 'microsoft-edge-beta'],
    secretServiceApp: 'chromium', keychainService: 'Microsoft Edge Safe Storage', keychainAccount: 'Microsoft Edge',
  },
  {
    family: 'arc', label: 'Arc', macRoot: 'Arc/User Data', winRoot: 'Arc/User Data',
    secretServiceApp: 'arc', keychainService: 'Arc Safe Storage', keychainAccount: 'Arc',
  },
  {
    family: 'brave', label: 'Brave', macRoot: 'BraveSoftware/Brave-Browser',
    winRoot: 'BraveSoftware/Brave-Browser/User Data', linuxRoots: ['BraveSoftware/Brave-Browser'],
    secretServiceApp: 'brave', keychainService: 'Brave Safe Storage', keychainAccount: 'Brave',
  },
  {
    family: 'chromium', label: 'Chromium', macRoot: 'Chromium',
    winRoot: 'Chromium/User Data', linuxRoots: ['chromium', 'chromium-browser'],
    secretServiceApp: 'chromium', keychainService: 'Chromium Safe Storage', keychainAccount: 'Chromium',
  },
  {
    family: 'vivaldi', label: 'Vivaldi', macRoot: 'Vivaldi',
    winRoot: 'Vivaldi/User Data', linuxRoots: ['vivaldi'],
    secretServiceApp: 'vivaldi', keychainService: 'Vivaldi Safe Storage', keychainAccount: 'Vivaldi',
  },
]

const LABELS: Record<BrowserCookieFamily, string> = {
  chrome: 'Google Chrome',
  edge: 'Microsoft Edge',
  arc: 'Arc',
  brave: 'Brave',
  chromium: 'Chromium',
  vivaldi: 'Vivaldi',
  firefox: 'Firefox',
  safari: 'Safari',
}

export function browserLabel(family: BrowserCookieFamily) {
  return LABELS[family]
}

function defaultHome(options: SourceDiscoveryOptions) {
  return options.home ?? options.env?.HOME ?? options.env?.USERPROFILE ?? homedir()
}

function platformOf(options: SourceDiscoveryOptions) {
  return options.platform ?? process.platform
}

export function supportedCookiePlatform(platform: NodeJS.Platform) {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux'
}

function safeProfileId(id: string) {
  return id.length > 0 && id.length <= 256 && id !== '.' && id !== '..' &&
    !/[/\\\0]/.test(id) && !id.includes('..')
}

function inside(root: string, child: string) {
  const rel = relative(resolve(root), resolve(child))
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel))
}

function cookiePathInProfile(profileRoot: string) {
  const network = join(profileRoot, 'Network', 'Cookies')
  if (existsSync(network)) return network
  const legacy = join(profileRoot, 'Cookies')
  if (existsSync(legacy)) return legacy
  return null
}

function readJson(path: string, status?: SourceStatus): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    status?.record(error)
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function chromiumRoots(def: ChromiumDefinition, options: SourceDiscoveryOptions): string[] {
  const platform = platformOf(options)
  const home = defaultHome(options)
  const roots: string[] = []
  if (platform === 'darwin') {
    roots.push(join(home, 'Library', 'Application Support', def.macRoot))
  } else if (platform === 'win32') {
    const local = options.env?.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    if (def.winRoot) roots.push(join(local, def.winRoot))
  } else if (platform === 'linux') {
    const config = options.env?.XDG_CONFIG_HOME ?? join(home, '.config')
    for (const root of def.linuxRoots ?? []) roots.push(join(config, root))
    const flatpak: Partial<Record<BrowserCookieFamily, string>> = {
      chrome: 'com.google.Chrome/config/google-chrome',
      edge: 'com.microsoft.Edge/config/microsoft-edge',
      brave: 'com.brave.Browser/config/BraveSoftware/Brave-Browser',
      chromium: 'com.chromium.Chromium/config/chromium',
      vivaldi: 'com.vivaldi.Vivaldi/config/vivaldi',
    }
    const flatpakRoot = flatpak[def.family]
    if (flatpakRoot) roots.push(join(home, '.var', 'app', flatpakRoot))
  }
  return [...new Set(roots)]
}

function chromiumProfiles(def: ChromiumDefinition, options: SourceDiscoveryOptions, status?: SourceStatus): {
  profiles: { id: string; name: string }[]
  selectedProfile?: string
  byId: Map<string, { name: string; cookiesPath: string }>
} {
  const roots = chromiumRoots(def, options).filter((root) => existsSync(root))
  if (roots.length === 0) return { profiles: [], byId: new Map() }
  const byId = new Map<string, { name: string; cookiesPath: string }>()
  const preferred: string[] = []
  for (const root of roots) {
    const localState = asRecord(readJson(join(root, 'Local State'), status))
    const profileState = asRecord(localState?.profile)
    const infoCache = asRecord(profileState?.info_cache)
    if (infoCache) {
      for (const [directory, raw] of Object.entries(infoCache)) {
        if (!safeProfileId(directory) || byId.has(directory)) continue
        const info = asRecord(raw)
        const cookiesPath = cookiePathInProfile(join(root, directory))
        if (!cookiesPath) continue
        const rawName = typeof info?.name === 'string' ? info.name.trim() : ''
        byId.set(directory, { name: rawName || directory, cookiesPath })
      }
    }
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !safeProfileId(entry.name) || byId.has(entry.name)) continue
        const cookiesPath = cookiePathInProfile(join(root, entry.name))
        if (cookiesPath) byId.set(entry.name, { name: entry.name, cookiesPath })
      }
    } catch (error) { status?.record(error) }
    preferred.push(
      ...(Array.isArray(profileState?.last_active_profiles)
        ? profileState.last_active_profiles.filter((item): item is string => typeof item === 'string')
        : []),
      ...(typeof profileState?.last_used === 'string' ? [profileState.last_used] : []),
    )
  }
  const counts = new Map<string, number>()
  for (const { name } of byId.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
  const used = new Map<string, number>()
  const profiles = [...byId.entries()].map(([id, value]) => {
    let name = value.name
    if ((counts.get(name) ?? 0) > 1) {
      const next = (used.get(name) ?? 0) + 1
      used.set(name, next)
      name = `${next}. ${name}`
    }
    return { id, name }
  })
  const selectedProfile = preferred.find((id, index) => preferred.indexOf(id) === index && byId.has(id))
  return { profiles, selectedProfile: selectedProfile ?? profiles[0]?.id, byId }
}

function resolveChromium(
  def: ChromiumDefinition,
  options: SourceDiscoveryOptions,
  profile: string,
): ResolvedCookieSource | null {
  if (!safeProfileId(profile)) return null
  const profiles = chromiumProfiles(def, options)
  const name = profiles.byId.get(profile)?.name ?? profile
  const cookiesPath = profiles.byId.get(profile)?.cookiesPath
  if (!cookiesPath) return null
  const platform = platformOf(options)
  const roots = chromiumRoots(def, options).filter((root) => inside(root, cookiesPath))
  return {
    family: def.family,
    label: def.label,
    profile,
    profileName: name,
    kind: 'chromium',
    cookiesPath,
    profileDir: basename(dirname(cookiesPath)) === 'Network' ? dirname(dirname(cookiesPath)) : dirname(cookiesPath),
    platform,
    ...(platform === 'darwin'
      ? { keyProvider: 'mac-keychain' as const, keychain: { service: def.keychainService, account: def.keychainAccount } }
      : platform === 'win32'
        ? { keyProvider: 'windows-dpapi' as const, localStatePath: join(roots[0]!, 'Local State') }
        : {
            keyProvider: 'linux-secret-service' as const,
            keychainIdentifier: def.secretServiceApp ?? def.family,
            localStatePath: join(roots[0]!, 'Local State'),
          }),
  }
}

type FirefoxProfile = { id: string; name: string; folder: string; cookiesPath: string }

function parseIni(text: string): Array<Record<string, string>> {
  const sections: Array<Record<string, string>> = []
  let current: Record<string, string> | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      current = {}
      sections.push(current)
      current.__section = line.slice(1, -1)
      continue
    }
    if (!current) continue
    const index = line.indexOf('=')
    if (index > 0) current[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
  }
  return sections
}

function firefoxRoots(options: SourceDiscoveryOptions): string[] {
  const platform = platformOf(options)
  const home = defaultHome(options)
  if (platform === 'darwin') return [join(home, 'Library', 'Application Support', 'Firefox')]
  if (platform === 'win32') {
    return [join(options.env?.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Mozilla', 'Firefox')]
  }
  if (platform === 'linux') {
    return [
      join(home, '.mozilla', 'firefox'),
      join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
      join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
    ]
  }
  return []
}

function firefoxProfiles(options: SourceDiscoveryOptions, status?: SourceStatus): { profiles: FirefoxProfile[]; selectedProfile?: string } {
  const roots = firefoxRoots(options).filter((root) => existsSync(root))
  if (roots.length === 0) return { profiles: [] }
  const candidates: FirefoxProfile[] = []
  const add = (folder: string, name: string) => {
    if (!roots.some((root) => inside(root, folder))) return
    try {
      if (!statSync(folder).isDirectory()) return
    } catch (error) { status?.record(error); return }
    const cookiesPath = join(folder, 'cookies.sqlite')
    if (!existsSync(cookiesPath)) return
    const id = basename(folder)
    if (!safeProfileId(id) || candidates.some((item) => item.id === id)) return
    candidates.push({ id, name: name.trim() || id, folder, cookiesPath })
  }
  let defaultEntry: string | undefined
  for (const root of roots) {
    const ini = join(root, 'profiles.ini')
    if (existsSync(ini)) {
      let text = ''
      try { text = readFileSync(ini, 'utf8') } catch (error) { status?.record(error) }
      for (const section of parseIni(text)) {
        if (typeof section.path !== 'string') continue
        const isRelative = section.isrelative !== '0'
        const folder = isRelative ? resolve(root, section.path) : resolve(section.path)
        add(folder, section.name ?? '')
      }
      if (!defaultEntry) {
        try {
          const section = parseIni(text).find((item) => item.default === '1')
          if (section?.path) defaultEntry = basename(section.path)
        } catch { /* ignore */ }
      }
    }
    if (candidates.length === 0) {
      try {
        for (const entry of readdirSync(join(root, 'Profiles'), { withFileTypes: true })) {
          if (entry.isDirectory()) add(join(root, 'Profiles', entry.name), entry.name)
        }
      } catch (error) { status?.record(error) }
    }
  }
  return {
    profiles: candidates,
    selectedProfile: defaultEntry && candidates.some((item) => item.id === defaultEntry)
      ? defaultEntry
      : candidates[0]?.id,
  }
}

function safariCookiePath(home: string) {
  const container = join(
    home, 'Library', 'Containers', 'com.apple.Safari', 'Data',
    'Library', 'Cookies', 'Cookies.binarycookies',
  )
  if (existsSync(container)) return container
  const legacy = join(home, 'Library', 'Cookies', 'Cookies.binarycookies')
  return existsSync(legacy) ? legacy : null
}

export async function detectCookieSources(options: SourceListOptions = {}): Promise<BrowserCookieSource[]> {
  if (!supportedCookiePlatform(platformOf(options))) return []
  const home = defaultHome(options)
  const sources: BrowserCookieSource[] = []
  const installed = options.includeUnavailable ? installedBrowserFamilies(options) : undefined
  function unavailable(family: BrowserCookieFamily, status: SourceStatus, roots: string[]) {
    // existsSync also returns false on denied access. For installed apps
    // without results, distinguish a missing directory from a blocked one.
    for (const root of roots) status.checkDirectory(root)
    sources.push({ family, label: LABELS[family], profiles: [], unavailable: status.reason })
  }
  for (const def of CHROMIUM_BROWSERS) {
    const status = installed?.has(def.family) ? new SourceStatus() : undefined
    const found = chromiumProfiles(def, options, status)
    if (found.profiles.length === 0) {
      if (status) unavailable(def.family, status, chromiumRoots(def, options))
      continue
    }
    sources.push({
      family: def.family,
      label: def.label,
      profiles: found.profiles,
      ...(found.selectedProfile ? { selectedProfile: found.selectedProfile } : {}),
    })
  }
  const firefoxStatus = installed?.has('firefox') ? new SourceStatus() : undefined
  const firefox = firefoxProfiles(options, firefoxStatus)
  if (firefox.profiles.length > 0) {
    sources.push({
      family: 'firefox',
      label: LABELS.firefox,
      profiles: firefox.profiles.map(({ id, name }) => ({ id, name })),
      ...(firefox.selectedProfile ? { selectedProfile: firefox.selectedProfile } : {}),
    })
  } else if (firefoxStatus) {
    unavailable('firefox', firefoxStatus, firefoxRoots(options))
  }
  if (platformOf(options) === 'darwin' && safariCookiePath(home)) {
    sources.push({
      family: 'safari',
      label: LABELS.safari,
      profiles: [{ id: 'Default', name: 'Default' }],
      selectedProfile: 'Default',
    })
  } else if (installed?.has('safari')) {
    unavailable('safari', new SourceStatus(), [join(home, 'Library', 'Containers', 'com.apple.Safari')])
  }
  return sources
}

export async function resolveCookieSource(
  ref: BrowserCookieSourceRef,
  options: SourceDiscoveryOptions = {},
): Promise<ResolvedCookieSource> {
  const platform = platformOf(options)
  if (!supportedCookiePlatform(platform)) {
    throw new CookieImportError('browser-not-found', '当前系统暂不支持从其他浏览器导入 Cookie。')
  }
  const home = defaultHome(options)
  if (ref.family === 'safari') {
    if (platform !== 'darwin') throw new CookieImportError('browser-not-found', 'Safari 仅支持 macOS。')
    if (ref.profile !== 'Default') throw new CookieImportError('profile-not-found', '未找到 Safari 配置。')
    const path = safariCookiePath(home)
    if (!path) throw new CookieImportError('browser-not-found', '未在此设备上找到 Safari。')
    return {
      family: 'safari', label: LABELS.safari, profile: 'Default', profileName: 'Default',
      kind: 'safari', cookiesPath: path, platform,
    }
  }
  if (ref.family === 'firefox') {
    const found = firefoxProfiles(options)
    const profile = found.profiles.find((item) => item.id === ref.profile)
    if (!profile) throw new CookieImportError('profile-not-found', '未找到 Firefox 配置或 Cookie 数据库。')
    return {
      family: 'firefox', label: LABELS.firefox, profile: profile.id, profileName: profile.name,
      kind: 'firefox', cookiesPath: profile.cookiesPath, profileDir: dirname(profile.cookiesPath), platform,
    }
  }
  const def = CHROMIUM_BROWSERS.find((item) => item.family === ref.family)
  if (!def) throw new CookieImportError('browser-not-found', '未找到该浏览器。')
  const resolved = resolveChromium(def, options, ref.profile)
  if (!resolved) throw new CookieImportError('profile-not-found', '未找到该浏览器配置或 Cookie 数据库。')
  return resolved
}
