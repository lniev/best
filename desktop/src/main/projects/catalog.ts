import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { LocalProject } from '@best/contracts'
import { ensure } from '../agent/errors'
import { checkWorktree, takeWorktree } from '../git/metadata'
import type { StoredProject } from '../storage/persistence'
import { access, createProjectGrant, directory, openProject, releaseProject, type Project } from './access'

function kind(root: string): LocalProject['kind'] {
  const marker = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  return marker?.isDirectory() || marker?.isFile() ? 'worktree' : 'folder'
}

// Orca distinguishes folder and worktree workspaces. A persistent workspace
// identity never doubles as the in-process grant used by file tools.
export class ProjectCatalog {
  readonly records = new Map<string, StoredProject>()
  private readonly grants = new Map<string, Project>()

  constructor(saved: StoredProject[] = []) {
    for (const item of saved) {
      // Legacy records were created by a picker or an approved worktree creation.
      // They did not distinguish explicit revocation from ending a login session.
      item.rememberAccess ??= true
      this.records.set(item.id, item)
      if (!item.rememberAccess) {
        delete item.automationGrants
        delete item.pluginGrants
        continue
      }
      try {
        const grant = createProjectGrant(item.root)
        this.verify(item, grant)
        this.grants.set(item.id, grant)
      } catch {
        // A missing volume or changed checkout must not block other projects or history.
      }
    }
  }

  list(): LocalProject[] {
    // Use the registered common directory, never a name or an imported .git file.
    const mainByCommon = new Map<string, string>()
    for (const project of this.records.values()) {
      if (project.kind === 'worktree' && !project.worktree)
        mainByCommon.set(join(project.root, '.git'), project.id)
    }
    return Array.from(this.records.values(), ({ id, name, alias, favorite, lastOpenedAt, kind, worktree, pluginGrants, guideSettings }) => {
      const parentProjectId = worktree && mainByCommon.get(worktree.common)
      return {
        id,
        name,
        alias,
        favorite,
        lastOpenedAt,
        kind,
        authorized: this.authorized(id),
        ...(worktree && { isLinkedWorktree: true }),
        ...(parentProjectId && { parentProjectId }),
        ...(pluginGrants && {
          pluginGrants: pluginGrants.map(({ installationId, name, actions }) => ({
            installationId,
            name,
            actions: [...actions],
          })),
        }),
        ...(guideSettings && { guideSettings }),
      }
    })
  }

  get(id: string) {
    const item = this.records.get(id)
    ensure(item, '项目不存在，请重新选择')
    return item
  }

  authorized(id: string) {
    return this.grants.has(id)
  }

  project(id: string) {
    const grant = this.grants.get(id)
    ensure(grant, '请先重新授权原项目目录')
    try {
      const permission = access(grant)
      if (permission.worktree) checkWorktree(grant.root, permission.worktree)
      return grant
    } catch (error) {
      this.release(id)
      throw error
    }
  }

  private verify(existing: StoredProject, grant: Project) {
    const { root } = grant
    const identity = directory(root)
    const workspaceKind = kind(root)
    const permission = access(grant)
    ensure(
      existing.root === root && existing.identity === identity && existing.kind === workspaceKind,
      '所选文件夹与原项目不匹配。请重新选择原目录，或把新目录添加为独立项目',
    )
    if (existing.worktree) {
      checkWorktree(root, existing.worktree)
      permission.worktree = existing.worktree
    }
  }

  async authorize(path: string, current: () => void, expected?: string) {
    return this.open(path, current, expected)
  }

  async authorizeWorktree(path: string, source: Project, current: () => void) {
    return this.open(path, current, undefined, source)
  }

  private async open(path: string, current: () => void, expected?: string, source?: Project) {
    const grant = await openProject(path)
    current()
    const { root, name } = grant
    const existing = expected ? this.get(expected) : [...this.records.values()].find((p) => p.root === root)
    if (existing) {
      ensure(!source, '工作树已存在')
      this.verify(existing, grant)
      // Selecting an already open project must not invalidate the identity
      // held by pending reviews and a live PTY.
      if (this.grants.has(existing.id)) this.project(existing.id)
      else this.grants.set(existing.id, grant)
      existing.rememberAccess = true
      return existing.id
    }
    ensure(this.records.size < 100, '项目已满，请移除不再使用的项目')
    const identity = directory(root)
    const workspaceKind = kind(root)
    const permission = access(grant)
    if (source) {
      ensure([...this.grants.values()].includes(source), '原仓库授权已失效')
      permission.worktree = takeWorktree(access(source), root)
    }
    const id = randomUUID()
    this.records.set(id, {
      id,
      root,
      identity,
      rememberAccess: true,
      ...(permission.worktree && { worktree: permission.worktree }),
      name,
      kind: workspaceKind,
      favorite: false,
      lastOpenedAt: Date.now(),
    })
    this.grants.set(id, grant)
    return id
  }

  private release(id: string) {
    const grant = this.grants.get(id)
    if (grant) releaseProject(grant)
    this.grants.delete(id)
  }

  revoke(id: string) {
    const project = this.get(id)
    project.rememberAccess = false
    delete project.automationGrants
    delete project.pluginGrants
    this.release(id)
  }

  clear() {
    for (const id of this.grants.keys()) this.release(id)
  }
}
