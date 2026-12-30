import { createHash } from 'node:crypto'
import { session, type Session } from 'electron'

// Adapted from Orca MIT (desktop/third-party/orca-LICENSE.txt):
// src/main/browser/sessions/partition-policies/browser-session-partition-policies.ts:
// configure each partition once, deny permissions, release listeners on close.
export function preparePartition(name: string): Session {
  const isolated = session.fromPartition(name, { cache: false })
  isolated.setPermissionCheckHandler(() => false)
  isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  isolated.setDevicePermissionHandler(() => false)
  isolated.setDisplayMediaRequestHandler((_request, reply) => reply({}))
  return isolated
}

// Ordinary sessions persist per account (sha256 of [api, userId]); private ones are ephemeral.
export function accountScope(account: { api: string; userId: number }) {
  return createHash('sha256').update(JSON.stringify([account.api, account.userId])).digest('hex')
}

export function ordinaryPartition(account: { api: string; userId: number }, profileId = 'default') {
  const base = 'persist:sidebar-' + accountScope(account)
  return profileId === 'default' ? base : base + '-p-' + profileId
}

export function privatePartition(id: string) {
  return 'sidebar-' + id
}
