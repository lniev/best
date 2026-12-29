import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { AgentError } from '../../../../src/main/agent/errors'
import type { HostAdapter } from '../../../../src/main/agent/registry'
import { FullAccessMemory } from '../../../../src/main/permissions/full-access'
import { permissionDirectory, permissionProgram } from '../../../../src/main/permissions/session'
import { access, createProjectGrant, releaseProject, type Access, type Project } from '../../../../src/main/projects/access'
import type { SavedFullAccess } from '../../../../src/main/storage/persistence'

const base = realpathSync(tmpdir())
const projects: Project[] = []
const roots: string[] = []

afterEach(() => {
  for (const grant of projects.splice(0)) releaseProject(grant)
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeProject(name: string): { grant: Access; id: string } {
  const root = join(base, 'best-full-' + name + '-' + randomUUID())
  mkdirSync(root)
  roots.push(root)
  writeFileSync(join(root, 'note.txt'), 'plain text')
  const project = createProjectGrant(root)
  projects.push(project)
  return { grant: access(project), id: randomUUID() }
}

const adapter = (overrides: Partial<HostAdapter> = {}, id: LocalTask['agentId'] = 'codex') =>
  ({
    info: { id, name: id, available: true, resume: true, models: [] },
    executable: 'fake-cli --flag',
    fingerprint: 'a'.repeat(64),
    run: async () => {},
    ...overrides,
  }) as HostAdapter

const claude = (overrides: Partial<HostAdapter> = {}) => adapter(overrides, 'claude')

const grantFor = (projectId: string, a: HostAdapter, p: Access, extra: Partial<SavedFullAccess> = {}): SavedFullAccess => ({
  projectId,
  agentId: a.info.id,
  program: permissionProgram(a)!,
  directory: permissionDirectory(p)!,
  ...extra,
})

const memoryOf = (initial: SavedFullAccess[], p: { grant: Access; id: string }, a: HostAdapter) =>
  new FullAccessMemory(initial, (id) => {
    if (id !== p.id) throw new Error('missing')
    return p.grant
  }, (id) => (id === a.info.id ? a : undefined))

describe('FullAccessMemory', () => {
  it('sets, dedupes legacy and new explicit records, and restores after restart', () => {
    const p = makeProject('restore')
    const a = adapter()
    const memory = memoryOf([], p, a)
    expect(memory.snapshot()).toEqual([])
    expect(memory.set(p.id, 'codex', true)).toBe(true)
    expect(memory.set(p.id, 'codex', true)).toBe(false)
    expect(memory.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
    const record = memory.saved()
    expect(record).toEqual([grantFor(p.id, a, p.grant)])
    expect(record[0]).not.toHaveProperty('conversationId')

    const restarted = memoryOf(record, p, a)
    expect(restarted.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
    expect(restarted.allows(p.id, 'codex')).toBe(true)

    const legacy = [grantFor(p.id, a, p.grant, { conversationId: randomUUID() }), grantFor(p.id, a, p.grant)]
    const merged = memoryOf(legacy, p, a)
    expect(merged.saved()).toEqual([grantFor(p.id, a, p.grant)])
    expect(merged.saved()[0]).not.toHaveProperty('conversationId')
    expect(merged.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
  })

  it('revokes a project without touching other projects or agents', () => {
    const p = makeProject('revoke')
    const other = makeProject('other')
    const codex = adapter()
    const otherAgent = claude()
    const memory = new FullAccessMemory([], (id) => (id === p.id ? p.grant : other.grant), (id) =>
      id === 'codex' ? codex : otherAgent,
    )
    memory.set(p.id, 'codex', true)
    memory.set(p.id, 'claude', true)
    memory.set(other.id, 'codex', true)
    memory.revoke(p.id)
    expect(memory.snapshot()).toEqual([{ projectId: other.id, agentId: 'codex' }])
    memory.set(p.id, 'codex', true)
    expect(memory.allows(p.id, 'codex')).toBe(true)
    expect(memory.allows(other.id, 'codex')).toBe(true)
    expect(memory.allows(p.id, 'claude')).toBe(false)
    memory.set(p.id, 'codex', false)
    expect(memory.allows(p.id, 'codex')).toBe(false)
  })

  it('isolates exact project and agent identities', () => {
    const p = makeProject('isolate')
    const other = makeProject('other')
    const codex = adapter()
    const memory = new FullAccessMemory([], (id) => (id === p.id ? p.grant : other.grant), (id) =>
      id === 'codex' ? codex : undefined,
    )
    memory.set(p.id, 'codex', true)
    expect(memory.allows(p.id, 'codex')).toBe(true)
    expect(memory.allows(other.id, 'codex')).toBe(false)
    expect(memory.allows(p.id, 'claude')).toBe(false)
    const restarted = new FullAccessMemory(memory.saved(), (id) => (id === p.id ? p.grant : other.grant), (id) =>
      id === 'codex' ? codex : undefined,
    )
    expect(restarted.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
    expect(restarted.allows(p.id, 'codex')).toBe(true)
    expect(restarted.allows(other.id, 'codex')).toBe(false)
  })

  it('drops invalid entries when the program, directory or project capability changes', () => {
    const p = makeProject('stale')
    const a = adapter()
    const record = [grantFor(p.id, a, p.grant)]
    const replaced = adapter({ fingerprint: 'b'.repeat(64) })
    expect(memoryOf(record, p, replaced).saved()).toEqual([])
    expect(new FullAccessMemory(record, () => p.grant, () => undefined).saved()).toEqual([])
    const wrongDir = [{ ...record[0], directory: 'c'.repeat(64) }]
    expect(memoryOf(wrongDir, p, a).saved()).toEqual([])

    let revoked = false
    const live = new FullAccessMemory(
      record,
      () => {
        if (revoked) throw new Error('revoked')
        return p.grant
      },
      () => a,
    )
    expect(live.allows(p.id, 'codex')).toBe(true)
    revoked = true
    expect(live.allows(p.id, 'codex')).toBe(false)
    expect(live.saved()).toEqual([])
    expect(live.snapshot()).toEqual([])

    const replacedLive = new FullAccessMemory(record, () => p.grant, () => replaced)
    expect(replacedLive.saved()).toEqual([])
    expect(replacedLive.allows(p.id, 'codex')).toBe(false)
    expect(replacedLive.saved()).toEqual([])
  })

  it('rejects enabling without a valid fingerprint or verifiable identities', () => {
    const p = makeProject('deny')
    for (const broken of [
      adapter({ fingerprint: undefined }),
      adapter({ executable: undefined }),
      adapter({ executable: '' }),
      adapter({ info: { id: 'codex', name: 'Codex', available: false, resume: true, models: [] } }),
    ]) {
      const memory = memoryOf([], p, broken)
      expect(() => memory.set(p.id, 'codex', true)).toThrow(AgentError)
      expect(memory.saved()).toEqual([])
      expect(memory.snapshot()).toEqual([])
    }
    const memory = new FullAccessMemory([], () => {
      throw new Error('gone')
    }, () => adapter())
    expect(() => memory.set(p.id, 'codex', true)).toThrow(AgentError)
    expect(memory.set(p.id, 'codex', false)).toBe(false)
    expect(memoryOf([], p, adapter()).set('unknown', 'codex', false)).toBe(false)

    const ok = memoryOf([], p, adapter())
    ok.set(p.id, 'codex', true)
    const gone = new FullAccessMemory(ok.saved(), () => {
      throw new Error('gone')
    }, () => adapter())
    expect(gone.allows(p.id, 'codex')).toBe(false)
  })

  it('does not read disk in snapshot and keeps saved snapshots immutable', () => {
    const p = makeProject('snapshot')
    const a = adapter()
    let lookups = 0
    const memory = new FullAccessMemory(
      [grantFor(p.id, a, p.grant)],
      (id) => {
        lookups += 1
        if (id !== p.id) throw new Error('missing')
        return p.grant
      },
      () => a,
    )
    const afterInit = lookups
    expect(memory.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
    expect(lookups).toBe(afterInit)

    memory.set(p.id, 'codex', true)
    const saved = memory.saved()
    saved[0].program = 'd'.repeat(64)
    saved.push({ ...saved[0], agentId: 'claude' })
    expect(memory.saved()).toEqual([grantFor(p.id, a, p.grant)])
    const snapshot = memory.snapshot()
    snapshot.push({ projectId: 'x', agentId: 'codex' })
    snapshot[0].agentId = 'claude'
    expect(memory.snapshot()).toEqual([{ projectId: p.id, agentId: 'codex' }])
  })

  it('keeps one record per project and agent, capped at 1000, evicting the oldest on add', () => {
    const p = makeProject('limit')
    const a = adapter()
    const first = grantFor(p.id, a, p.grant)
    const many: SavedFullAccess[] = [first, ...Array.from({ length: 999 }, () => ({ ...first, projectId: randomUUID() }))]
    let lastLookup = 0
    const memory = new FullAccessMemory(
      many,
      () => {
        lastLookup += 1
        return p.grant
      },
      () => a,
    )
    expect(many.length).toBe(1000)
    const afterInit = lastLookup
    expect(memory.snapshot()).toHaveLength(1000)
    expect(lastLookup).toBe(afterInit)
    expect(memory.set(p.id, 'codex', true)).toBe(false)
    expect(memory.saved()).toHaveLength(1000)
    const extra = makeProject('extra')
    const grown = new FullAccessMemory(memory.saved(), (id) => id === extra.id ? extra.grant : p.grant, () => a)
    expect(grown.saved()).toHaveLength(1000)
    expect(grown.set(extra.id, 'codex', true)).toBe(true)
    expect(grown.saved()).toHaveLength(1000)
    expect(grown.snapshot()[999]).toEqual({ projectId: extra.id, agentId: 'codex' })
    expect(grown.allows(p.id, 'codex')).toBe(false)
    expect(grown.allows(extra.id, 'codex')).toBe(true)
  })

  it('invalidates grants when the program changes, even if it is restored later', () => {
    const p = makeProject('program')
    const codexA = adapter()
    const codexB = adapter({ fingerprint: 'b'.repeat(64) })
    let current: HostAdapter = codexA
    const make = (initial: SavedFullAccess[]) => new FullAccessMemory(initial, () => p.grant, (id) =>
      id === 'codex' ? current : undefined,
    )

    const active = make([])
    active.set(p.id, 'codex', true)
    current = codexB
    expect(active.allows(p.id, 'codex')).toBe(false)
    current = codexA
    expect(active.allows(p.id, 'codex')).toBe(false)

    const reconciles = make([grantFor(p.id, codexA, p.grant)])
    current = codexB
    reconciles.reconcile()
    current = codexA
    expect(reconciles.allows(p.id, 'codex')).toBe(false)
    expect(reconciles.saved()).toEqual([])

    const wrongAgent = new FullAccessMemory(
      [grantFor(p.id, codexA, p.grant)],
      () => p.grant,
      (id) => adapter({}, id === 'claude' ? 'codex' : 'claude'),
    )
    expect(wrongAgent.allows(p.id, 'claude')).toBe(false)
    expect(wrongAgent.saved()).toEqual([])
  })
})
