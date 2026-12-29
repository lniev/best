import type { CodeGuide, CodeGuideInput, GuideOverview, GuideTopic, LocalTask } from '@best/contracts'
import { access, type Access, type Project } from '../../projects/access'
import { snapshot } from '../../filesystem/files'
import { collectEvidence, matchesFile, type Evidence } from './automatic-evidence'
import { explainChange } from './automatic-lesson'
import { captureCodeGuide } from './capture'
import { conceptKey, isMastered } from './knowledge'
import { masteryKey } from './mastery'
import { previousVersion } from './versions'

const maxFiles = 3, maxReads = 12, maxTitle = 120, titleBase = '本轮变更 · '
type GuideFile = CodeGuide['steps'][number]['files'][number]
type Verified = { text: string; version: string; prior: string }

const canAutomatic = (task: LocalTask, overview: GuideOverview): boolean =>
  (task.status === 'running' || task.status === 'completed') &&
  task.permission !== 'read-only' &&
  overview.settings.auto !== 'off'

function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function sliceMatches(file: { startLine: number; code: string }, text: string): boolean {
  if (!Number.isInteger(file.startLine) || file.startLine < 1) return false
  const lines = linesOf(text)
  const start = file.startLine - 1
  const codeLines = file.code.split(/\r\n|\r|\n/)
  if (codeLines.length === 0 || start + codeLines.length > lines.length) return false
  return codeLines.every((line, index) => lines[start + index] === line)
}

/** 已核实的上一版只允许来自本轮 before(本地回退)，不得拿旧 git 冒充 */
const sliceBeforeMatches = (before: { startLine: number; code: string; source: 'turn' | 'git' }, prior: string): boolean =>
  before.source === 'turn' && (before.code === '' || sliceMatches(before, prior))

type KnownTopics = {
  overview: GuideOverview
  paths: Set<string>
  byId: Map<string, GuideTopic>
}

function knownTopicsOf(overview: GuideOverview, projectId: string): KnownTopics {
  const paths = new Set<string>()
  const byId = new Map<string, GuideTopic>()
  for (const topic of overview.topics) {
    const id = topic.conceptId?.trim() ?? ''
    if (id !== '' && !byId.has(id)) byId.set(id, topic)
    if (topic.status === 'known' && topic.projectId === projectId) paths.add(topic.path)
  }
  return { overview, paths, byId }
}

function knownBy(known: KnownTopics, path: string, concept?: string, conceptId?: string): boolean {
  const id = conceptId?.trim() ?? ''
  if (id !== '') {
    const entry = known.byId.get(id)
    if (entry) return entry.status === 'known'
    if (concept !== undefined && id !== masteryKey(concept)) return false
  }
  if (id === '' && known.paths.has(path)) return true
  if (concept === undefined) return false
  const key = conceptKey(concept)
  if (key === '' || key === conceptKey(path) || key === conceptKey(path.split(/[\\/]/).pop() ?? '')) return false
  return isMastered(known.overview, concept)
}

function readAndVerify(grant: Access, task: LocalTask, path: string): Verified | undefined {
  const current = snapshot(grant, path, 'preview')
  if (!current) return undefined
  const prior = previousVersion([task], path, current.text)
  if (!prior || prior.source !== 'turn') return undefined
  return { text: current.text, version: current.version, prior: prior.text }
}

function verifyFiles(project: Project, task: LocalTask, files: readonly GuideFile[]): boolean {
  const grant = access(project)
  const cache = new Map<string, Verified | null>()
  const verifiedOf = (path: string): Verified | null => {
    let verified = cache.get(path)
    if (verified === undefined) {
      verified = readAndVerify(grant, task, path) ?? null
      cache.set(path, verified)
    }
    return verified
  }
  for (const file of files) {
    const verified = verifiedOf(file.path)
    if (!verified || !sliceMatches(file, verified.text)) return false
    if (file.before && !sliceBeforeMatches(file.before, verified.prior)) return false
  }
  return true
}

export function acceptAutomaticGuide(
  guide: CodeGuide,
  task: LocalTask,
  overview: GuideOverview,
  project?: Project,
  verifiedVersions?: ReadonlyMap<string, string>,
): boolean {
  if (!canAutomatic(task, overview) || !guide.steps.length) return false
  let evidence: Evidence[]
  try {
    evidence = collectEvidence(task, verifiedVersions)
  } catch {
    return false
  }
  if (!evidence.length) return false
  const byPath = new Map(evidence.map((item) => [item.path, item]))
  const known = knownTopicsOf(overview, task.projectId)
  const files = new Set<string>()
  const acceptedFiles: GuideFile[] = []
  for (const step of guide.steps) {
    if (!step.files.length) return false
    const concept = step.lesson?.concept ?? step.title
    const conceptId = step.conceptId
    for (const file of step.files) {
      const item = byPath.get(file.path)
      let matched = false
      try {
        matched = item !== undefined && matchesFile(file, item)
      } catch {
        return false
      }
      if (!matched) return false
      if (overview.settings.auto === 'new' && knownBy(known, file.path, concept, conceptId)) return false
      files.add(file.path)
      acceptedFiles.push(file)
    }
  }
  if (files.size === 0 || files.size > maxFiles) return false
  if (!project) return true
  try {
    return verifyFiles(project, task, acceptedFiles)
  } catch {
    return false
  }
}

function buildTitle(steps: CodeGuideInput['steps'], fileCount: number): string {
  const first = (steps[0]?.title ?? '').replace(/\s+/g, ' ').trim()
  const base = titleBase + (first === '' ? '本轮代码变更' : first)
  const suffix = fileCount > 1 ? ` 等 ${fileCount} 个文件` : ''
  const full = base + suffix
  if (full.length <= maxTitle) return full
  if (suffix !== '') {
    const room = maxTitle - suffix.length
    if (room >= titleBase.length + 1) return base.slice(0, room) + suffix
  }
  return full.slice(0, maxTitle)
}

export async function buildAutomaticGuide(
  task: LocalTask,
  project: Project,
  history: readonly LocalTask[],
  overview: GuideOverview,
  signal: AbortSignal,
  verifiedVersions?: ReadonlyMap<string, string>,
): Promise<CodeGuide | undefined> {
  if (!canAutomatic(task, overview)) return undefined
  try {
    if (signal.aborted) return undefined
    const candidates = collectEvidence(task, verifiedVersions)
      .filter((item) => item.added.size > 0)
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    if (!candidates.length) return undefined
    const grant = access(project)
    const known = knownTopicsOf(overview, task.projectId)
    const steps: CodeGuideInput['steps'] = []
    const versions = new Map<string, string>()
    let reads = 0
    for (const item of candidates) {
      if (signal.aborted) return undefined
      if (reads >= maxReads || steps.length >= maxFiles) break
      if (overview.settings.auto === 'new' && knownBy(known, item.path)) continue
      try {
        reads += 1
        const current = readAndVerify(grant, task, item.path)
        if (!current) continue
        const step = explainChange(item, current.text, overview.settings.depth)
        if (!step || step.files.length !== 1 || step.files[0].path !== item.path) continue
        const concept = step.lesson?.concept ?? step.title
        if (overview.settings.auto === 'new' && knownBy(known, item.path, concept)) continue
        versions.set(item.path, current.version)
        steps.push(step)
      } catch {
        if (signal.aborted) return undefined
      }
    }
    if (!steps.length) return undefined
    const fileCount = new Set(steps.flatMap((step) => step.files.map((file) => file.path))).size
    const title = buildTitle(steps, fileCount)
    const ordered = [...history.filter((entry) => entry.id !== task.id), task]
    const guide = await captureCodeGuide({ title, steps }, project, ordered, signal)
    const automatic: CodeGuide = { ...guide, title, automatic: true }
    for (const [path, version] of versions) {
      const current = snapshot(grant, path, 'preview')
      if (!current || current.version !== version || signal.aborted) return undefined
    }
    if (signal.aborted) return undefined
    return acceptAutomaticGuide(automatic, task, overview, project, verifiedVersions) ? automatic : undefined
  } catch {
    return undefined
  }
}
