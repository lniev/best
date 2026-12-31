import { beforeEach, expect, it, vi } from 'vitest'
import { detectCookieSources } from '../../../../../src/main/browser/cookie-import/sources'

const fixture = vi.hoisted(() => ({
  installed: vi.fn(() => new Set(['chrome', 'edge'])),
  exists: vi.fn((_path: string) => false),
  stat: vi.fn((_path: string) => ({ isDirectory: () => true })),
  access: vi.fn((_path: string) => {}),
  entries: vi.fn(() => []),
  read: vi.fn(() => '{}'),
}))
vi.mock('../../../../../src/main/browser/installed-browsers', () => ({ installedBrowserFamilies: fixture.installed }))
vi.mock('node:fs', () => ({
  constants: { R_OK: 4, X_OK: 1 },
  statSync: fixture.stat, accessSync: fixture.access, existsSync: fixture.exists,
  readdirSync: fixture.entries, readFileSync: fixture.read,
}))
const options = { platform: 'darwin' as const, home: '/example', includeUnavailable: true }
const error = (code: string) => Object.assign(new Error('sensitive OS error'), { code })

beforeEach(() => { vi.resetAllMocks() })

it('retains installed Chrome and Edge as disabled choices when macOS hides their directories', async () => {
  fixture.stat.mockImplementationOnce(() => { throw error('EPERM') })
  fixture.access.mockImplementationOnce(() => { throw error('EACCES') })
  expect(await detectCookieSources(options)).toEqual([
    { family: 'chrome', label: 'Google Chrome', profiles: [], unavailable: 'permission-denied' },
    { family: 'edge', label: 'Microsoft Edge', profiles: [], unavailable: 'permission-denied' },
  ])
  expect(fixture.read).not.toHaveBeenCalled()
  expect(fixture.entries).not.toHaveBeenCalled()
})

it('distinguishes a missing configuration from a failed read and recomputes status on each scan', async () => {
  fixture.stat.mockImplementationOnce(() => { throw error('ENOENT') })
    .mockImplementationOnce(() => { throw error('EIO') })
  const first = await detectCookieSources(options)
  expect(first.map(source => source.unavailable)).toEqual(['no-profile', 'read-failed'])
  expect(JSON.stringify(first)).not.toContain('sensitive OS error')
  fixture.installed.mockReturnValueOnce(new Set(['edge']))
  const next = await detectCookieSources(options)
  expect(next).toEqual([{ family: 'edge', label: 'Microsoft Edge', profiles: [], unavailable: 'no-profile' }])
})

it('retains permission and parse failures from discovery even for a visible directory', async () => {
  fixture.exists.mockImplementation(path => path.endsWith('Chrome') || path.endsWith('Microsoft Edge'))
  fixture.read.mockReturnValue('invalid JSON')
  fixture.entries.mockImplementationOnce(() => { throw error('EACCES') })
  expect((await detectCookieSources(options)).map(source => source.unavailable))
    .toEqual(['permission-denied', 'read-failed'])
})

it('keeps disabled entries out of callers that only accept usable profiles', async () => {
  expect(await detectCookieSources({ platform: 'darwin', home: '/example' })).toEqual([])
  expect(fixture.installed).not.toHaveBeenCalled()
  expect(fixture.stat).not.toHaveBeenCalled()
})
