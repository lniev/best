import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { detectCookieSources, resolveCookieSource } from '../../../../../src/main/browser/cookie-import/sources'

it('discovers macOS Chromium, Firefox and Safari profiles from allowlisted homes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'best-cookie-sources-'))
  try {
    const support = join(home, 'Library', 'Application Support')
    const chrome = join(support, 'Google', 'Chrome')
    mkdirSync(join(chrome, 'Default', 'Network'), { recursive: true })
    mkdirSync(join(chrome, 'Profile 1', 'Network'), { recursive: true })
    writeFileSync(join(chrome, 'Default', 'Network', 'Cookies'), '')
    writeFileSync(join(chrome, 'Profile 1', 'Network', 'Cookies'), '')
    writeFileSync(join(chrome, 'Local State'), JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: '个人资料 1' },
          'Profile 1': { name: '工作' },
        },
        last_active_profiles: ['Profile 1'],
      },
    }))
    const firefox = join(support, 'Firefox')
    mkdirSync(join(firefox, 'Profiles', 'abcd.default-release'), { recursive: true })
    writeFileSync(join(firefox, 'Profiles', 'abcd.default-release', 'cookies.sqlite'), '')
    writeFileSync(join(firefox, 'profiles.ini'), [
      '[Profile0]', 'Name=default-release', 'IsRelative=1', 'Path=Profiles/abcd.default-release', 'Default=1',
    ].join('\n'))
    const safari = join(home, 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies')
    mkdirSync(safari, { recursive: true })
    writeFileSync(join(safari, 'Cookies.binarycookies'), 'cook')

    const sources = await detectCookieSources({ platform: 'darwin', home })
    expect(sources.map((source) => source.family)).toEqual(['chrome', 'firefox', 'safari'])
    const chromeSource = sources.find((source) => source.family === 'chrome')!
    expect(chromeSource.profiles).toEqual([
      { id: 'Default', name: '个人资料 1' },
      { id: 'Profile 1', name: '工作' },
    ])
    expect(chromeSource.selectedProfile).toBe('Profile 1')
    const resolved = await resolveCookieSource({ family: 'chrome', profile: 'Profile 1' }, { platform: 'darwin', home })
    expect(resolved.profile).toBe('Profile 1')
    expect(resolved.profileName).toBe('工作')
    expect(resolved.cookiesPath).toBe(join(chrome, 'Profile 1', 'Network', 'Cookies'))
    await expect(resolveCookieSource({ family: 'chrome', profile: '../Default' }, { platform: 'darwin', home }))
      .rejects.toMatchObject({ code: 'profile-not-found' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('discovers Windows browser profiles and resolves their DPAPI encryption source', async () => {
  const home = mkdtempSync(join(tmpdir(), 'best-cookie-sources-win-'))
  const local = join(home, 'AppData', 'Local')
  const roaming = join(home, 'AppData', 'Roaming')
  try {
    const chrome = join(local, 'Google', 'Chrome', 'User Data')
    mkdirSync(join(chrome, 'Default', 'Network'), { recursive: true })
    writeFileSync(join(chrome, 'Default', 'Network', 'Cookies'), '')
    writeFileSync(join(chrome, 'Local State'), JSON.stringify({
      profile: { info_cache: { Default: { name: 'Default' } }, last_used: 'Default' },
    }))
    const firefox = join(roaming, 'Mozilla', 'Firefox', 'Profiles', 'win.default')
    mkdirSync(firefox, { recursive: true })
    writeFileSync(join(firefox, 'cookies.sqlite'), '')
    const options = {
      platform: 'win32' as const,
      home,
      env: { LOCALAPPDATA: local, APPDATA: roaming },
    }
    const sources = await detectCookieSources(options)
    expect(sources.map((source) => source.family)).toEqual(['chrome', 'firefox'])
    const resolved = await resolveCookieSource({ family: 'chrome', profile: 'Default' }, options)
    expect(resolved).toMatchObject({
      keyProvider: 'windows-dpapi',
      localStatePath: join(chrome, 'Local State'),
      cookiesPath: join(chrome, 'Default', 'Network', 'Cookies'),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('discovers Linux, Snap and Flatpak profiles and resolves the Secret Service source', async () => {
  const home = mkdtempSync(join(tmpdir(), 'best-cookie-sources-linux-'))
  try {
    const config = join(home, 'config')
    const chrome = join(config, 'google-chrome')
    mkdirSync(join(chrome, 'Profile 1', 'Network'), { recursive: true })
    writeFileSync(join(chrome, 'Profile 1', 'Network', 'Cookies'), '')
    writeFileSync(join(chrome, 'Local State'), JSON.stringify({
      profile: { info_cache: { 'Profile 1': { name: 'Linux' } }, last_used: 'Profile 1' },
    }))
    const firefox = join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox', 'Profiles', 'snap.default')
    mkdirSync(firefox, { recursive: true })
    writeFileSync(join(firefox, 'cookies.sqlite'), '')
    const options = { platform: 'linux' as const, home, env: { XDG_CONFIG_HOME: config } }
    const sources = await detectCookieSources(options)
    expect(sources.map((source) => source.family)).toEqual(['chrome', 'firefox'])
    const resolved = await resolveCookieSource({ family: 'chrome', profile: 'Profile 1' }, options)
    expect(resolved).toMatchObject({
      keyProvider: 'linux-secret-service',
      keychainIdentifier: 'chrome',
      cookiesPath: join(chrome, 'Profile 1', 'Network', 'Cookies'),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
