import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectCatalog } from '../../../../src/main/projects/catalog'
import type { StoredProject } from '../../../../src/main/storage/persistence'

const roots: string[] = []
function temporary() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-catalog-'))
  roots.push(root)
  return root
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function folder(name: string, lastOpenedAt: number): StoredProject {
  return {
    id: randomUUID(), name, root: '/' + name, identity: '1:2:3',
    kind: 'folder', favorite: false, lastOpenedAt, rememberAccess: false,
  }
}

it('groups picked and existing folders without replacing their grants or sharing a revocation', async () => {
  const catalog = new ProjectCatalog()
  const one = temporary()
  const two = temporary()
  const first = await catalog.authorize(one, () => {})
  const workspace = catalog.workspaces()[0].id
  const grant = catalog.project(first)
  catalog.get(first).alias = '原项目名'
  const second = await catalog.addFolder(first, two, () => {})
  const peer = catalog.project(second)
  expect(await catalog.addFolder(first, two, () => {})).toBe(second)
  expect(catalog.folders(second)).toEqual([first, second])
  expect(catalog.project(first)).toBe(grant)
  expect(catalog.project(second)).toBe(peer)
  catalog.get(second).alias = '测试目录'
  catalog.makePrimary(second)
  expect(catalog.primary(first)).toBe(second)
  expect(catalog.list().find(p => p.id === first)).toMatchObject({
    workspaceId: workspace, workspaceName: '原项目名', position: 0, folderPosition: 1,
  })
  catalog.renameWorkspace(first, '  产品  ')
  catalog.setFavorite(second, true)
  expect(catalog.list().every(p => p.workspaceName === '产品' && p.favorite)).toBe(true)
  catalog.detach(first)
  expect(catalog.folders(second)).toEqual([second])
  expect(catalog.primary(first)).toBe(first)
  expect(catalog.project(first)).toBe(grant)
  catalog.revoke(first)
  catalog.attach(second, first)
  expect(catalog.authorized(first)).toBe(false)
  expect(catalog.project(second)).toBe(peer)
  catalog.remove(second)
  expect(catalog.list()).toMatchObject([{ id: first, workspaceId: workspace, workspaceName: '产品', authorized: false }])
  expect(catalog.folders(first)).toEqual([first])
  expect(() => catalog.detach(first)).toThrow()
  catalog.clear()
})

it('keeps linked worktrees and the user order when a sidebar omits nested checkouts', () => {
  const main = { ...folder('repo', 1), kind: 'worktree' as const, favorite: true }
  const link = {
    ...folder('peer', 3), kind: 'worktree' as const,
    worktree: { common: '/repo/.git', commonIdentity: '1:2:4', adminIdentity: '1:2:5' },
  }
  const other = folder('other', 2)
  const catalog = new ProjectCatalog([other, main, link])
  const [a, b, c] = catalog.workspaces()
  expect([a, b, c].map(group => group.folderIds[0])).toEqual([main.id, link.id, other.id])
  catalog.reorder([c.id, a.id])
  expect(() => catalog.reorder([c.id])).toThrow()
  expect(() => catalog.reorder([c.id, c.id, a.id])).toThrow()
  expect(() => catalog.reorder([randomUUID(), a.id])).toThrow()
  main.lastOpenedAt = 100
  const restored = new ProjectCatalog([...catalog.records.values()], catalog.workspaces())
  expect(restored.workspaces()).toEqual([c, b, a])
  expect(restored.list().find(p => p.id === link.id)).toMatchObject({
    isLinkedWorktree: true, parentProjectId: main.id, position: 1,
  })
})

it('keeps the workspace title through detach and honors manual ordering after favoriting', () => {
  const a = folder('app', 2)
  const b = folder('backend', 1)
  const c = folder('other', 3)
  const catalog = new ProjectCatalog([a, b, c])
  const [other, root] = catalog.workspaces()
  catalog.attach(a.id, b.id)
  catalog.makePrimary(b.id)
  catalog.setFavorite(b.id, true)
  expect(catalog.workspaces().map(w => w.id)).toEqual([root.id, other.id])
  catalog.reorder([other.id, root.id])
  catalog.detach(a.id)
  expect(catalog.list().find(p => p.id === b.id)).toMatchObject({
    workspaceId: root.id, workspaceName: 'app', position: 1, favorite: true,
  })
  const long = folder('a'.repeat(61), 2)
  const another = new ProjectCatalog([long, b])
  another.attach(long.id, b.id)
  expect(another.workspaces()[0].name).toBeUndefined()
})

it('reserves the private cwd only on demand and never restores a stored path as its grant', async () => {
  const base = temporary()
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, base)
  const project = folder('other', 1)
  const virtual = { ...folder('prior', 2), projectless: true as const, rememberAccess: true, root: join(base, 'prior') }
  mkdirSync(virtual.root)
  const catalog = new ProjectCatalog([project, virtual])
  expect(catalog.authorized(virtual.id)).toBe(false)
  const id = catalog.ensureProjectless()
  expect(id).toBe(virtual.id)
  const grant = catalog.project(id)
  expect(grant.root).toBe(join(base, 'everon-chat-' + id))
  expect(catalog.ensureProjectless()).toBe(id)
  expect(catalog.project(id)).toBe(grant)
  expect(catalog.workspaces().map(g => g.folderIds)).toEqual([[project.id]])
  expect(catalog.list().find(p => p.id === id)).toMatchObject({ projectless: true, authorized: true })
  expect(catalog.get(id).rememberAccess).toBe(false)
  await expect(catalog.authorize(grant.root, () => {})).rejects.toThrow()
  await expect(catalog.authorize(virtual.root, () => {}, id)).rejects.toThrow()
  await expect(catalog.addFolder(project.id, grant.root, () => {})).rejects.toThrow()
  expect(() => catalog.attach(project.id, id)).toThrow()
  expect(() => catalog.attach(id, project.id)).toThrow()
  expect(() => catalog.remove(id)).toThrow()
  catalog.clear()
})
