import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { availableBrowsers, openInBrowser } from '../../../../src/main/browser/external-browsers'

const fake = vi.hoisted(() => ({
  realpath: vi.fn((path: string) => path),
  stat: vi.fn(() => ({ isFile: (): boolean => true })),
  access: vi.fn((_path: string) => {}),
  open: vi.fn((_file: string, _args: string[], _options: unknown, done: (error: Error | null) => void) => done(null)),
  external: vi.fn(async (_url: string) => {}),
}))
vi.mock('electron', () => ({ shell: { openExternal: fake.external } }))
vi.mock('node:child_process', () => ({ execFile: fake.open }))
vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  realpathSync: Object.assign(vi.fn(), { native: fake.realpath }),
  statSync: fake.stat,
  accessSync: fake.access,
}))

const chrome = '/Applications/Google Chrome.app'
const safari = '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app'
const page = 'https://example.test/path?x=$(demo)&y=a;b#content'

function platform(value: NodeJS.Platform) {
  vi.stubGlobal('process', Object.create(process, { platform: { value } }))
}

beforeEach(() => {
  vi.resetAllMocks()
  platform('darwin')
})
afterEach(() => vi.unstubAllGlobals())

it('lists only browser IDs and labels, including the macOS Safari system link', async () => {
  fake.realpath.mockImplementation(path => path === '/Applications/Safari.app' ? safari : path)
  expect(availableBrowsers()).toEqual([
    { id: 'default', name: '系统默认浏览器' },
    { id: 'chrome', name: 'Google Chrome' },
    { id: 'edge', name: 'Microsoft Edge' },
    { id: 'safari', name: 'Safari' },
    { id: 'brave', name: 'Brave Browser' },
    { id: 'firefox', name: 'Firefox' },
  ])
  await openInBrowser('safari', page)
  expect(fake.open).toHaveBeenCalledExactlyOnceWith(
    '/usr/bin/open', ['-a', safari, page], expect.objectContaining({ shell: false }), expect.any(Function),
  )
  expect(fake.external).not.toHaveBeenCalled()
})

it('excludes redirected or incomplete bundles and revalidates the choice immediately before opening', async () => {
  fake.realpath.mockImplementation(path => {
    if (path === '/Applications/Safari.app' || path.endsWith('/firefox')) return '/tmp/untrusted'
    if (path === '/Applications/Microsoft Edge.app') throw new Error('missing')
    return path
  })
  fake.access.mockImplementation(path => { if (path.includes('Brave')) throw new Error('not executable') })
  expect(availableBrowsers().map(row => row.id)).toEqual(['default', 'chrome'])
  fake.stat.mockReturnValue({ isFile: () => false })
  await expect(openInBrowser('chrome', page)).rejects.toThrow('不可用')
  await expect(openInBrowser('safari', page)).rejects.toThrow('不可用')
  await expect(openInBrowser('/tmp/app' as 'chrome', page)).rejects.toThrow('不可用')
  expect(fake.open).not.toHaveBeenCalled()
  expect(fake.external).not.toHaveBeenCalled()
})

it.each(['linux', 'win32'] as const)('offers only the system default on %s', async os => {
  platform(os)
  expect(availableBrowsers()).toEqual([{ id: 'default', name: '系统默认浏览器' }])
  await expect(openInBrowser('chrome', page)).rejects.toThrow('不可用')
  await openInBrowser('default', 'http://localhost:5174')
  expect(fake.external).toHaveBeenCalledExactlyOnceWith('http://localhost:5174/')
  expect(fake.realpath).not.toHaveBeenCalled()
  expect(fake.open).not.toHaveBeenCalled()
})

it('rejects non-web, internal, credential-bearing and malformed URLs before launch', async () => {
  for (const url of [
    'file:///tmp/page', 'javascript:alert(1)', 'data:text/html,test', 'https://best.invalid/',
    'https://preview.best.invalid./', 'http://name:secret@localhost/', 'https:example.test',
    'https://example.test/\n--args', 'http://example.test/' + 'x'.repeat(8192),
  ]) {
    for (const id of ['default', 'chrome'] as const)
      await expect(openInBrowser(id, url)).rejects.toThrow('HTTP')
  }
  expect(fake.external).not.toHaveBeenCalled()
  expect(fake.open).not.toHaveBeenCalled()
})

it('passes the page as one literal argument and never falls back after a launch failure', async () => {
  fake.open.mockImplementationOnce((_file, _args, _options, done) => done(new Error('private diagnostic ' + page)))
  await expect(openInBrowser('chrome', page)).rejects.toThrow(/^无法打开外部浏览器，请检查应用是否可用。$/)
  expect(fake.open).toHaveBeenCalledExactlyOnceWith(
    '/usr/bin/open', ['-a', chrome, page], expect.objectContaining({ shell: false }), expect.any(Function),
  )
  expect(fake.external).not.toHaveBeenCalled()
})
