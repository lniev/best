import { randomUUID } from 'node:crypto'
import {
  codeGuideInputSchema,
  codeGuideSchema,
  type CodeGuide,
  type CodeGuideInput,
  type LocalTask,
} from '@best/contracts'
import {
  access,
  guarded,
  localToolsAvailable,
  requireTool,
  type Access,
  type Project,
} from '../../projects/access'
import { reviewable } from '../../filesystem/explorer'
import { snapshot } from '../../filesystem/files'
import { gitVersions, previousVersion, type Prior } from './versions'
import { excerpt } from './excerpt'
import { setImmediate } from 'node:timers/promises'
import { validateArchitecture, captureArchitecture } from './architecture'
import { analyzeDatabase } from './database'

const maxBytes = 192 * 1024
const maxLines = 120
type Analysis = NonNullable<CodeGuide['analysis']>

type Loaded = { text: string; version: string; total: number; prior?: Prior | null }

export async function captureCodeGuide(
  input: CodeGuideInput,
  project: Project,
  history: readonly LocalTask[],
  signal: AbortSignal,
): Promise<CodeGuide> {
  return guarded(async () => {
    requireTool(localToolsAvailable, '当前系统不支持本机文件审查，请检查运行环境')
    const grant: Access = access(project)
    const alive = () => {
      requireTool(!signal.aborted, '本机操作已停止')
      grant.current()
    }
    alive()
    const parsed = codeGuideInputSchema.safeParse(input)
    const architectureMessage =
      '架构导读需提供 1 至 20 条有向边，1 至 8 条流程，每条 2 至 16 步；索引从 1 开始，不能自行提供 verified'
    const formatMessage = '代码导读格式有误，请检查标题、概要、步骤、文件与批注'
    requireTool(
      parsed.success,
      !parsed.success && parsed.error.issues[0]?.path[0] === 'architecture' ? architectureMessage : formatMessage,
    )
    const data = parsed.data
    validateArchitecture(data)
    data.steps.forEach((step, i) => {
      if (!step.lesson) return
      const { file, note } = step.lesson
      const no = i + 1
      const files = step.files
      requireTool(
        file <= files.length,
        `步骤 ${no} 的 lesson.file #${file} 不存在于该步骤（共 ${files.length} 个文件），请修正 lesson.file`,
      )
      const notes = files[file - 1].notes
      requireTool(
        note <= notes.length,
        `步骤 ${no} 的 lesson.note #${note} 不存在于文件 #${file}（共 ${notes.length} 条批注），请修正 lesson.note`,
      )
    })
    requireTool(
      data.steps.reduce((n, step) => n + step.files.length, 0) <= 20,
      '导读最多支持 20 个代码片段，请精简步骤或文件',
    )
    const reads = new Map<string, Loaded>()
    let budget = 0
    const charge = (bytes: number) => {
      budget += bytes
      requireTool(budget <= maxBytes, '代码导读超过 192 KiB，请减少步骤、文件或行数')
    }
    const load = (path: string, from: number, to: number) => {
      requireTool(reviewable(path), `文件 ${path} 不可审阅，请更换为项目内普通文件`)
      let read = reads.get(path)
      if (!read) {
        const file = snapshot(grant, path, 'preview')
        requireTool(file, `文件 ${path} 不存在或不可用，请确认其为项目内普通文件`)
        const trimmed = file.text.replace(/(?:\r\n|\r|\n)$/, '')
        const total = trimmed === '' ? 0 : trimmed.split(/\r\n|\r|\n/).length
        read = { text: file.text, version: file.version, total }
        reads.set(path, read)
      }
      requireTool(
        to <= read.total,
        `文件 ${path} 实际共 ${read.total} 行，请求范围 ${from}-${to} 越界，请缩小行号`,
      )
      requireTool(
        to - from + 1 <= maxLines,
        `片段 ${path} 请求 ${from}-${to} 超过每片段 ${maxLines} 行上限，请缩小范围`,
      )
      return read
    }
    const git = gitVersions(grant, signal)
    const priorOf = async (path: string, read: Loaded) => {
      if (read.prior !== undefined) return read.prior
      let prior = previousVersion(history, path, read.text) ?? null
      if (!prior && read.total > 0) {
        alive()
        prior = (await git(path)) ?? null
        alive()
      }
      read.prior = prior
      return prior
    }
    const steps: CodeGuide['steps'][number][] = []
    for (const step of data.steps) {
      alive()
      const files: CodeGuide['steps'][number]['files'] = []
      for (const file of step.files) {
        await setImmediate()
        alive()
        const { path, fromLine, toLine, notes } = file
        requireTool(fromLine <= toLine, `文件 ${path} 起止行号无效（${fromLine}-${toLine}），请修正`)
        for (const note of notes) {
          const end = note.endLine ?? note.line
          requireTool(
            note.line >= fromLine && end <= toLine,
            `批注行号超出片段 ${path} 的 ${fromLine}-${toLine} 范围，请调整`,
          )
          requireTool(end >= note.line, `批注 ${path} 第 ${note.line} 行的结束行不能小于起始行，请修正`)
        }
        const read = load(path, fromLine, toLine)
        const prior = await priorOf(path, read)
        const piece = excerpt(read.text, prior ?? undefined, fromLine, toLine)
        const fragment = { path, notes, ...piece }
        charge(Buffer.byteLength(JSON.stringify(fragment), 'utf8'))
        files.push(fragment)
      }
      steps.push({ ...step, files })
    }
    const architecture = data.architecture ? await captureArchitecture(data, reads, signal) : undefined
    alive()
    const id = randomUUID()
    const base: CodeGuide = {
      id,
      title: data.title,
      ...(data.summary && { summary: data.summary }),
      steps,
      ...(architecture && { architecture }),
    }
    const sizeOf = (value: CodeGuide) => Buffer.byteLength(JSON.stringify(value), 'utf8')
    const candidate: Analysis = { sources: [], entities: [] }
    try {
      if ([...reads.keys()].some(path => /\.(?:[cm]?[jt]s|jsx|tsx)$/i.test(path))) {
        const { analyzeDependencies } = await import('./dependencies')
        alive()
        candidate.sources = await analyzeDependencies(steps, reads, signal)
      }
    } catch {
      candidate.incomplete = true
    }
    alive()
    try {
      Object.assign(candidate, await analyzeDatabase(steps, reads, signal))
    } catch {
      candidate.incomplete = true
    }
    alive()
    let guide: CodeGuide = base
    const hasAnalysis =
      candidate.sources.length > 0 ||
      candidate.entities.length > 0 ||
      (candidate.dbIssues?.length ?? 0) > 0 ||
      candidate.incomplete === true
    if (hasAnalysis) {
      const parsedAnalysis = codeGuideSchema.shape.analysis.safeParse(candidate)
      const fallback: CodeGuide = { ...base, analysis: { sources: [], entities: [], incomplete: true } }
      guide = parsedAnalysis.success ? { ...base, analysis: parsedAnalysis.data } : fallback
      if (sizeOf(guide) > maxBytes) guide = fallback
      if (sizeOf(guide) > maxBytes) guide = base
    }
    for (const [path, read] of reads) {
      alive()
      const current = snapshot(grant, path, 'preview')
      alive()
      requireTool(
        current && current.version === read.version,
        `文件 ${path} 在生成期间发生更改，请重新生成代码导读`,
      )
    }
    const size = sizeOf(guide)
    requireTool(size <= maxBytes, `代码导读结果超过 192 KiB，请减少步骤、文件或行数`)
    const checked = codeGuideSchema.safeParse(guide)
    requireTool(checked.success, '代码导读校验失败，请减少文件、批注或行数后重试')
    alive()
    return checked.data
  })
}
