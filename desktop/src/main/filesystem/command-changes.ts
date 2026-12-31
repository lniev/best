import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AgentCommand, AgentTurn } from '@best/agent-core'
import type { LocalTask } from '@best/contracts'
import { directory, localToolsAvailable, type Access } from '../projects/access'
import type { TaskJournal } from '../storage/task-journal'
import { analyzeCommand } from './command-targets'
import { reviewable } from './explorer'
import { snapshot, target, type Snapshot } from './files'
import { commandBaseline, commandCandidates, turnBaseline } from './turn-baseline'
import type { FileRevision } from './turn-restore'

type Point = { parent?: string; file: Snapshot | null }
type Interval = { start: number; end: number }
type Prepared = { start: number; files: Map<string, Point | undefined>; conflicts: Set<string> }
type Running = {
  start: number
  cwd?: string
  writes: boolean
  paths: Map<string, Point | undefined>
  conflicts: Set<string>
}

// Scope collisions to the live directory grant. Two unrelated checkouts may
// have the same relative paths. No command text survives parsing.
const writers = new WeakMap<Access, Set<CommandChanges>>()
const maxPaths = 128
const maxBytes = 4 * 1024 * 1024
const maxFileBytes = 256 * 1024
const conflict = '多个任务同时修改同一文件，无法区分的变更未计入本轮。'
const pathKey = (path: string) => path.normalize().toLowerCase()

function point(project: Access, path: string): Point | undefined {
  if (!reviewable(path)) return
  try {
    const { absolute, parent } = target(project, path)
    const stat = lstatSync(absolute, { throwIfNoEntry: false })
    if (stat && stat.size > maxFileBytes) return
    return { parent, file: snapshot(project, path, 'preview') }
  } catch {
    // A command can create a missing parent directory. Only ENOENT beneath
    // verified directories establishes absence; a rejected link never does.
    try {
      project.current()
      let current = project.root
      for (const name of path.split('/').slice(0, -1)) {
        current = join(current, name)
        if (!lstatSync(current, { throwIfNoEntry: false })) return { file: null }
        directory(current)
      }
    } catch { /* inaccessible or replaced */ }
  }
}

export class CommandChanges {
  private readonly pending = new Map<string, Running>()
  private readonly prepared = new Map<string, Prepared>()
  private readonly closed = new Set<string>()
  private readonly explicit = new Set<string>()
  private readonly late = new Map<string, Interval>()
  private readonly windows: Interval[] = []
  private readonly peers: Set<CommandChanges>
  private readonly editing = new Set<string>()
  private refreshed?: ReturnType<typeof turnBaseline>
  private bytes = 0
  private started = Date.now()

  constructor(
    private readonly project: Access,
    private readonly task: LocalTask,
    private readonly journal: TaskJournal,
    private readonly signal: AbortSignal,
    private readonly record: (file: FileRevision, inferred: boolean) => void,
  ) {
    this.peers = writers.get(project) ?? new Set()
    writers.set(project, this.peers)
    if (!signal.aborted) {
      this.peers.add(this)
      signal.addEventListener('abort', () => this.clear(), { once: true })
    }
  }

  private clear() {
    this.peers.delete(this)
    this.pending.clear()
    this.prepared.clear()
  }

  private capture(path: string) {
    if (this.bytes >= maxBytes) return
    const before = point(this.project, path)
    this.bytes += before?.file ? Buffer.byteLength(before.file.text) : 0
    return before
  }

  // Native edits have stronger evidence than a shell hint. Keep their report
  // but never count a parallel editor's write as the result of our command.
  native(path: string, phase: 'start' | 'done' | 'failed') {
    const key = pathKey(path)
    if (phase === 'start') this.editing.add(key)
    else this.editing.delete(key)
    if (phase !== 'failed') this.conflicts(key)
  }

  private conflicts(key: string, current?: Running) {
    let found = false
    for (const peer of this.peers) {
      if (peer === this) continue
      if (peer.editing.has(key)) found = true
      // A proposal can be invalidated by an actual writer, but cannot
      // establish a conflict for that writer until execution is confirmed.
      for (const proposal of peer.prepared.values()) {
        for (const name of proposal.files.keys()) {
          if (pathKey(name) === key) proposal.conflicts.add(key)
        }
      }
      for (const other of peer.pending.values()) {
        for (const name of other.paths.keys()) {
          if (pathKey(name) !== key) continue
          other.conflicts.add(key)
          found = true
        }
      }
    }
    if (found && current) current.conflicts.add(key)
  }

  withApproval(approve: AgentTurn['approve']): AgentTurn['approve'] {
    return async (title, detail, scope) => {
      const decision = approve(title, detail, scope)
      if (scope?.kind !== 'command' || this.task.status !== 'waiting') return decision
      if (!(await decision) || this.signal.aborted) return false
      await this.resume()
      return !this.signal.aborted
    }
  }

  // User edits made while a command awaited permission predate its execution.
  async resume() {
    const opaque = [...this.pending.values()].some(item => item.writes && !item.paths.size) ||
      [...this.prepared.values()].some(item => !item.files.size)
    this.prepared.clear()
    if (!this.journal.isShared(this.task) && !this.task.compact && this.task.permission !== 'read-only') {
      this.refreshed = turnBaseline(this.project, this.signal)
      // Only an opaque command needs Git to establish its preimage before
      // dispatch. Explicit destinations have a synchronous checkpoint below.
      if (opaque) await this.refreshed
    }
    this.started = Date.now()
    for (const command of this.pending.values()) {
      command.start = this.started
      for (const path of command.paths.keys()) command.paths.set(path, this.capture(path))
    }
  }

  event(event: AgentCommand) {
    const { id, phase } = event
    if (!localToolsAvailable || this.task.compact || this.task.permission === 'read-only' ||
        this.signal.aborted || !id || this.closed.has(id)) return
    const prior = this.pending.get(id)
    if (!prior && (this.pending.size >= 64 || this.closed.size >= 2048)) return
    const now = Date.now()
    const prepared = this.prepared.get(id)
    if (phase === 'prepare') {
      if (prior || prepared || this.prepared.size >= 32) return
      const { paths, writes } = analyzeCommand(this.project.root, event)
      if (writes) this.prepared.set(id, {
        start: now,
        files: new Map(paths.map(path => [path, this.capture(path)])),
        conflicts: new Set(),
      })
      return
    }
    this.prepared.delete(id)
    // On resume the early tool call may not be available. Codex stamps the
    // PTY startup just after spawn; allow for a fast write before that stamp.
    const reported = event.startedAtMs
    const start = this.task.agentId === 'codex' && reported !== undefined &&
      Number.isSafeInteger(reported) && reported >= this.started && reported <= now
      ? Math.max(this.started, reported - 32) : now
    const command: Running = prior ?? {
      start: prepared?.start ?? start, writes: true, paths: new Map(), conflicts: prepared?.conflicts ?? new Set(),
    }
    if (phase === 'start') {
      this.pending.set(id, command)
    } else {
      this.pending.delete(id)
      this.closed.add(id)
      if (phase === 'cancelled') return
    }
    if (event.cwd) command.cwd = event.cwd
    const hints = analyzeCommand(this.project.root, { ...event, cwd: command.cwd })
    if (event.command || !hints.writes) command.writes = hints.writes
    if (!command.writes) return
    for (const path of hints.paths) {
      if (command.paths.has(path) || this.explicit.size >= maxPaths) continue
      this.conflicts(pathKey(path), command)
      this.explicit.add(path)
      const early = prepared?.files.get(path)
      command.paths.set(path, early ?? (phase === 'start' ? this.capture(path) : undefined))
    }
    if (phase === 'start') return
    const range = { start: prior || prepared || reported !== undefined ? command.start : this.started, end: now }
    if (!command.paths.size && (prior || prepared) && this.windows.length < 128) this.windows.push(range)
    for (const [path, before] of command.paths) {
      if (command.conflicts.has(pathKey(path))) {
        this.late.delete(path)
        this.task.changeNotice ??= conflict
        continue
      }
      const after = point(this.project, path)
      if (!after?.parent) continue
      if (!before || before.file?.version === after.file?.version) {
        // Some providers first reveal the input at completion. A timestamp
        // alone is never a before-image; resolve only against a proven seed.
        if (!this.late.has(path)) this.late.set(path, range)
        continue
      }
      if (before.parent && before.parent !== after.parent) continue
      this.late.delete(path)
      this.record({ path, parent: after.parent, before: before.file, after: after.file }, false)
    }
  }

  async finish(baseline: Map<string, Snapshot | null> | undefined, known: (path: string) => boolean) {
    // ACP may report a permitted command without a terminal tool update.
    if (this.task.agentId !== 'claude' && this.task.agentId !== 'codex') {
      for (const [id, entry] of this.pending) {
        if (entry.paths.size) this.event({ id, phase: 'done' })
      }
    }
    this.clear()
    // With parallel writers only explicit before/after pairs are usable.
    const unsafe = () => this.signal.aborted || this.journal.isShared(this.task)
    if (!baseline || unsafe() || (!this.windows.length && !this.late.size)) return
    const refreshed = await this.refreshed
    const budget = AbortSignal.any([this.signal, AbortSignal.timeout(700)])
    const paths = new Set(this.late.keys())
    if (this.windows.length) {
      for (const path of await commandCandidates(this.project, budget, refreshed ?? baseline))
        if (!this.explicit.has(path)) paths.add(path)
    }
    let inspected = 0
    for (const path of paths) {
      if (unsafe() || budget.aborted || ++inspected > 1024) break
      if (known(path) || !reviewable(path)) continue
      try {
        const { absolute, parent } = target(this.project, path)
        const stat = lstatSync(absolute, { throwIfNoEntry: false })
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFileBytes)) continue
        const when = stat?.ctimeMs ?? lstatSync(dirname(absolute)).mtimeMs
        const range = this.late.get(path)
        const within = ({ start, end }: Interval) => when >= start && when < end + 1
        if (range ? !within(range) : !this.windows.some(within)) continue
        const after = point(this.project, path)
        if (after?.parent !== parent) continue
        const seed = when >= this.started ? refreshed ?? baseline : baseline
        const before = await commandBaseline(this.project, path, budget, seed)
        if (unsafe() || budget.aborted) break
        if (before === undefined || before?.text === after.file?.text) continue
        const current = point(this.project, path)
        if (current?.parent !== parent || current.file?.version !== after.file?.version) continue
        this.record({ path, parent, before, after: after.file }, true)
      } catch {
        // An inaccessible or changing file cannot establish a command diff.
      }
    }
  }
}
