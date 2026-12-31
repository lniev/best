import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// Pin both paths before ready, Chromium session creation and the first instance
// lock. Leave an explicit profile (including isolated preview runs) untouched.
export function configureProfilePaths(app: {
  commandLine: Pick<Electron.CommandLine, 'hasSwitch'>
  getPath(name: 'appData'): string
  setPath(name: 'userData' | 'sessionData', path: string): void
}) {
  if (app.commandLine.hasSwitch('user-data-dir')) return
  const profile = join(app.getPath('appData'), 'Best')
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  const info = lstatSync(profile)
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0)))
    throw new Error('本机数据目录不可用，请检查目录权限。')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}
