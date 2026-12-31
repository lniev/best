import { isAbsolute, relative } from 'node:path'
import { applyPatch, parsePatch, reversePatch } from 'diff'
import { looksSensitive, type LocalTask } from '@best/contracts'
import type { AgentFileEdit } from '@best/agent-core'
import { localToolsAvailable, type Access, type Change } from '../projects/access'
import type { TaskJournal } from '../storage/task-journal'
import { exactUpdate } from './exact-update'
import { reviewable } from './explorer'
import { imageOutputPath } from './task-images'
import { snapshot, target, textOnly, type Snapshot } from './files'
import { unifiedPatchSections } from './orca/native-chat-unified-patch'
import { cleanBaseline } from './turn-baseline'
import { CommandChanges } from './command-changes'
import { revisionPatch, type FileRevision } from './turn-restore'
import { isVisualizationPath, visualizationPoint } from './visualization'

const maxFiles = 128
const maxPatch = 1024 * 1024
const incomplete = '部分变更缺少完整的文件版本或超出预览范围，请核对项目文件。'
const changed = '文件在编辑期间发生了其他变化，仅能查看已记录的差异。'
type Point = { parent: string; file: Snapshot | null }
type Report = { patch?: string; before?: string | null; after?: string | null; broken?: boolean }
type Pending = { id: string; start: Point; report: Report }

function content(file: Snapshot | null) {
  return file?.text ?? null
}

function same(a: Snapshot | null, b: Snapshot | null) {
  return a?.text === b?.text && a?.mode === b?.mode
}

function reportedPatch(path: string, report: Report) {
  const { patch } = report
  if (!patch || patch.length > maxPatch) return
  const start = patch.search(/^@@ /m)
  if (start < 0) return
  const oldPath = report.before === null ? '/dev/null' : 'a/' + path
  const newPath = report.after === null ? '/dev/null' : 'b/' + path
  return (
    '--- ' + oldPath + '\n+++ ' + newPath + '\n' + patch.slice(start) + (patch.endsWith('\n') ? '' : '\n')
  )
}

// Provider text is evidence for inspection only. It must never become an
// arbitrary write request. A patch must round-trip against the actual bytes.
function previousText(path: string, report: Report, after: Snapshot | null) {
  if (report.after !== undefined && report.after !== content(after)) return
  const patch = reportedPatch(path, report)
  if (!patch) return report.before
  try {
    const files = parsePatch(patch)
    if (files.length !== 1 || !files[0].hunks.length || files[0].hunks.length > 512) return
    const current = after?.text ?? ''
    const prior = applyPatch(current, reversePatch(files[0]), { autoConvertLineEndings: false })
    if (prior === false || applyPatch(prior, files[0], { autoConvertLineEndings: false }) !== current) return
    if (report.before === null) return prior === '' ? null : undefined
    return prior
  } catch {
    return
  }
}

// Like Orca's native-chat-turn-diffs.ts, key by turn and canonical relative
// path. A companion diff is a snapshot, never a second edit to add to totals.
export class TurnChanges {
  private readonly pending = new Map<string, Pending>()
  private readonly files = new Map<string, FileRevision>()
  private readonly stale = new Set<string>()
  private readonly late = new Map<string, Report>()
  private readonly commandPaths = new Set<string>()
  readonly commands: CommandChanges
  private latest?: string
  private baseline?: Map<string, Snapshot | null>
  readonly ready?: Promise<void>
  private retainedChars = 0

  constructor(
    private readonly project: Access,
    private readonly task: LocalTask,
    private readonly journal: TaskJournal,
    private readonly signal: AbortSignal,
    seed?: Promise<Map<string, Snapshot | null>>,
  ) {
    this.commands = new CommandChanges(project, task, journal, signal, (file, inferred) => {
      this.commandRevision(file, inferred)
    })
    this.ready = seed?.then((files) => {
      this.baseline = files
    })
  }

  private path(value: string) {
    const raw = value.replace(/^\.\//, '')
    const name = isAbsolute(value) ? relative(this.project.root, value) : raw
    if (reviewable(name)) return name
    if (!raw.includes('//') && !/(^|\/)\.{1,2}\//.test(raw) && isVisualizationPath(name)) return name
  }

  private point(path: string): Point {
    if (!reviewable(path)) return visualizationPoint(this.project, path)
    return { parent: target(this.project, path).parent, file: snapshot(this.project, path, 'preview') }
  }

  private limit(path: string) {
    if (this.files.has(path) || this.pending.has(path) || this.late.has(path)) return false
    if (
      this.files.size + this.pending.size + this.late.size < maxFiles &&
      this.retainedChars < 8 * 1024 * 1024
    )
      return false
    this.task.changeNotice = incomplete
    return true
  }

  private available(path: string, patch: string) {
    const used = this.task.changes.reduce((sum, row) => (row.path === path ? sum : sum + row.diff.length), 0)
    return used + patch.length <= maxPatch
  }

  fromCommand(path: string) {
    return this.commandPaths.has(path)
  }

  private commandRevision(file: FileRevision, inferred: boolean) {
    const { path, before, after } = file
    if (this.signal.aborted || this.pending.has(path) || this.limit(path) || same(before, after)) return
    const last = this.files.get(path)
    if (last && last.after?.version === after?.version) return
    // Never bridge a gap between commands with someone else's intermediate edits.
    if (last && (last.parent !== file.parent || last.after?.version !== before?.version)) {
      this.task.changeNotice ??= changed
      return
    }
    if (!last) {
      const report = this.late.get(path)
      if (report) {
        const original = previousText(path, report, before)
        if (report.broken || original === undefined) return
        file = { ...file, before: original === null ? null : { text: original, mode: before?.mode ?? 0, version: 'preview' } }
      }
      this.retainedChars += (file.before?.text.length ?? 0) + (after?.text.length ?? 0)
    }
    // A command is evidence for review, never a new file-restore capability.
    this.commandPaths.add(path)
    this.record(file)
    if (inferred) this.task.changeNotice ??= '命令执行期间检测到文件变化，无法确认全部来自本轮，仅供查看。'
  }

  private record(file: FileRevision) {
    const { path, parent, before, after } = file
    const last = this.files.get(path)
    if (last && (last.parent !== parent || last.after?.version !== before?.version)) {
      this.stale.add(path)
      this.task.changeNotice = changed
      if (this.commandPaths.has(path)) return
    }
    const net = last ? { ...file, before: last.before } : file
    this.files.set(path, net)
    this.late.delete(path)
    if (same(net.before, after)) {
      this.journal.record(this.task, path, null)
      return
    }
    try {
      const patch = revisionPatch(net)
      if (!this.available(path, patch)) throw new Error()
      if (this.commandPaths.has(path) && looksSensitive(patch.replace(/^[+ -]/gm, ''))) throw new Error()
      const reversible = reviewable(path) && !this.stale.has(path) &&
        !this.commandPaths.has(path) && this.task.permission !== 'read-only'
      this.journal.record(this.task, path, patch, reversible ? net : undefined)
    } catch {
      this.journal.record(this.task, path, '')
      this.task.changeNotice = incomplete
    }
  }

  local(change: Change) {
    this.commands.native(change.path, 'done')
    if (change.revision) this.record(change.revision)
    else this.journal.record(this.task, change.path, change.diff)
  }

  // Some Codex versions announce an add only after it has been written. A
  // later edit may have proper start/end snapshots, or the disk may already
  // contain the result of several edits. Carry forward the original add until
  // the complete chain can be checked against the final file.
  private continueAdd(path: string, report: Report, start: Point | undefined, end: Point) {
    const first = this.late.get(path)
    if (first?.broken) return true
    if (first?.before !== null || typeof first.after !== 'string') return false
    const previous = first.after
    if (report.after === undefined && !report.patch && previous === content(end.file)) return true
    const next = report.patch
      ? exactUpdate(previous, report.patch)
      : start?.file?.text === previous && start.parent === end.parent
        ? content(end.file)
        : report.before === previous
          ? report.after
          : undefined
    if (
      next === undefined ||
      (report.after !== undefined && report.after !== next) ||
      (report.before !== undefined && report.before !== previous)
    ) {
      this.late.set(path, { broken: true })
      return true
    }
    this.late.set(path, { before: null, after: next })
    return true
  }

  edit(edit: AgentFileEdit) {
    if (this.signal.aborted) return
    if (!localToolsAvailable) {
      if (edit.phase === 'done') this.task.changeNotice = incomplete
      return
    }
    const image = imageOutputPath(this.project.root, edit.path)
    if (image && edit.phase === 'done' && edit.after !== null) {
      const outputs = this.task.imageOutputs ??= []
      if (!outputs.includes(image) && outputs.length < 24) outputs.push(image)
      // These are preview-only binary/temporary outputs, not text patches.
      if (image.startsWith('.temp/') || !/\.svg$/i.test(image)) return
    }
    const path = this.path(edit.path)
    if (!path) {
      if (edit.phase === 'done') this.task.changeNotice = incomplete
      return
    }
    if (this.limit(path)) return
    this.commands.native(path, edit.phase)
    const pending = this.pending.get(path)
    if (edit.phase === 'failed') {
      if (pending?.id === edit.id) this.pending.delete(path)
      return
    }
    try {
      if (edit.phase === 'start') {
        if (pending?.id === edit.id) return
        if (pending) this.stale.add(path)
        const start = this.point(path)
        this.retainedChars += start.file?.text.length ?? 0
        this.pending.set(path, { id: edit.id, start, report: edit })
        return
      }
      this.pending.delete(path)
      const start = pending?.id === edit.id ? pending.start : undefined
      const end = this.point(path)
      const report = { ...(pending?.id === edit.id && pending.report), ...edit }
      if (this.continueAdd(path, report, start, end)) return
      const prior = previousText(path, report, end.file)
      if (!start || same(start.file, end.file)) {
        // Some adapters report only after the write, or send a late start.
        // Do not confuse the already-edited file with its own baseline.
        const original = this.baseline?.get(path)
        if (
          prior === content(end.file) ||
          (prior === undefined && original !== undefined && same(original, end.file))
        )
          return
        if (!start || prior !== undefined || original !== undefined || report.patch || !reviewable(path)) {
          const first = this.late.get(path)
          if (first && first.after !== undefined && first.after === prior && first.before !== undefined) {
            this.late.set(path, { before: first.before, after: content(end.file) })
          } else {
            this.late.set(path, report)
          }
        }
        return
      }
      if (
        start.parent !== end.parent ||
        (report.after !== undefined && report.after !== content(end.file)) ||
        (report.before !== undefined && report.before !== content(start.file)) ||
        (report.patch && prior !== content(start.file))
      ) {
        this.stale.add(path)
        this.task.changeNotice = changed
      }
      this.record({ path, parent: start.parent, before: start.file, after: end.file })
    } catch {
      if (edit.phase === 'done') this.task.changeNotice = incomplete
    }
  }

  diff(value: string) {
    this.latest = value
  }

  private sections() {
    if (!this.latest) return
    if (!localToolsAvailable || this.latest.length > maxPatch) {
      this.task.changeNotice = incomplete
      return
    }
    const { sections } = unifiedPatchSections(this.latest)
    if (!sections.some((section) => section.path)) this.task.changeNotice = incomplete
    for (const section of sections) {
      if (!section.path) continue
      const path = this.path(section.path)
      if (!path || (section.oldPath && !this.path(section.oldPath))) {
        this.task.changeNotice = incomplete
        continue
      }
      if (this.limit(path)) break
      if (this.files.has(path)) continue
      // A companion update may describe only the last edit of an add.
      // It cannot replace the reconstructed whole-turn contents.
      const first = this.late.get(path)
      if (first?.before === null && first.after !== undefined && section.changeKind === 'edited') continue
      this.late.set(path, {
        ...first,
        patch: section.body,
        ...(section.changeKind === 'added' && { before: null }),
        ...(section.changeKind === 'deleted' && { after: null }),
      })
    }
  }

  private async resolve(path: string, report: Report, budget: AbortSignal) {
    const { parent, file: after } = this.point(path)
    if (report.broken || (report.before === null && report.after !== undefined && report.after !== content(after))) {
      this.task.changeNotice ??= incomplete
      this.journal.record(this.task, path, '')
      return
    }
    const prior = previousText(path, report, after)
    const previous = this.files.get(path)
    if (previous && previous.parent === parent && previous.after && after) {
      if (previous.after.version === after.version) return
      const matches = report.patch
        ? exactUpdate(previous.after.text, report.patch) === after.text
        : report.before === previous.after.text && report.after === after.text
      if (matches) {
        this.record({ path, parent, before: previous.after, after })
        return
      }
      // A missing link cannot establish the net change or an undo capability.
      this.task.changeNotice ??= incomplete
      this.journal.record(this.task, path, '')
      return
    }
    if (!reviewable(path)) {
      // Build outputs are deliberately absent from Git baselines. A completed
      // edit can identify the file, but only an explicit add, a before-image
      // or a patch verified against the output can establish a line count.
      if (!after && report.after !== null) {
        this.task.changeNotice = incomplete
        return
      }
      if (prior === undefined) {
        if (!after || this.files.get(path)?.after?.version !== after.version)
          this.journal.record(this.task, path, '')
        return
      }
      if (prior !== null) {
        try {
          textOnly(prior, 'preview')
        } catch {
          this.journal.record(this.task, path, '')
          return
        }
      }
      const before = prior === null ? null : { text: prior, mode: after?.mode ?? 0, version: 'preview' }
      this.record({ path, parent, before, after })
      return
    }
    let before = this.baseline?.get(path)
    if (before === undefined && after && this.baseline && !budget.aborted) {
      const clean = await cleanBaseline(this.project, path, budget, this.baseline)
      if (clean !== undefined && (typeof prior !== 'string' || prior === clean))
        before = { text: clean, mode: after.mode, version: 'index' }
    }
    const afterMatches = report.after === undefined || report.after === content(after)
    const beforeMatches =
      report.before === undefined || report.before === null || report.before === before?.text
    if (before !== undefined && after && afterMatches && (prior === content(before) || beforeMatches)) {
      this.record({ path, parent, before, after })
      return
    }
    // Unverified provider-only reports remain useful for review. Never turn
    // their paths, inferred old text or a missing file into an undo capability.
    let patch = reportedPatch(path, report)
    if (!patch && (report.before !== undefined || report.after !== undefined) && (report.after !== undefined || prior !== undefined)) {
      const toFile = (text: string | null | undefined) => {
        if (text == null) return null
        textOnly(text, 'preview')
        return { text, mode: 0, version: 'preview' }
      }
      const proposed = report.after === undefined ? content(after) : report.after
      const base = report.before ?? null
      if (base === proposed) return
      patch = revisionPatch({ path, parent, before: toFile(base), after: toFile(proposed) })
    }
    if (!patch || !this.available(path, patch)) {
      this.task.changeNotice = incomplete
      patch = ''
    }
    this.journal.record(this.task, path, patch)
  }

  async finish() {
    try {
      // Some ACP peers end the turn without a terminal status update.
      // A title or path alone cannot establish whether an edit happened.
      for (const [path, { id, report, start }] of this.pending) {
        if (report.after === undefined && !report.patch) continue
        try {
          const current = this.point(path)
          if (same(start.file, current.file)) continue
          if (
            previousText(path, report, current.file) === content(start.file) ||
            (report.after !== undefined && report.after === content(current.file))
          ) {
            this.edit({ ...report, id, path, phase: 'done' })
          }
        } catch {
          this.task.changeNotice = incomplete
        }
      }
      // Providers await filesReady before dispatch. Never block an unrelated
      // turn on an optional background Git scan during shutdown.
      await this.commands.finish(this.baseline, path =>
        this.files.has(path) || this.late.has(path) || this.pending.has(path))
      this.sections()
      if (!this.late.size) return
      const budget = AbortSignal.any([this.signal, AbortSignal.timeout(1000)])
      for (const [path, report] of this.late) {
        if (this.signal.aborted) break
        try {
          await this.resolve(path, report, budget)
        } catch {
          this.task.changeNotice = incomplete
        }
      }
    } catch {
      this.task.changeNotice = incomplete
    }
  }
}
