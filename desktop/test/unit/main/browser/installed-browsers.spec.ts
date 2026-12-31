import { beforeEach, expect, it, vi } from 'vitest'
import { installedBrowserFamilies } from '../../../../src/main/browser/installed-browsers'

const files = vi.hoisted(() => ({
  installed: new Set<string>(),
  stat: vi.fn<(path: string) => { isFile(): boolean } | undefined>(),
  access: vi.fn<(path: string, mode: number) => void>(),
}))
vi.mock('node:fs', () => ({ statSync: files.stat, accessSync: files.access, constants: { X_OK: 1 } }))
beforeEach(() => {
  vi.resetAllMocks()
  files.installed.clear()
  files.stat.mockImplementation(path => files.installed.has(path) ? { isFile: () => true } : undefined)
})

it('recognizes complete macOS bundles across standard roots, with Chrome and Edge first', () => {
  for (const path of [
    '/System/Applications/Safari.app/Contents/MacOS/Safari',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/Users/test/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Users/test/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Arc.app/Contents/MacOS/Arc',
    '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
  ]) files.installed.add(path)
  expect([...installedBrowserFamilies({ platform: 'darwin', home: '/Users/test', env: {} })]).toEqual([
    'chrome', 'edge', 'arc', 'brave', 'chromium', 'vivaldi', 'firefox', 'safari',
  ])
  expect(files.stat.mock.calls.every(([path]) => path.includes('.app/Contents/MacOS/'))).toBe(true)
})

it('skips incomplete, non-executable and inaccessible installs without probing profiles', () => {
  files.stat.mockImplementation(path => {
    if (path.includes('Chrome')) throw new Error('blocked')
    if (path.includes('Firefox')) return { isFile: () => false }
    if (path.includes('Edge')) return { isFile: () => true }
  })
  files.access.mockImplementation(() => { throw new Error('not executable') })
  expect(installedBrowserFamilies({ platform: 'darwin', home: '/Users/test', env: {} }).size).toBe(0)
  expect(files.stat.mock.calls.some(([path]) => path.includes('Library'))).toBe(false)
})

it('uses Windows program and per-user application locations without inspecting browser data or PATH', () => {
  files.installed.add('D:\\Programs\\Google\\Chrome\\Application\\chrome.exe')
  files.installed.add('D:\\Programs32\\Microsoft\\Edge\\Application\\msedge.exe')
  files.installed.add('D:\\Local\\Vivaldi\\Application\\vivaldi.exe')
  files.installed.add('D:\\Local\\Programs\\Mozilla Firefox\\firefox.exe')
  const env = { ProgramFiles: 'D:\\Programs', 'ProgramFiles(x86)': 'D:\\Programs32',
    LOCALAPPDATA: 'D:\\Local', PATH: 'Z:\\Other', ProgramW6432: '\\\\network\\programs' }
  expect([...installedBrowserFamilies({ platform: 'win32', home: 'D:\\User', env })])
    .toEqual(['chrome', 'edge', 'vivaldi', 'firefox'])
  for (const [path] of files.stat.mock.calls) expect(path).not.toMatch(/User Data|network|Other/)
})

it('recognizes common Linux executable names and returns no match on unsupported platforms', () => {
  files.installed.add('/usr/bin/google-chrome-stable')
  files.installed.add('/usr/local/bin/microsoft-edge')
  files.installed.add('/snap/bin/chromium')
  files.installed.add('/home/test/.local/bin/firefox')
  const env = { HOME: '/home/test', PATH: '/elsewhere' }
  expect([...installedBrowserFamilies({ platform: 'linux', env })]).toEqual(['chrome', 'edge', 'chromium', 'firefox'])
  expect(files.stat.mock.calls.every(([path]) => path.includes('/bin/'))).toBe(true)
  files.stat.mockClear()
  expect(installedBrowserFamilies({ platform: 'freebsd', env }).size).toBe(0)
  expect(files.stat).not.toHaveBeenCalled()
})
