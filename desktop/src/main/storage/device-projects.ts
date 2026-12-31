import { join } from 'node:path'
import { LOCAL_PROFILE_ID } from '../../shared/local-profile'
import { ensure } from '../agent/errors'
import { deviceHistory, finishImport, mergeHistory, privateHistory, workspaceHistory } from './device-history'
import {
  openPersistence, openProfilePersistence, type Persistence, type PreviewSnapshot, type StoredState,
} from './persistence'
import { openExistingLocalProfile } from './private-profile'
import { openSessionDatabase } from './session-database'
import { openSessionFiles } from './session-files'

// Import the full source or none of it. The receipt belongs to the device
// transaction, so a retry cannot resurrect a deleted conversation.
export function importHistory(target: Persistence, source: Persistence, original = source.load(), liveCopy = false) {
  const current = target.load()
  const profileId = original.device.deviceId
  const merged = current.migratedProfiles?.includes(profileId)
    ? (liveCopy ? undefined : finishImport(current, original))
    : mergeHistory(current, original)
  if (!merged) return current
  if (liveCopy) {
    merged.pendingImports = [...(current.pendingImports ?? []), {
      profileId, projects: original.projects.map(p => p.id),
      tasks: original.tasks.map(t => t.id),
      branches: (original.branches ?? []).map(b => b.id),
    }]
  }
  const tasks = merged.tasks.slice(current.tasks.length)
  target.save(merged, [], { source, tasks })
  return merged
}

export function openWorkspaceHistory(root: string, api: string, userId: number, sessionsHome = join(root, '.everon')) {
  let account: Persistence | undefined
  let opened: ReturnType<typeof openSessionDatabase> | undefined
  let local: Persistence | undefined
  try {
    try {
      // An existing account must be locked before opening the device. Take
      // the remaining locks before creating an account or pruning its assets.
      account = openPersistence(root, api, userId, () => {
        if (userId !== LOCAL_PROFILE_ID) {
          const files = openExistingLocalProfile(root)
          if (files) local = openProfilePersistence(files, true)
        }
        opened = openSessionDatabase(root, sessionsHome)
      })
      ensure(opened)
      if (local) importHistory(opened.store, local)
    } finally {
      local?.close()
    }
    const device = opened.store
    const original = account.load()
    const shared = importHistory(device, account, original)
    const sessions = openSessionFiles(opened.files, device)
    sessions.sync(shared)
    return combinedStore(device, account, original, shared, sessions)
  } catch (error) {
    try {
      opened?.store.close()
    } finally {
      account?.close()
    }
    throw error
  }
}

function combinedStore(
  device: Persistence,
  account: Persistence,
  original: StoredState,
  shared: StoredState,
  sessions: ReturnType<typeof openSessionFiles>,
) {
  let initial: StoredState | undefined = workspaceHistory(shared, original)
  let previous = JSON.stringify(original)
  let legacy = new Set(initial.tasks.filter(task => task.agentId === 'best-local').map(task => task.id))
  const owner = (taskId: string) => legacy.has(taskId) ? account : device
  const local = (state: StoredState) => ({
    ...deviceHistory(state, shared.device),
    migratedProfiles: shared.migratedProfiles,
    pendingImports: shared.pendingImports,
  })
  function validateOwner(state: StoredState) {
    ensure(state.device.deviceId === original.device.deviceId &&
      state.device.deviceSecret === original.device.deviceSecret)
  }
  return {
    directory: account.directory,
    load() {
      if (initial) {
        const snapshot = initial
        initial = undefined
        return snapshot
      }
      return workspaceHistory(device.load(), account.load())
    },
    save(state: StoredState, previews: PreviewSnapshot[] = []) {
      validateOwner(state)
      const personal = privateHistory(state)
      const next = JSON.stringify(personal)
      const privateIds = new Set(personal.tasks.map(task => task.id))
      const privatePreviews = previews.filter(entry => privateIds.has(entry.taskId))
      // A revocation is durable before any new device state is published.
      // Ordinary message updates do not rewrite the private database.
      if (previous !== next || privatePreviews.length) {
        account.save(personal, privatePreviews)
        previous = next
      }
      const snapshot = local(state)
      device.save(snapshot, previews.filter(entry => !privateIds.has(entry.taskId)))
      sessions.sync(snapshot)
      legacy = privateIds
      initial = undefined
    },
    checkpoint(state: StoredState) {
      validateOwner(state)
      const snapshot = local(state)
      device.save(snapshot)
      sessions.checkpoint(snapshot)
    },
    readPreview(taskId: string, index: number) {
      return owner(taskId).readPreview!(taskId, index)
    },
    saveExecutionImage(taskId: string, id: string, original: Uint8Array, thumbnail: Uint8Array) {
      return owner(taskId).saveExecutionImage!(taskId, id, original, thumbnail)
    },
    readExecutionImage(...args: Parameters<NonNullable<Persistence['readExecutionImage']>>) {
      return owner(args[0]).readExecutionImage!(...args)
    },
    close() {
      try {
        sessions.flush()
      } finally {
        try {
          device.close()
        } finally {
          account.close()
        }
      }
    },
  }
}
