import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ProjectCatalog } from '../../../../src/main/projects/catalog'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import {
  deviceHistory, finishImport, mergeHistory, migrateProjectOrganization, privateHistory, workspaceHistory,
} from '../../../../src/main/storage/device-history'
import {
  openPersistence, type Persistence, type StoredProject, type StoredState,
} from '../../../../src/main/storage/persistence'
import { openWorkspaceHistory } from '../../../../src/main/storage/device-projects'
import { LOCAL_PROFILE_SCOPE } from '../../../../src/main/storage/private-profile'
import { TemporaryHistory } from '../../../../src/main/storage/temporary-history'

const local = it.runIf(typeof process.getuid === 'function')
const roots: string[] = []
const stores: Persistence[] = []
function database() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-org-'))
  roots.push(root)
  return () => {
    const store = openPersistence(root, 'https://api.example.test', 1)
    stores.push(store)
    return store
  }
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function folder(name: string): StoredProject {
  return {
    id: randomUUID(), root: '/' + name, identity: '1:2:3', name, kind: 'folder',
    favorite: false, lastOpenedAt: 1, rememberAccess: false,
  }
}

function history(...projects: StoredProject[]): StoredState {
  return {
    device: { deviceId: randomUUID(), deviceSecret: 'a'.repeat(64) },
    projects, tasks: [], handles: [],
  }
}

function task(projectId: string): StoredState['tasks'][number] {
  return {
    id: randomUUID(), projectId, conversationId: randomUUID(), agentId: 'codex',
    prompt: 'hello', modelId: 'default', status: 'completed', createdAt: 1, changes: [], events: [],
  }
}

local('upgrades a legacy encrypted index once, keeping every directory and task ID on reorder', () => {
  const open = database()
  const first = open()
  const a = folder('one')
  const b = { ...folder('two'), favorite: true }
  const old = { ...first.load(), projects: [a, b], tasks: [task(a.id), task(b.id)] }
  first.save(old)
  first.close()
  const second = open()
  const migrated = migrateProjectOrganization(second.load())
  expect(migrated.workspaces?.map(w => w.folderIds)).toEqual([[b.id], [a.id]])
  expect(migrateProjectOrganization(migrated)).toBe(migrated)
  const catalog = new ProjectCatalog(migrated.projects, migrated.workspaces)
  catalog.attach(b.id, a.id)
  catalog.renameWorkspace(a.id, 'private name')
  catalog.makePrimary(a.id)
  second.save({ ...migrated, workspaces: catalog.workspaces() })
  second.close()
  expect(readFileSync(join(second.directory!, 'history.sqlite')).includes('private name')).toBe(false)
  const saved = open().load()
  expect(saved.tasks).toEqual(old.tasks)
  expect(saved.projects.map(p => p.id)).toEqual([a.id, b.id])
  expect(saved.workspaces).toEqual([{ id: migrated.workspaces![0].id, folderIds: [a.id, b.id], name: 'private name' }])
  expect(migrateProjectOrganization(saved)).toBe(saved)
})

it('maps a duplicate root to the device ID and keeps the original permissions private', () => {
  const a = folder('repo')
  const current = migrateProjectOrganization(history(a))
  const b = { ...a, id: randomUUID(), rememberAccess: true }
  const c = folder('sibling')
  const source = history(b, c)
  source.workspaces = [{ id: randomUUID(), folderIds: [b.id, c.id] }]
  source.tasks = [task(b.id), task(c.id)]
  source.fullAccessPermissions = [{ projectId: b.id, agentId: 'codex', directory: 'f'.repeat(64), program: 'f'.repeat(64) }]
  const merged = mergeHistory(current, source)
  expect(merged.workspaces).toEqual([{ id: current.workspaces![0].id, name: a.name, folderIds: [a.id, c.id] }])
  expect(merged.tasks.map(t => t.projectId)).toEqual([a.id, c.id])
  expect(current.workspaces![0].folderIds).toEqual([a.id])
  const visible = workspaceHistory(merged, source)
  expect(visible.workspaces).toEqual(merged.workspaces)
  expect(visible.projects.every(p => !p.rememberAccess)).toBe(true)
  expect(visible.fullAccessPermissions).toEqual([])
  expect(privateHistory(visible).workspaces).toBeUndefined()
  expect(() => mergeHistory(current, history({ ...b, identity: '9:9:9' }))).toThrow('身份')
  const completed = finishImport({
    ...current, pendingImports: [{ profileId: source.device.deviceId, projects: [b.id], tasks: [], branches: [] }],
  }, source)
  expect(completed?.workspaces).toEqual(merged.workspaces)
  const noExtraTurns = finishImport({
    ...current, pendingImports: [{ profileId: source.device.deviceId, projects: [b.id], tasks: [], branches: [] }],
  }, { ...source, tasks: [] })
  expect(noExtraTurns?.workspaces).toEqual(merged.workspaces)
})

local('retains regrouped folders and task IDs across login and logout without sharing access', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-org-login-'))
  roots.push(root)
  const a = { ...folder('guest'), rememberAccess: true }
  const b = folder('sibling')
  const tasks = [task(a.id), task(b.id)]
  const catalog = new ProjectCatalog([a, b])
  catalog.attach(a.id, b.id)
  catalog.renameWorkspace(a.id, 'group')
  const guest = () => openWorkspaceHistory(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
  const first = guest()
  try {
    first.save({ ...first.load(), projects: [a, b], workspaces: catalog.workspaces(), tasks })
  } finally {
    first.close()
  }
  const signedIn = openWorkspaceHistory(root, 'https://api.example.test', 9)
  try {
    const visible = signedIn.load()
    expect(visible.workspaces).toEqual(catalog.workspaces())
    expect(visible.projects.every(p => !p.rememberAccess)).toBe(true)
    const edited = new ProjectCatalog(visible.projects, visible.workspaces)
    edited.detach(b.id)
    signedIn.save({ ...visible, workspaces: edited.workspaces() })
  } finally {
    signedIn.close()
  }
  const restored = guest()
  try {
    const state = restored.load()
    expect(state.workspaces?.map(w => w.folderIds)).toEqual([[a.id], [b.id]])
    expect(state.projects.map(p => p.rememberAccess)).toEqual([true, false])
    expect(state.tasks).toEqual(tasks)
  } finally {
    restored.close()
  }
})

it('keeps the private cwd out of memberships, private grants and account history', () => {
  const temp = { ...folder('temp'), projectless: true as const }
  const ordinary = folder('app')
  const original = migrateProjectOrganization(history(temp, ordinary))
  original.fullAccessPermissions = [{ projectId: temp.id, agentId: 'codex', directory: 'a'.repeat(64), program: 'a'.repeat(64) }]
  expect(original.workspaces?.map(w => w.folderIds)).toEqual([[ordinary.id]])
  expect(privateHistory(original).projects).toEqual([])
  expect(privateHistory(original).fullAccessPermissions).toEqual([])
  const shared = deviceHistory(original, original.device)
  expect(shared.projects[0].projectless).toBe(true)
  expect(shared.fullAccessPermissions).toBeUndefined()
  const memory = new TemporaryHistory()
  memory.save(original)
  expect(memory.load()?.workspaces).toEqual(original.workspaces)
  expect(memory.load()?.projects[0]).toMatchObject({ projectless: true, rememberAccess: false })
})

local('validates one membership per directory, a separate temporary slot, and relocated native turns', () => {
  const store = database()()
  const projects = Array.from({ length: 100 }, (_, i) => folder('folder-' + i))
  const temp = { ...folder('temp'), projectless: true as const }
  const state = migrateProjectOrganization({ ...store.load(), projects: [...projects, temp] })
  const groups = state.workspaces!
  store.save(state)
  for (const workspaces of [
    groups.slice(1),
    [{ ...groups[0], id: groups[1].id }, ...groups.slice(1)],
    [{ ...groups[0], folderIds: [temp.id] }, ...groups.slice(1)],
    [{ ...groups[0], folderIds: [...groups[0].folderIds, ...groups[1].folderIds] }, ...groups.slice(1)],
  ]) expect(() => store.save({ ...state, workspaces })).toThrow()
  expect(() => store.save({ ...state, projects: [...projects, folder('extra')], workspaces: undefined })).toThrow()
  expect(() => store.save({ ...state, projects: [temp, { ...temp, id: randomUUID(), root: '/tmp2' }], workspaces: [] })).toThrow()
  const old = { ...task(projects[0].id), relocated: true as const }
  const current = { ...task(projects[0].id), conversationId: old.conversationId }
  const handle = { agentId: old.agentId, conversationId: old.conversationId, nativeId: 'new', program: '0'.repeat(64) }
  expect(() => store.save({ ...state, tasks: [old], handles: [handle] })).toThrow()
  const both = { ...state, tasks: [old, current] }
  expect(() => store.save({ ...both, handles: [{ ...handle, codexTurns: { [old.id]: randomUUID() } }] })).toThrow()
  store.save({ ...both, handles: [{ ...handle, codexTurns: { [current.id]: randomUUID() } }] })
  expect(store.load().tasks).toEqual(both.tasks)
})
