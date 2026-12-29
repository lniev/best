import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopProvider } from '../../../../src/main/local-plugins/assembly'
import type { FileBridge } from '../../../../src/main/reader/local-files'

const adapters = vi.hoisted(() => ({
  application: '/Library/Best/Best.app',
  app: { isPackaged: true, isReady: vi.fn(() => true), getAppPath: vi.fn() },
  safeStorage: {},
  inputs: { reader: null, web: null, boundary: null } as Record<'reader' | 'web' | 'boundary', object | null>,
  install: vi.fn(),
  device: vi.fn(),
  provider: vi.fn(),
  inspect: vi.fn(),
  cache: Object.create(null) as Record<string, unknown>,
}))
vi.mock('../../../../src/main/local-plugins/release-inputs', () => ({ releaseInputs: adapters.inputs }))
vi.mock('electron', () => ({ app: adapters.app, safeStorage: adapters.safeStorage }))
vi.mock('node:module', () => ({ createRequire: () => ({ cache: adapters.cache }) }))
vi.mock('../../../../src/main/local-plugins/install-source', () => ({ createInstallSource: adapters.install }))
vi.mock('../../../../src/main/local-plugins/device-writer', () => ({ createDeviceOpener: adapters.device }))
vi.mock('../../../../src/main/local-plugins/provider', () => ({ createLocalProvider: adapters.provider }))
vi.mock('../../../../src/main/local-plugins/reader-release', () => ({
  application: adapters.application,
  openInspector: adapters.inspect,
}))

const file = adapters.application + '/Contents/Frameworks/BestReader.node'
const { app, install, device, provider, inspect, cache, inputs } = adapters
afterEach(() => {
  vi.resetAllMocks()
  app.isPackaged = true
  delete cache[file]
  inputs.reader = inputs.web = inputs.boundary = null
})

function setup() {
  const source = { distribution: Object.freeze({}), load: vi.fn() }
  inputs.reader = source.distribution
  inputs.boundary = Object.freeze({})
  const opener = vi.fn()
  const reader = { current: vi.fn(() => true), close: vi.fn() }
  const start = vi.fn(() => null)
  const entry = { filename: file, loaded: true, exports: Object.freeze({ filesVersion: 1, start }) as unknown }
  const local = { open: vi.fn() }
  app.getAppPath.mockReturnValue(adapters.application + '/Contents/Resources/app.asar')
  install.mockReturnValue(source)
  device.mockReturnValue(opener)
  inspect.mockImplementation(() => {
    cache[file] = entry
    return reader
  })
  provider.mockReturnValue(local)
  return { local, source, opener, reader, start, entry }
}

it('uses only the fixed release inputs and returns no provider without a source', () => {
  expect(createDesktopProvider()).toBeNull()
  expect(install).not.toHaveBeenCalled()
  expect(device).not.toHaveBeenCalled()
  expect(inspect).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()
})

it.each(['development', 'not ready', 'unpacked', 'no device', 'previous load'])(
  'does not load a bridge for %s',
  (reason) => {
    const { source, opener, start } = setup()
    if (reason === 'development') app.isPackaged = false
    if (reason === 'not ready') app.isReady.mockReturnValue(false)
    if (reason === 'unpacked') app.getAppPath.mockReturnValue(adapters.application + '/Contents/Resources/app')
    if (reason === 'no device') device.mockReturnValue(null)
    if (reason === 'previous load') cache[file] = {}
    expect(createDesktopProvider()).toBeNull()
    for (const fn of [inspect, opener, source.load, start, provider]) expect(fn).not.toHaveBeenCalled()
  },
)

it('passes only the verified start method and closes the preflight before publishing', () => {
  const { source, reader, local, opener, start } = setup()
  expect(createDesktopProvider()).toBe(local)
  expect(install).toHaveBeenCalledWith(inputs.reader)
  expect(device).toHaveBeenCalledWith(app, adapters.safeStorage, inputs.boundary)
  expect(inspect).toHaveBeenCalledWith(source.distribution)
  expect(provider).toHaveBeenCalledWith(source, opener, { start }, null)
  const files: FileBridge = provider.mock.calls[0][2]
  expect(Object.isFrozen(files)).toBe(true)
  expect(install).toHaveBeenCalledBefore(device)
  expect(device).toHaveBeenCalledBefore(inspect)
  expect(reader.current).toHaveBeenCalledBefore(reader.close)
  expect(reader.close).toHaveBeenCalledExactlyOnceWith()
  expect(reader.close).toHaveBeenCalledBefore(provider)
  for (const fn of [source.load, opener, start, local.open]) expect(fn).not.toHaveBeenCalled()
  expect(createDesktopProvider()).toBeNull()
  expect(inspect).toHaveBeenCalledOnce()
})

it('does not publish on signature failure', () => {
  setup()
  inspect.mockImplementation(() => {
    throw new Error()
  })
  expect(createDesktopProvider()).toBeNull()
  expect(provider).not.toHaveBeenCalled()
})

it.each(['missing', 'wrong file', 'unfinished', 'stale', 'mutable', 'wrong version', 'no start', 'close failed'])(
  'rejects %s and always closes a returned inspector',
  (reason) => {
    const { entry, reader, start } = setup()
    if (reason === 'missing') inspect.mockImplementation(() => reader)
    if (reason === 'wrong file') entry.filename += '.old'
    if (reason === 'unfinished') entry.loaded = false
    if (reason === 'stale') reader.current.mockReturnValue(false)
    if (reason === 'mutable') entry.exports = { filesVersion: 1, start }
    if (reason === 'wrong version') entry.exports = Object.freeze({ filesVersion: 2, start })
    if (reason === 'no start') entry.exports = Object.freeze({ filesVersion: 1 })
    if (reason === 'close failed')
      reader.close.mockImplementation(() => {
        throw new Error()
      })
    expect(createDesktopProvider()).toBeNull()
    expect(reader.close).toHaveBeenCalledOnce()
    expect(provider).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  },
)

it('ships no reader, Web approval or device override', async () => {
  const { releaseInputs } = await vi.importActual<typeof import('../../../../src/main/local-plugins/release-inputs')>(
    '../../../../src/main/local-plugins/release-inputs',
  )
  expect(Object.isFrozen(releaseInputs)).toBe(true)
  expect(releaseInputs).toEqual({ reader: null, web: null, boundary: null })
})

it('hands Web directly to T20 without consulting any reader object, even with a cached reader', () => {
  const { local, opener, start, source } = setup()
  cache[file] = {}
  inputs.reader = null
  inputs.web = Object.freeze({})
  expect(createDesktopProvider()).toBe(local)
  expect(device).toHaveBeenCalledWith(app, adapters.safeStorage, inputs.boundary)
  expect(provider).toHaveBeenCalledExactlyOnceWith(null, opener, null, inputs.web)
  expect(provider.mock.calls[0][3]).toBe(inputs.web)
  for (const fn of [install, inspect, opener, start, source.load, local.open]) expect(fn).not.toHaveBeenCalled()
})

it('keeps both approval records separate while sharing only the device opener', () => {
  const { local, opener, source, start, reader } = setup()
  inputs.web = Object.freeze({})
  expect(createDesktopProvider()).toBe(local)
  expect(provider).toHaveBeenCalledExactlyOnceWith(source, opener, { start }, inputs.web)
  expect(provider.mock.calls[0][3]).toBe(inputs.web)
  expect(inspect.mock.calls[0][0]).toBe(source.distribution)
  expect(inspect.mock.calls[0][0]).not.toBe(inputs.web)
  expect(reader.close).toHaveBeenCalledBefore(provider)
  expect(opener).not.toHaveBeenCalled()
})

it.each(['device unavailable', 'unpacked', 'not ready', 'development', 'Web rejected'])(
  'keeps Web-only assembly closed for %s',
  (reason) => {
    const { opener } = setup()
    inputs.reader = null
    inputs.web = Object.freeze({})
    if (reason === 'device unavailable') device.mockReturnValue(null)
    if (reason === 'unpacked') app.getAppPath.mockReturnValue(adapters.application + '/Contents/Resources/app')
    if (reason === 'not ready') app.isReady.mockReturnValue(false)
    if (reason === 'development') app.isPackaged = false
    if (reason === 'Web rejected') provider.mockReturnValue(null)
    expect(createDesktopProvider()).toBeNull()
    expect(provider).toHaveBeenCalledTimes(reason === 'Web rejected' ? 1 : 0)
    for (const fn of [install, inspect, opener]) expect(fn).not.toHaveBeenCalled()
  },
)

it.each(['source', 'bridge', 'cleanup'])('does not retry a failed mixed %s as a Web-only release', (failure) => {
  const { reader, opener } = setup()
  inputs.web = Object.freeze({})
  if (failure === 'source') install.mockReturnValue(null)
  if (failure === 'bridge') reader.current.mockReturnValue(false)
  if (failure === 'cleanup')
    reader.close.mockImplementation(() => {
      throw new Error()
    })
  expect(createDesktopProvider()).toBeNull()
  expect(reader.close).toHaveBeenCalledTimes(failure === 'source' ? 0 : 1)
  expect(provider).not.toHaveBeenCalled()
  expect(opener).not.toHaveBeenCalled()
})
