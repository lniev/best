import type { LocalSnapshot, LocalTask } from '@best/contracts'
import { AgentError } from '../agent/errors'
import type { HostAdapter } from '../agent/registry'
import type { Access } from '../projects/access'
import type { SavedFullAccess } from '../storage/persistence'
import { permissionDirectory, permissionProgram } from './session'

const MAX_SAVED = 1000
const key = (projectId: string, agentId: string) => JSON.stringify([projectId, agentId])

// A saved full-access selection is only a hint: an entry exists only after it
// has been verified against the live project capability and current agent.
export class FullAccessMemory {
  // Insertion order is the eviction order once the cap is reached.
  private readonly records = new Map<string, SavedFullAccess>()

  constructor(
    initial: SavedFullAccess[],
    private readonly project: (id: string) => Access,
    private readonly available: (id: LocalTask['agentId']) => HostAdapter | undefined,
  ) {
    if (!Array.isArray(initial)) return
    for (const row of initial) {
      if (this.records.size >= MAX_SAVED) break
      if (!this.matches(row)) continue
      const k = key(row.projectId, row.agentId)
      if (this.records.has(k)) continue
      // Legacy conversation IDs are accepted but never kept.
      this.records.set(k, { projectId: row.projectId, agentId: row.agentId, program: row.program, directory: row.directory })
    }
  }

  // Reads the live program and directory identity; any failure is untrusted.
  private live(projectId: string, agentId: LocalTask['agentId']) {
    try {
      const adapter = this.available(agentId)
      if (!adapter || adapter.info.id !== agentId) return undefined
      const program = permissionProgram(adapter)
      if (!program) return undefined
      const directory = permissionDirectory(this.project(projectId))
      return program && directory ? { program, directory } : undefined
    } catch {
      return undefined
    }
  }

  private matches(row: unknown): row is SavedFullAccess {
    if (!row || typeof row !== 'object') return false
    const { agentId, projectId, program, directory } = row as SavedFullAccess
    if (typeof agentId !== 'string' || typeof projectId !== 'string' || !program || !directory) return false
    const now = this.live(projectId, agentId)
    return !!now && now.program === program && now.directory === directory
  }

  saved(): SavedFullAccess[] {
    return structuredClone([...this.records.values()])
  }

  set(projectId: string, agentId: LocalTask['agentId'], enabled: boolean): boolean {
    const k = key(projectId, agentId)
    if (!enabled) return this.records.delete(k)
    const now = this.live(projectId, agentId)
    if (!now) {
      this.records.delete(k)
      throw new AgentError('无法核验项目目录或代理程序，不能开启完全访问权限')
    }
    const existing = this.records.get(k)
    if (existing && existing.program === now.program && existing.directory === now.directory) return false
    this.records.delete(k)
    if (this.records.size >= MAX_SAVED) this.records.delete(this.records.keys().next().value!)
    this.records.set(k, { projectId, agentId, ...now })
    return true
  }

  allows(projectId: string, agentId: LocalTask['agentId']): boolean {
    const k = key(projectId, agentId)
    const row = this.records.get(k)
    if (!row) return false
    if (this.matches(row)) return true
    this.records.delete(k)
    return false
  }

  snapshot(): NonNullable<LocalSnapshot['projectFullAccess']> {
    return [...this.records.values()].map(({ projectId, agentId }) => ({ projectId, agentId }))
  }

  revoke(projectId: string) {
    for (const [k, row] of this.records) if (row.projectId === projectId) this.records.delete(k)
  }

  reconcile() {
    for (const [k, row] of this.records) if (!this.matches(row)) this.records.delete(k)
  }
}
