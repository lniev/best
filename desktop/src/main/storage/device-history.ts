import { ensure } from '../agent/errors'
import { projectListing } from '../projects/listing'
import { initialWorkspaces, mergeWorkspaces } from '../projects/organization'
import type { StoredProject, StoredState } from './persistence'

type ProjectRef = { projectId: string }
type ThreadRef = { conversationId: string }

function nonempty<T>(rows?: T[]) {
  return rows?.length ? rows : undefined
}

function sameDirectory(a: StoredProject, b: StoredProject) {
  return a.root === b.root && a.identity === b.identity && a.kind === b.kind && a.projectless === b.projectless
}

// Only a device database needs this upgrade. Existing directory IDs and
// account-bound rows remain unchanged. A repeated run needs no write.
export function migrateProjectOrganization(state: StoredState): StoredState {
  if (state.workspaces || !state.projects.length) return state
  return { ...state, workspaces: initialWorkspaces(state.projects) }
}

// Only native Agent conversations enter the device database. The retired
// best-local provider used a platform model and stays with its original login.
export function deviceHistory(state: StoredState, device: StoredState['device']): StoredState {
  const tasks = state.tasks.filter(task => task.agentId !== 'best-local')
  const threads = new Set(tasks.map(task => task.conversationId))
  for (const branch of state.branches ?? []) threads.add(branch.id)
  const active = state.activeConversationId
  return {
    device,
    projects: state.projects.map(item => ({ ...projectListing(item), rememberAccess: false })),
    workspaces: state.workspaces,
    tasks,
    handles: state.handles.filter(handle => handle.agentId !== 'best-local'),
    branches: state.branches,
    turnMemories: state.turnMemories,
    agentChoices: state.agentChoices,
    archives: nonempty(state.archives?.filter(entry => threads.has(entry.conversationId))),
    activeProjectId: state.activeProjectId,
    activeConversationId: active && threads.has(active) ? active : undefined,
  }
}

// A private save keeps the device secret, provider configuration, permissions,
// cloud layout and legacy platform conversations. It never mirrors local turns.
export function privateHistory(state: StoredState): StoredState {
  const tasks = state.tasks.filter(task => task.agentId === 'best-local')
  const threads = new Set(tasks.map(task => task.conversationId))
  const legacy = state.activeConversationId && threads.has(state.activeConversationId)
  const required = new Set(tasks.map(task => task.projectId))
  const projectless = state.projects.find(item => item.projectless)?.id
  const personal = (item: ProjectRef) => item.projectId !== projectless
  for (const plugin of state.backendPlugins ?? [])
    for (const grant of plugin.grants) required.add(grant.projectId)
  return {
    ...state,
    projects: state.projects.filter(item => !item.projectless && (
      item.rememberAccess !== false || required.has(item.id) || item.guideSettings)),
    workspaces: undefined,
    ...(projectless && {
      agentToolPermissions: state.agentToolPermissions?.filter(personal),
      fullAccessPermissions: state.fullAccessPermissions?.filter(personal),
      backendPlugins: state.backendPlugins?.map(plugin => ({ ...plugin, grants: plugin.grants.filter(personal) })),
    }),
    tasks,
    handles: state.handles.filter(handle => handle.agentId === 'best-local'),
    branches: undefined,
    turnMemories: undefined,
    agentChoices: undefined,
    archives: nonempty(state.archives?.filter(entry => threads.has(entry.conversationId))),
    activeProjectId: legacy ? state.activeProjectId : undefined,
    activeConversationId: legacy ? state.activeConversationId : undefined,
    migratedProfiles: undefined,
    pendingImports: undefined,
  }
}

// Preserve order within each source (an inserted compaction can postdate the
// queued turn it precedes). The destination transaction validates all links.
export function mergeHistory(current: StoredState, incoming: StoredState): StoredState {
  const source = deviceHistory(incoming, current.device)
  const projects = [...current.projects]
  const byPath = new Map(projects.map(item => [item.root, item]))
  const ids = new Map<string, string>()
  for (const item of source.projects) {
    if (item.projectless) {
      const temporary = current.projects.find(p => p.projectless)
      if (temporary) {
        ids.set(item.id, temporary.id)
        continue
      }
    }
    const prior = byPath.get(item.root)
    if (prior) {
      ensure(sameDirectory(prior, item), '项目目录身份已变化，原始历史已保留')
      ids.set(item.id, prior.id)
    } else {
      projects.push(item)
      ids.set(item.id, item.id)
    }
  }
  function remap<T extends ProjectRef>(row: T): T {
    return { ...row, projectId: ids.get(row.projectId) ?? row.projectId }
  }
  const threads = new Set(current.tasks.map(task => task.conversationId))
  for (const branch of current.branches ?? []) threads.add(branch.id)
  for (const row of [...source.tasks, ...(source.branches ?? [])])
    ensure(!threads.has('conversationId' in row ? row.conversationId : row.id), '本机会话编号冲突，原始历史已保留')
  const activate = !current.activeProjectId && source.activeProjectId
  return {
    ...current, projects,
    workspaces: mergeWorkspaces(projects, current.workspaces, source.workspaces, ids),
    tasks: [...current.tasks, ...source.tasks.map(remap)],
    handles: [...current.handles, ...source.handles],
    branches: nonempty([...(current.branches ?? []), ...(source.branches ?? []).map(remap)]),
    turnMemories: nonempty([...(current.turnMemories ?? []), ...(source.turnMemories ?? []).map(remap)]),
    agentChoices: nonempty([...(current.agentChoices ?? []), ...(source.agentChoices ?? [])]),
    archives: nonempty([...(current.archives ?? []), ...(source.archives ?? [])]),
    activeProjectId: activate ? ids.get(activate) : current.activeProjectId,
    activeConversationId: activate ? source.activeConversationId : current.activeConversationId,
    migratedProfiles: [...(current.migratedProfiles ?? []), incoming.device.deviceId],
  }
}

// A live upgrade copies an immutable snapshot before the old desktop exits.
// Import only IDs created afterwards. Absence in the new database may mean
// that the user deliberately removed a conversation in another workspace.
export function finishImport(current: StoredState, incoming: StoredState): StoredState | undefined {
  const id = incoming.device.deviceId
  const copied = current.pendingImports?.find(entry => entry.profileId === id)
  if (!copied) return
  const source = deviceHistory(incoming, incoming.device)
  const previous = new Set(copied.tasks)
  const tasks = source.tasks.filter(task => !previous.has(task.id))
  const branches = source.branches?.filter(b => !copied.branches.includes(b.id))
  const changed = new Set(tasks.map(task => task.conversationId))
  for (const branch of branches ?? []) changed.add(branch.id)
  const needed = new Set(tasks.map(task => task.projectId))
  for (const branch of branches ?? []) needed.add(branch.projectId)
  for (const item of source.projects) if (!copied.projects.includes(item.id)) needed.add(item.id)
  // A newly added folder may belong to a checkout that was already copied.
  // Use a still-present anchor for the remap, without reviving a removed one.
  if (source.workspaces) {
    const byId = new Map(source.projects.map(item => [item.id, item]))
    const byPath = new Map(current.projects.map(item => [item.root, item]))
    for (const group of source.workspaces) {
      if (!group.folderIds.some(id => needed.has(id))) continue
      const primary = byId.get(group.folderIds[0])
      const live = primary && byPath.get(primary.root)
      if (primary && live && sameDirectory(primary, live)) needed.add(primary.id)
    }
  }
  const projects = source.projects.filter(p => needed.has(p.id))
  const pendingImports = nonempty(current.pendingImports?.filter(entry => entry.profileId !== id))
  if (!projects.length) return { ...current, pendingImports }
  const delta = {
    ...source, projects, tasks, branches,
    turnMemories: source.turnMemories?.filter(row => !previous.has(row.taskId)),
    agentChoices: source.agentChoices?.filter(row => changed.has(row.conversationId)),
    archives: source.archives?.filter(row => changed.has(row.conversationId)),
    handles: source.handles.filter(row => changed.has(row.conversationId)),
    activeProjectId: undefined, activeConversationId: undefined,
  }
  // Reuse the canonical directory mapping, retaining earlier turns when
  // the old client appended to an already imported conversation.
  const extra = mergeHistory({
    device: current.device, projects: current.projects, workspaces: current.workspaces, tasks: [], handles: [],
  }, delta)
  const unchanged = (row: ThreadRef) => !changed.has(row.conversationId)
  return {
    ...current, pendingImports, projects: extra.projects,
    workspaces: extra.workspaces,
    tasks: [...current.tasks, ...extra.tasks],
    branches: nonempty([...(current.branches ?? []), ...(extra.branches ?? [])]),
    handles: [...current.handles.filter(unchanged), ...extra.handles],
    turnMemories: nonempty([...(current.turnMemories ?? []), ...(extra.turnMemories ?? [])]),
    agentChoices: nonempty([...(current.agentChoices ?? []).filter(unchanged), ...(extra.agentChoices ?? [])]),
    archives: nonempty([...(current.archives ?? []).filter(unchanged), ...(extra.archives ?? [])]),
  }
}

function accountLayout(layout: StoredState['layout'], ids: Map<string, string>, live: Set<string>) {
  if (!layout) return
  if ([...ids].every(([from, to]) => from === to) &&
      Object.values(layout.cloudProjects ?? {}).every(id => live.has(id))) return layout
  const mapped = (id: string) => ids.get(id) ?? id
  return {
    ...layout,
    tabs: layout.tabs.map(tab => tab.kind === 'preview' ? { ...tab, projectId: mapped(tab.projectId) } : tab),
    toolGroups: layout.toolGroups?.map(group =>
      group.projectId ? { ...group, projectId: mapped(group.projectId) } : group),
    cloudProjects: layout.cloudProjects && Object.fromEntries(
      Object.entries(layout.cloudProjects)
        .map(([thread, id]) => [thread, mapped(id)])
        .filter(([, id]) => live.has(id)),
    ),
  }
}

export function workspaceHistory(shared: StoredState, original: StoredState): StoredState {
  const personal = privateHistory(original)
  const byPath = new Map(original.projects.map(item => [item.root, item]))
  const ids = new Map<string, string>()
  const trusted = new Set<string>()
  const projects: StoredProject[] = shared.projects.map(item => {
    const previous = byPath.get(item.root)
    const project = { ...projectListing(item), rememberAccess: false }
    if (item.projectless || !previous || !sameDirectory(previous, item)) return project
    ids.set(previous.id, item.id)
    // Never transfer a grant just because two registrations share a path.
    if (previous.id !== item.id) return project
    if (previous.rememberAccess !== false) trusted.add(item.id)
    return {
      ...project, rememberAccess: previous.rememberAccess,
      pluginGrants: previous.pluginGrants, automationGrants: previous.automationGrants,
      guideSettings: previous.guideSettings,
    }
  })
  const live = new Set(projects.map(item => item.id))
  const allowed = (row: ProjectRef) => trusted.has(row.projectId)
  const legacy = personal.tasks.filter(row => live.has(ids.get(row.projectId) ?? row.projectId))
  const legacyThreads = new Set(legacy.map(task => task.conversationId))
  const visible = (row: ThreadRef) => legacyThreads.has(row.conversationId)
  const active = personal.activeConversationId && legacyThreads.has(personal.activeConversationId)
  return {
    ...personal,
    projects,
    workspaces: shared.workspaces,
    tasks: [...shared.tasks, ...legacy.map(task => ({ ...task, projectId: ids.get(task.projectId) ?? task.projectId }))],
    handles: [...shared.handles, ...personal.handles.filter(visible)],
    branches: shared.branches,
    turnMemories: shared.turnMemories,
    agentChoices: shared.agentChoices,
    archives: nonempty([...(shared.archives ?? []), ...(personal.archives ?? []).filter(visible)]),
    activeProjectId: active && personal.activeProjectId ? ids.get(personal.activeProjectId) : shared.activeProjectId,
    activeConversationId: active ? personal.activeConversationId : shared.activeConversationId,
    layout: accountLayout(personal.layout, ids, live),
    agentToolPermissions: personal.agentToolPermissions?.filter(allowed),
    fullAccessPermissions: personal.fullAccessPermissions?.filter(allowed),
    backendPlugins: personal.backendPlugins?.map(plugin => ({ ...plugin, grants: plugin.grants.filter(allowed) })),
  }
}
