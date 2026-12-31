import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { BrowserCookieFamily } from '@best/contracts'

type Options = { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv }
type Browser = {
  family: BrowserCookieFamily
  mac: string
  windows?: string
  linux?: string[]
}

const browsers: Browser[] = [
  { family: 'chrome', mac: 'Google Chrome', windows: 'Google/Chrome/Application/chrome.exe', linux: ['google-chrome', 'google-chrome-stable'] },
  { family: 'edge', mac: 'Microsoft Edge', windows: 'Microsoft/Edge/Application/msedge.exe', linux: ['microsoft-edge', 'microsoft-edge-stable'] },
  { family: 'arc', mac: 'Arc', windows: 'Microsoft/WindowsApps/Arc.exe' },
  { family: 'brave', mac: 'Brave Browser', windows: 'BraveSoftware/Brave-Browser/Application/brave.exe', linux: ['brave-browser', 'brave'] },
  { family: 'chromium', mac: 'Chromium', windows: 'Chromium/Application/chrome.exe', linux: ['chromium', 'chromium-browser'] },
  { family: 'vivaldi', mac: 'Vivaldi', windows: 'Vivaldi/Application/vivaldi.exe', linux: ['vivaldi', 'vivaldi-stable'] },
  { family: 'firefox', mac: 'Firefox', windows: 'Mozilla Firefox/firefox.exe', linux: ['firefox'] },
  { family: 'safari', mac: 'Safari' },
]

function executable(file: string, platform: NodeJS.Platform) {
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false
    if (platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Presence only. Neither browser profiles nor the renderer's PATH are
// consulted, and a match never confers permission to launch an application.
export function installedBrowserFamilies(options: Options = {}): Set<BrowserCookieFamily> {
  const { platform = process.platform, env = process.env } = options
  const home = options.home ?? env.HOME ?? env.USERPROFILE ?? homedir()
  const found = new Set<BrowserCookieFamily>()
  if (platform === 'darwin') {
    const roots = ['/Applications', posix.join(home, 'Applications'), '/System/Applications']
    for (const { family, mac } of browsers) {
      const binary = family === 'firefox' ? 'firefox' : mac
      if (roots.some(root => executable(posix.join(root, mac + '.app', 'Contents/MacOS', binary), platform)))
        found.add(family)
    }
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? win32.join(home, 'AppData/Local')
    const roots = new Set([
      env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files',
      env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
      env.ProgramW6432, local, win32.join(local, 'Programs'),
    ])
    for (const { family, windows } of browsers)
      if (windows && [...roots].some(root => root && /^[a-z]:[\\/]/i.test(root) &&
        executable(win32.join(root, windows), platform))) found.add(family)
  } else if (platform === 'linux') {
    const roots = ['/usr/bin', '/usr/local/bin', '/snap/bin', posix.join(home, '.local/bin')]
    for (const { family, linux } of browsers)
      if (linux?.some(name => roots.some(root => executable(posix.join(root, name), platform)))) found.add(family)
  }
  return found
}
