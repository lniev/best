import { expect, it, vi } from 'vitest'
import type { PackageTarget, PluginRuntimeDocument } from '@best/workspace/plugin-runtime'
import type { PluginTaskPlatform, PluginTaskView } from '@best/workspace/plugin-task-host'
import type { TaskLogin } from '../../../../src/main/plugin-tasks'
import { taskSurface } from '../../../../src/main/plugin-tasks/surface'

const mocks = vi.hoisted(() => ({ runtime: vi.fn(), sdk: vi.fn(), plain: vi.fn() }))
vi.mock('@best/workspace/plugin-runtime', () => ({
  createPluginRuntime: mocks.runtime,
  PLUGIN_RUNTIME_TIMEOUT_MS: 10_000,
}))
vi.mock('../../../../src/main/plugins/view', () => ({ createPage: mocks.plain, createSdkPage: mocks.sdk }))

function fixture() {
  vi.resetAllMocks()
  const target = {
    userId: 7,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    version: 1,
    viewId: 'main',
    packageDigest: 'c'.repeat(64),
  }
  const next = { ...target, viewId: 'other' }
  const native = () => ({ close: vi.fn(), focus: vi.fn(), bounds: vi.fn() })
  const first = native()
  const second = native()
  const doc: PluginRuntimeDocument = { html: 'main', desktopPolicy: '', instanceId: 'a'.repeat(32), sdk: true }
  const pages = [first, second]
  mocks.sdk.mockImplementation((_owner, _doc, _binding, _platform, notify) => {
    queueMicrotask(() => notify('displayed'))
    return pages.shift()
  })
  mocks.plain.mockImplementation((_owner, _url, _doc, notify) => {
    queueMicrotask(() => notify('displayed'))
    return second
  })
  mocks.runtime.mockResolvedValueOnce(doc)
  const ticket = (target: PackageTarget) => {
    const life = new AbortController()
    return { target, signal: life.signal, close: vi.fn(() => life.abort()), attach: vi.fn() }
  }
  const original = ticket(target)
  const linked = ticket(next)
  const prepare = vi.fn(async (_intent: unknown, _signal: AbortSignal) => original)
  const login = { ready: async () => ({ prepare }), current: () => true, resources: vi.fn(async () => ({})) }
  const notify = vi.fn()
  const view = taskSurface(
    {} as Electron.BrowserWindow,
    login as unknown as TaskLogin,
    { kind: 'sidebar', target },
    () => true,
    notify,
  )
  const platform = () => mocks.sdk.mock.calls[0][3] as PluginTaskPlatform
  view.bounds({ x: 10, y: 10, width: 200, height: 200 })
  return { doc, first, second, login, view, original, linked, next, platform, prepare, notify }
}

it('preserves the exact runtime and consumes the independent SDK ticket only once before swapping', async () => {
  const h = fixture()
  await h.view.start()
  expect(mocks.sdk.mock.calls[0][1]).toBe(h.doc)
  expect(h.view.matches(h.doc.instanceId)).toBe(true)
  expect(h.view.matches('wrong')).toBe(false)
  h.view.obscure(true)
  expect(h.first.bounds).toHaveBeenLastCalledWith(null)
  expect(h.view.matches(h.doc.instanceId)).toBe(false)
  h.view.obscure(false)
  const child = { ...h.doc, instanceId: 'b'.repeat(32) }
  mocks.runtime.mockResolvedValueOnce(child)
  const prepareNext = vi.fn(async (): Promise<PluginTaskView> => h.linked)
  expect(await h.platform().openView(h.next, h.original.signal, prepareNext)).toBe(true)
  expect(prepareNext).toHaveBeenCalledOnce()
  expect(h.login.resources).toHaveBeenLastCalledWith(h.linked.target, h.linked.signal)
  expect(mocks.runtime.mock.calls[1][0].signal).toBe(h.linked.signal)
  expect(mocks.sdk.mock.calls[1][1]).toBe(child)
  expect(h.original.signal.aborted).toBe(false)
  await new Promise((resolve) => setImmediate(resolve))
  expect(h.original.signal.aborted).toBe(true)
  expect(h.prepare.mock.calls[0][1].aborted).toBe(false)
  expect(h.linked.signal.aborted).toBe(false)
  expect(h.first.close).toHaveBeenCalledOnce()
  h.view.close()
  expect(h.linked.signal.aborted).toBe(true)
  expect(h.second.close).toHaveBeenCalledOnce()
})

it('preserves the source on a failed handoff, then opens an ordinary sibling without SDK', async () => {
  const h = fixture()
  await h.view.start()
  mocks.runtime.mockResolvedValue({ html: 'static', instanceId: 'd'.repeat(32), desktopPolicy: '' })
  expect(await h.platform().openView(h.next, h.original.signal, async () => h.linked)).toBe(false)
  expect(h.linked.close).toHaveBeenCalledOnce()
  expect(h.original.signal.aborted).toBe(false)
  expect(await h.platform().openView(h.next, h.original.signal)).toBe(true)
  await new Promise((resolve) => setImmediate(resolve))
  expect(mocks.sdk).toHaveBeenCalledOnce()
  expect(mocks.plain).toHaveBeenCalledOnce()
  expect(h.first.close).toHaveBeenCalledOnce()
  h.view.close()
})

it('aborts the outer request and ignores a late resource after an ordinary page close', async () => {
  const h = fixture()
  let finish!: (value: object) => void
  h.login.resources.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  const opened = h.view.start()
  await vi.waitFor(() => expect(h.login.resources).toHaveBeenCalledOnce())
  h.view.close()
  finish({})
  await opened
  expect(h.prepare.mock.calls[0][1].aborted).toBe(true)
  expect(h.original.close).toHaveBeenCalledOnce()
  expect(h.notify).not.toHaveBeenCalled()
  expect(mocks.runtime).not.toHaveBeenCalled()
})
