import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { PluginHostCall } from '@best/contracts'
import { localToolsAvailable, openProject } from '../../../../src/main/projects'
import { createPluginWorkspace, type PluginWorkspaceRequest } from '../../../../src/main/plugins/workspace'

const local = it.runIf(localToolsAvailable)
const roots = new Set<string>()
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-workspace-'))
  roots.add(root)
  const dir = join(root, 'project')
  mkdirSync(dir)
  const project = await openProject(dir)
  const workspace = createPluginWorkspace()
  const views = new Map<string, AbortSignal>()
  const grants = new Set<PluginHostCall['action']>()
  const target = {
    userId: 1,
    installationId: 'installation',
    revisionId: 'revision',
    version: 1,
    packageDigest: 'a'.repeat(64),
    viewId: 'view',
  }
  const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true)
  const call = async (
    input: PluginHostCall,
    instanceId = 'instance-a',
    signal = views.get(instanceId) ?? new AbortController().signal,
  ) => {
    views.set(instanceId, signal)
    const request: PluginWorkspaceRequest = {
      target,
      instanceId,
      sessionId: 'session',
      name: '测试插件',
      input,
      signal,
      check: () => {},
      confirm,
      browser: vi.fn(async () => ''),
    }
    return workspace(request, {
      projectId: 'project',
      project,
      signal: new AbortController().signal,
      check: () => {},
      services: vi.fn(async () => {
        throw new Error('unexpected')
      }),
      hasGrant: (action) => grants.has(action),
      remember: (action) => {
        grants.add(action)
      },
    })
  }
  return { dir, call, confirm, grants }
}

local('首次授权后新实例不再确认，读写权限独立', async () => {
  const { dir, call, confirm, grants } = await setup()
  writeFileSync(join(dir, 'note.txt'), '内容')
  await call({ action: 'files.read', path: 'note.txt' })
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-b')
  expect(confirm).toHaveBeenCalledTimes(1)
  await call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-b')
  expect(confirm).toHaveBeenCalledTimes(2)
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-a')
  await call({ action: 'files.write', path: 'note.txt', content: '更新内容' }, 'instance-a')
  expect(confirm).toHaveBeenCalledTimes(2)
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-b')
  await call({ action: 'files.write', path: 'note.txt', content: '再更新内容' }, 'instance-b')
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(grants.has('files.write')).toBe(true)
})

local('先读取已有文件再写入时展示差异，未继承读取记录或更新后写入冲突', async () => {
  const { dir, call, confirm } = await setup()
  writeFileSync(join(dir, 'note.txt'), '旧内容')
  const read = await call({ action: 'files.read', path: 'note.txt' })
  expect(read.text).toContain('旧内容')
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-b'),
  ).rejects.toThrow()
  expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('旧内容')
  writeFileSync(join(dir, 'note.txt'), '外部更新')
  await expect(call({ action: 'files.write', path: 'note.txt', content: '新内容' })).rejects.toThrow()
  expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('外部更新')
  await call({ action: 'files.read', path: 'note.txt' })
  await expect(call({ action: 'files.write', path: 'note.txt', content: '新内容' })).resolves.toBeDefined()
  expect(confirm.mock.calls.at(-1)?.[1]).toContain('-外部更新')
  expect(confirm.mock.calls.at(-1)?.[1]).toContain('+新内容')
  expect(readFileSync(join(dir, 'note.txt'), 'utf8')).toBe('新内容')
})

local('拒绝终端命令时不会执行', async () => {
  const { dir, call, confirm, grants } = await setup()
  confirm.mockResolvedValueOnce(false)
  const marker = 'blocked.txt'
  await expect(call({ action: 'terminal.run', command: `touch ${marker}` })).rejects.toThrow()
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(existsSync(join(dir, marker))).toBe(false)
  expect(grants.has('terminal.run')).toBe(false)
})

local('授权文件写入时展示真实差异', async () => {
  const { dir, call, confirm } = await setup()
  writeFileSync(join(dir, 'note.txt'), '旧内容')
  await call({ action: 'files.read', path: 'note.txt' })
  await call({ action: 'files.write', path: 'note.txt', content: '新内容' })
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(confirm.mock.calls[1]?.[1]).toContain('-旧内容')
  expect(confirm.mock.calls[1]?.[1]).toContain('+新内容')
  expect(confirm.mock.calls[1]?.[1]).toContain('以后该插件在此项目使用这项权限将直接执行，可在项目设置中撤销。')
})

local('读取记录不跨视图和实例共享', async () => {
  const { dir, call, confirm } = await setup()
  writeFileSync(join(dir, 'note.txt'), '旧内容')
  await call({ action: 'files.read', path: 'note.txt' })
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-b')
  expect(confirm).toHaveBeenCalledTimes(1)
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-a'),
  ).resolves.toBeDefined()
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '另一内容' }, 'instance-b'),
  ).rejects.toThrow()
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-b'),
  ).rejects.toThrow()
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-b')
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-b'),
  ).resolves.toBeDefined()
})

local('取消视图后读取记录清空', async () => {
  const { dir, call } = await setup()
  writeFileSync(join(dir, 'note.txt'), '旧内容')
  await call({ action: 'files.read', path: 'note.txt' })
  writeFileSync(join(dir, 'note.txt'), '外部更新')
  const controller = new AbortController()
  await call({ action: 'files.read', path: 'note.txt' }, 'instance-b', controller.signal)
  controller.abort()
  await expect(
    call({ action: 'files.write', path: 'note.txt', content: '新内容' }, 'instance-b'),
  ).rejects.toThrow()
})
