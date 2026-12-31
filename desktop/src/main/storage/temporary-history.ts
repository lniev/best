import { randomBytes, randomUUID } from 'node:crypto'
import { deviceHistory, migrateProjectOrganization } from './device-history'
import type { StoredState } from './persistence'

// One instance per desktop host, without a disk store or a remembered login.
export class TemporaryHistory {
  private state?: StoredState

  load() {
    // ProjectCatalog and TaskJournal mutate the records they receive.
    return structuredClone(this.state)
  }

  save(history: Omit<StoredState, 'device'>) {
    // The projection requires a device record. Never use an account credential.
    const device = { deviceId: randomUUID(), deviceSecret: randomBytes(32).toString('hex') }
    this.state = migrateProjectOrganization(deviceHistory({ ...history, device }, device))
  }
}
