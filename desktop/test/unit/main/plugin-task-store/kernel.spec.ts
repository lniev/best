import { randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { pluginCatalogSnapshotSchema } from '@best/contracts'
import { createSquaresAdapter, createTaskHost, type Squares } from '@best/workspace/plugin-tasks'
import type { DesktopTaskSession } from '../../../../src/main/plugin-task-store'
import { fixture, signal, target } from './fixture'

const call = { target: 'math.squares', input: { count: 123 }, requestId: 'test-request' } as const
const binding = () => ({ target, instanceId: randomBytes(16).toString('hex'), signal })

async function kernel(session: DesktopTaskSession, squares: Squares, enabled = true) {
  const { userId, viewId, ...installed } = target
  const data = pluginCatalogSnapshotSchema.parse({
    userId, catalogVersion: 2, pinsVersion: 1, pinnedIds: [],
    list: [{
      ...installed, enabled, removing: false, icon: null, name: '示例', pluginId: 'example',
      kind: 'app', source: 'directory', packageVersion: '1.0.0', openViews: [viewId], sidebarView: viewId,
      sdk: { sdkMajor: 1, views: [viewId], chatPanels: [], taskCards: [] }, unsupported: [],
      requestedPermissions: ['services.call', 'tasks.observe', 'tasks.readResult']
        .map(action => ({ view: viewId, action, target: call.target })),
    }],
  })
  return createTaskHost({
    identity: session.identity, catalog: () => session.current() ? data : null, verifiedAt: Date.now,
    authorize: () => true, verifyAnchor: async () => false, approveCall: async () => true,
    hold: async () => Date.now() + 15_000, squares,
  }, session.store)
}

it('runs one real adapter after acceptance, detaches the view, restores results, and never replays an expired request', async () => {
  const f = await fixture()
  const first = await f.open()
  const squares = vi.fn(createSquaresAdapter({ batchSize: 64 }))
  const host = await kernel(first, squares)
  const view = host.bind(binding())
  const results = await Promise.all(Array.from({ length: 16 }, () => view.call(call)))
  expect(new Set(results.map(r => r.taskId))).toHaveLength(1)
  const { taskId } = results[0]
  view.disconnect()
  expect(first.identity.signal.aborted).toBe(false)
  await vi.waitFor(() => expect(host.list()[0].snapshot.state).toBe('succeeded'))
  await first.close(host)
  expect(host.list()).toEqual([])
  const second = await f.open()
  const next = await kernel(second, squares)
  const restored = next.bind(binding())
  expect(await restored.call(call)).toMatchObject({ taskId, state: 'succeeded', result: 'available' })
  await expect(restored.call({ ...call, input: { count: 124 } })).rejects.toMatchObject({ code: 'CONFLICT' })
  const page = await restored.readResult({ taskId, limit: 100 })
  expect(page.nextCursor).toBeTruthy()
  const last = await restored.readResult({ taskId, cursor: page.nextCursor, limit: 100 })
  expect(last.items.at(-1)).toEqual({ index: 123, square: 15129 })
  await next.clearResult(taskId)
  await second.close(next)
  const third = await f.open()
  const final = await kernel(third, squares)
  const latest = final.bind(binding())
  expect(await latest.call(call)).toMatchObject({ taskId, result: 'expired' })
  await expect(latest.readResult({ taskId })).rejects.toMatchObject({ code: 'RESULT_EXPIRED' })
  expect(squares).toHaveBeenCalledTimes(1)
  final.dispose()
  await final.settled()
  await third.logout()
  expect(await readdir(await f.directory())).toEqual(['index'])
  await expect(f.open()).rejects.toThrow('本机任务存储不可用')
})

it('interrupts an orphan after release, rechecks the catalog and keeps blocked receipts after re-enable', async () => {
  const f = await fixture()
  const first = await f.open()
  const squares = vi.fn<Squares>((_, run) => new Promise((_, reject) => {
    run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true })
  }))
  const host = await kernel(first, squares)
  const { taskId } = await host.bind(binding()).call(call)
  await vi.waitFor(() => expect(squares).toHaveBeenCalledTimes(1))
  await first.close(host)
  const second = await f.open()
  const restored = await kernel(second, squares)
  expect(await restored.bind(binding()).call(call)).toMatchObject({ taskId, state: 'interrupted' })
  await second.close(restored)
  const third = await f.open()
  const disabled = await kernel(third, squares, false)
  expect(disabled.list()).toEqual([])
  await third.close(disabled)
  const fourth = await f.open()
  const enabled = await kernel(fourth, squares)
  await expect(enabled.bind(binding()).call(call)).rejects.toMatchObject({ code: 'ACCESS_REVOKED' })
  expect(squares).toHaveBeenCalledTimes(1)
  f.controller.abort('best:plugin-tasks:release')
  expect(fourth.identity.signal.reason).not.toBe('best:plugin-tasks:release')
  await Promise.all([enabled.settled(), fourth.logout()])
  f.options.signal = signal
  await expect(f.open()).rejects.toThrow('本机任务存储不可用')
})

it('drains a pending revocation even when same-login release has already closed access', async () => {
  const f = await fixture()
  const first = await f.open()
  const host = await kernel(first, createSquaresAdapter())
  await host.bind(binding()).call(call)
  await vi.waitFor(() => expect(host.list()[0].snapshot.state).toBe('succeeded'))
  host.revoke(target.installationId)
  await first.close(host)
  const second = await f.open()
  expect(await second.store.load()).toEqual([expect.objectContaining({ status: 'revoked' })])
  expect(await readdir(await f.directory())).toEqual(['index'])
  await second.logout()
})
