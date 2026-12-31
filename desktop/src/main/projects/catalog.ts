import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { LocalProject } from '@best/contracts'
import { ensure } from '../agent/errors'
import { checkWorktree, takeWorktree } from '../git/metadata'
import type { StoredProject, StoredWorkspace } from '../storage/persistence'
import {
  access, createProjectGrant, createProjectlessGrant, directory, openProject, releaseProject, type Project,
} from './access'
import { initialWorkspaces, keepWorkspaceName, singleFolder, workspaceNameSchema } from './organization'

function kind(root: string): LocalProject['kind'] {
  const marker = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  return marker?.isDirectory() || marker?.isFile() ? 'worktree' : 'folder'
}

// Orca distinguishes folder and worktree workspaces. A persistent workspace
// identity never doubles as the in-process grant used by file tools.
export class ProjectCatalog {
  readonly records = new Map<string, StoredProject>()
  private readonly grants = new Map<string, Project>()
  private groups: StoredWorkspace[]

  constructor(saved: StoredProject[] = [], workspaces?: StoredWorkspace[]) {
    this.groups = workspaces ? structuredClone(workspaces) : initialWorkspaces(saved)
    for (const item of saved) {
      // Legacy records were created by a picker or an approved worktree creation.
      // They did not distinguish explicit revocation from ending a login session.
      if (item.projectless) item.rememberAccess = false
      else item.rememberAccess ??= true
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

  projectlessId() {
    return [...this.records.values()].find(item => item.projectless)?.id
  }

  ensureProjectless() {
    const id = this.projectlessId() ?? randomUUID()
    if (this.authorized(id)) {
      this.project(id)
      return id
    }
    // Never authorize a stored path. This process creates the private cwd,
    // including when a temporary directory was cleaned between launches.
    const grant = createProjectlessGrant(id)
    ensure(![...this.records.values()].some(item => item.id !== id && item.root === grant.root),
      '无项目会话的临时目录已被其他项目占用')
    this.records.set(id, {
      id, name: '无项目', root: grant.root, identity: directory(grant.root), kind: 'folder',
      favorite: false, lastOpenedAt: this.records.get(id)?.lastOpenedAt ?? Date.now(),
      rememberAccess: false, projectless: true,
    })
    this.grants.set(id, grant)
    return id
  }

  private registeredGroups() {
    // A Git checkout can be unregistered independently of its linked peers.
    // Drop an absent anchor without discarding the remaining registrations.
    return this.groups.flatMap(group => {
      const folderIds = group.folderIds.filter(id => this.records.has(id))
      return folderIds.length ? [{ ...group, folderIds }] : []
    })
  }

  workspaces(): StoredWorkspace[] {
    return this.registeredGroups()
  }

  private workspace(folderId: string) {
    const group = this.groups.find(item => item.folderIds.includes(folderId))
    ensure(group, '项目已变化，请重新选择文件夹')
    return group
  }

  primary(folderId: string) {
    return this.workspace(folderId).folderIds[0]
  }

  folders(folderId: string) {
    return [...this.workspace(folderId).folderIds]
  }

  private unlink(group: StoredWorkspace, folderId: string) {
    if (group.folderIds[0] === folderId && group.folderIds.length > 1) {
      const primary = this.get(folderId)
      keepWorkspaceName(group, primary)
      this.get(group.folderIds[1]).favorite = primary.favorite
    }
    group.folderIds.splice(group.folderIds.indexOf(folderId), 1)
    if (!group.folderIds.length) this.groups.splice(this.groups.indexOf(group), 1)
  }

  attach(anchorId: string, folderId: string) {
    const group = this.workspace(anchorId)
    const previous = this.workspace(folderId)
    if (group === previous) return
    keepWorkspaceName(group, this.get(group.folderIds[0]))
    this.unlink(previous, folderId)
    group.folderIds.push(folderId)
  }

  async addFolder(anchorId: string, path: string, current: () => void) {
    const group = this.workspace(anchorId)
    const folderId = await this.authorize(path, () => {
      current()
      ensure(group === this.workspace(anchorId), '项目已变化，请重新选择文件夹')
    })
    this.attach(anchorId, folderId)
    return folderId
  }

  detach(folderId: string) {
    const group = this.workspace(folderId)
    ensure(group.folderIds.length > 1, '项目仅有一个文件夹')
    this.unlink(group, folderId)
    this.groups.splice(this.groups.indexOf(group) + 1, 0, singleFolder(folderId))
  }

  makePrimary(folderId: string) {
    const group = this.workspace(folderId)
    if (group.folderIds[0] === folderId) return
    const primary = this.get(group.folderIds[0])
    keepWorkspaceName(group, primary)
    group.folderIds.splice(group.folderIds.indexOf(folderId), 1)
    group.folderIds.unshift(folderId)
    this.get(folderId).favorite = primary.favorite
  }

  renameWorkspace(anchorId: string, name?: string) {
    const group = this.workspace(anchorId)
    const next = name?.trim()
    if (next) group.name = workspaceNameSchema.parse(next)
    else delete group.name
  }

  setFavorite(anchorId: string, favorite: boolean) {
    const group = this.workspace(anchorId)
    if (favorite && !this.get(group.folderIds[0]).favorite) {
      this.groups.splice(this.groups.indexOf(group), 1)
      this.groups.unshift(group)
    }
    for (const id of group.folderIds) this.get(id).favorite = favorite
  }

  reorder(workspaceIds: readonly string[]) {
    const groups = new Map(this.groups.map(group => [group.id, group]))
    const included = new Set(workspaceIds)
    const reason = '项目列表已变化，请重新排序'
    ensure(included.size && included.size === workspaceIds.length && workspaceIds.every(id => groups.has(id)), reason)
    // The sidebar may nest a linked worktree underneath its checkout. Keep
    // its slot instead of interpreting omission as a removal or a move.
    const main = this.mainCheckouts()
    let index = 0
    this.groups = this.groups.map(group => {
      if (included.has(group.id)) return groups.get(workspaceIds[index++])!
      const link = this.get(group.folderIds[0]).worktree
      ensure(group.folderIds.length === 1 && link && main.has(link.common), reason)
      return group
    })
  }

  remove(folderId: string) {
    const group = this.workspace(folderId)
    this.revoke(folderId)
    this.unlink(group, folderId)
    this.records.delete(folderId)
  }

  private mainCheckouts() {
    const main = new Map<string, string>()
    for (const item of this.records.values()) {
      if (item.kind === 'worktree' && !item.worktree) main.set(join(item.root, '.git'), item.id)
    }
    return main
  }

  list(): LocalProject[] {
    // Use the registered common directory, never a name or an imported .git file.
    const mainByCommon = this.mainCheckouts()
    const membership = new Map<string, Pick<LocalProject,
      'workspaceId' | 'workspaceName' | 'position' | 'folderPosition' | 'favorite'>>()
    this.registeredGroups().forEach((group, position) => {
      const first = this.get(group.folderIds[0])
      const workspaceName = group.name ?? first.alias ?? first.name
      group.folderIds.forEach((id, folderPosition) => {
        membership.set(id, {
          workspaceId: group.id, workspaceName, position, folderPosition, favorite: first.favorite,
        })
      })
    })
    return Array.from(this.records.values(), ({ id, name, alias, lastOpenedAt, kind, worktree, pluginGrants, guideSettings, projectless }) => {
      const parentProjectId = worktree && mainByCommon.get(worktree.common)
      return {
        id,
        name,
        alias,
        ...(projectless ? { projectless, favorite: false } : membership.get(id)!),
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
    if (expected) ensure(!this.get(expected).projectless, '无项目会话不支持目录授权')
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
      ensure(!existing.projectless, '无项目会话的临时目录不能用作项目文件夹')
      ensure(!source, '工作树已存在')
      this.verify(existing, grant)
      // Selecting an already open project must not invalidate the identity
      // held by pending reviews and a live PTY.
      if (this.grants.has(existing.id)) this.project(existing.id)
      else this.grants.set(existing.id, grant)
      existing.rememberAccess = true
      return existing.id
    }
    ensure(this.records.size < (this.projectlessId() ? 101 : 100), '项目已满，请移除不再使用的项目')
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
    this.groups.push(singleFolder(id))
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
