import { AgentError, ensure, HistoryBusyError } from '../agent/errors'
import { openProfilePersistence, type Persistence } from './persistence'
import {
  discardEmptySession,
  markSessionInitialized,
  openExistingDeviceProfile,
  openSessionProfile,
  type openPrivateProfile,
} from './private-profile'

export function openSessionDatabase(
  profileRoot: string,
  home: string,
): { store: Persistence; files: ReturnType<typeof openPrivateProfile> } {
  let files: ReturnType<typeof openSessionProfile> | undefined
  let store: Persistence | undefined
  try {
    // Only a new or explicitly staged database can import the old profile.
    // A deliberately emptied, initialized session database always wins.
    let source: Persistence | undefined
    function previous() {
      const profile = openExistingDeviceProfile(profileRoot)
      if (profile) source = openProfilePersistence(profile, true)
      return source
    }
    try {
      // Take the source lock before allocating a key or empty database.
      files = openSessionProfile(home, previous)
      store = openProfilePersistence(files, false, source, () => {
        const latest = previous()
        ensure(latest)
        return latest
      })
    } finally {
      source?.close()
    }
    markSessionInitialized(files)
    return { store, files }
  } catch (error) {
    try {
      if (store) store.close()
      else if (files) discardEmptySession(files)
    } finally {
      files?.release()
    }
    if (error instanceof HistoryBusyError) throw error
    throw new AgentError('本机会话存储不可用，请检查目录权限、版本与其他运行实例')
  }
}
