import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { promisify } from 'node:util'
import type { ExternalBrowserId } from '@best/contracts'
import { shell } from 'electron'
import { AgentError } from '../agent/errors'
import { localOrigin } from '../config'
import { browserUrl } from './policy'

const browsers = [
  { id: 'chrome', name: 'Google Chrome', binary: 'Google Chrome' },
  { id: 'edge', name: 'Microsoft Edge', binary: 'Microsoft Edge' },
  { id: 'safari', name: 'Safari', binary: 'Safari' },
  { id: 'brave', name: 'Brave Browser', binary: 'Brave Browser' },
  { id: 'firefox', name: 'Firefox', binary: 'firefox' },
] as const
type Browser = (typeof browsers)[number]
const run = promisify(execFile)

// Only inspect system-wide application bundles. Launch Services leaves all
// profile selection and website authentication to the chosen browser.
function application(browser: Browser) {
  if (process.platform !== 'darwin') return
  const path = '/Applications/' + browser.name + '.app'
  try {
    const root = realpathSync.native(path)
    // Recent macOS releases ship /Applications/Safari.app as a system symlink.
    if (root !== path && !(browser.id === 'safari' && (
      root === '/System/Applications/Safari.app' ||
      root === '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app'
    ))) return
    const executable = root + '/Contents/MacOS/' + browser.binary
    if (realpathSync.native(executable) !== executable || !statSync(executable).isFile()) return
    accessSync(executable, constants.X_OK)
    return root
  } catch {
    return
  }
}

export function availableBrowsers(): Array<{ id: ExternalBrowserId; name: string }> {
  return [
    { id: 'default', name: '系统默认浏览器' },
    ...browsers.filter(application).map(({ id, name }) => ({ id, name })),
  ]
}

export async function openInBrowser(id: ExternalBrowserId, url: string): Promise<void> {
  const target = typeof url === 'string' && /^https?:\/\/[^/\s]/i.test(url) && browserUrl(url, localOrigin)
  if (!target) throw new AgentError('仅支持不含账号密码的 HTTP 或 HTTPS 网页，不能打开 Everon 内部地址。')
  const browser = browsers.find(item => item.id === id)
  const path = browser && application(browser)
  if (id !== 'default' && !path) throw new AgentError('所选浏览器不可用，请重新选择。')
  try {
    if (path) await run('/usr/bin/open', ['-a', path, target], { shell: false, timeout: 10_000 })
    else await shell.openExternal(target)
  } catch {
    throw new AgentError('无法打开外部浏览器，请检查应用是否可用。')
  }
}
