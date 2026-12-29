import { posix } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { CodeGuide, CodeGuideInput } from '@best/contracts'
import { requireTool } from '../../projects/access'

type Module = typeof import('@codemirror/lang-javascript')
type Tree = ReturnType<Module['typescriptLanguage']['parser']['parse']>
type Node = Tree['topNode']
type Arch = NonNullable<CodeGuideInput['architecture']>
type Edge = Arch['edges'][number]

export function validateArchitecture(input: CodeGuideInput): void {
  const arch = input.architecture
  if (!arch) return
  const count = input.steps.length
  requireTool(count >= 2 && count <= 8, `架构需关联 2 至 8 个模块，当前仅有 ${count} 个完整步骤，请补充或精简步骤`)
  const directed = new Set<string>()
  arch.edges.forEach((edge, i) => {
    const no = i + 1
    requireTool(edge.from <= count, `边 ${no} 的起点模块 ${edge.from} 不存在（共 ${count} 个步骤），请修正 from`)
    requireTool(edge.to <= count, `边 ${no} 的终点模块 ${edge.to} 不存在（共 ${count} 个步骤），请修正 to`)
    requireTool(edge.from !== edge.to, `边 ${no} 的起点和终点不能是同一模块 ${edge.from}，请连接不同模块`)
    requireTool(
      !directed.has(`${edge.from}->${edge.to}`),
      `边 ${no} 与已有边重复（${edge.from}→${edge.to}），请合并或删除重复边`,
    )
    directed.add(`${edge.from}->${edge.to}`)
    const files = input.steps[edge.from - 1].files
    requireTool(
      edge.file <= files.length,
      `边 ${no} 的文件 #${edge.file} 不存在于模块 ${edge.from}（共 ${files.length} 个），请修正 file`,
    )
    const notes = files[edge.file - 1].notes
    requireTool(
      edge.note <= notes.length,
      `边 ${no} 的批注 #${edge.note} 不存在于模块 ${edge.from} 文件 #${edge.file}（共 ${notes.length} 条），请修正 note`,
    )
  })
  arch.flows.forEach((flow, f) => {
    flow.steps.forEach((step, i) => {
      requireTool(step <= count, `流程 ${f + 1} 第 ${i + 1} 跳的模块 ${step} 不存在（共 ${count} 个步骤），请修正`)
      if (i === 0) return
      const from = flow.steps[i - 1]
      requireTool(
        directed.has(`${from}->${step}`),
        `流程 ${f + 1} 缺少从模块 ${from} 到模块 ${step} 的有向边，请补充边或调整步骤`,
      )
    })
  })
}

const maxChars = 256 * 1024
const textOf = (text: string, node: Node) => text.slice(node.from, node.to)
type Parsed = {
  text: string
  defs: Map<string, Node | null>
  assigned: Set<string>
  calls: Map<string, number[]>
  lineAt: (offset: number) => number
}
function analyze(text: string, tree: Tree): Parsed | null {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  const lineAt = (offset: number) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  let malformed = false
  const p: Parsed = { text, defs: new Map(), assigned: new Set(), calls: new Map(), lineAt }
  tree.iterate({
    enter(ref) {
      const node = ref.node
      if (node.type.isError) malformed = true
      if (node.name === 'VariableDefinition') {
        const key = textOf(text, node)
        p.defs.set(key, p.defs.has(key) ? null : node)
      } else if (node.name === 'AssignmentExpression' && node.firstChild?.name === 'VariableName') {
        p.assigned.add(textOf(text, node.firstChild))
      } else if (node.name === 'CallExpression' && node.firstChild?.name === 'VariableName') {
        const key = textOf(text, node.firstChild)
        const lines = p.calls.get(key) ?? []
        lines.push(lineAt(node.firstChild.from))
        p.calls.set(key, lines)
      }
    },
  })
  return malformed ? null : p
}
function pick(file: Parsed, symbol: string): Node | null {
  const node = file.defs.get(symbol)
  if (!node || file.assigned.has(symbol)) return null
  return node
}
function importBase(from: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null
  const base = posix.normalize(posix.join(posix.dirname(from), spec))
  return base === '..' || base.startsWith('../') || base.startsWith('/') ? null : base
}
const matchesImport = (base: string, target: string) => {
  const bare = target.replace(/\.(ts|tsx|js|jsx)$/, '')
  return base === target || base === bare || base === `${bare}.js`
}

export async function captureArchitecture(
  input: CodeGuideInput,
  reads: ReadonlyMap<string, { text: string }>,
  signal: AbortSignal,
): Promise<CodeGuide['architecture']> {
  const arch = input.architecture
  if (!arch) return undefined
  let m: Module
  try {
    m = await import('@codemirror/lang-javascript')
  } catch {
    return { ...arch, edges: arch.edges.map((edge) => ({ ...edge, verified: false })) }
  }
  const parsers = {
    ts: m.typescriptLanguage,
    tsx: m.tsxLanguage,
    js: m.javascriptLanguage,
    jsx: m.jsxLanguage,
  } as const
  const cache = new Map<string, Parsed | null>()
  const load = (path: string): Parsed | null => {
    if (cache.has(path)) return cache.get(path) ?? null
    const ext = /\.(ts|tsx|js|jsx)$/.exec(path)?.[1] as keyof typeof parsers | undefined
    const text = ext ? reads.get(path)?.text : undefined
    let result: Parsed | null = null
    if (ext && text !== undefined && text.length <= maxChars) {
      try {
        const tree = parsers[ext].parser.parse(text)
        result = analyze(text, tree)
      } catch {
        result = null
      }
    }
    cache.set(path, result)
    return result
  }
  const verifyEdge = (edge: Edge): boolean => {
    const symbol = edge.symbol
    if (!symbol) return false
    const callerFile = input.steps[edge.from - 1].files[edge.file - 1]
    const note = callerFile.notes[edge.note - 1]
    const caller = load(callerFile.path)
    if (!caller) return false
    const lines = caller.calls.get(symbol)
    if (!lines?.some((line) => line >= note.line && line <= (note.endLine ?? note.line))) return false
    const imported = pick(caller, symbol)
    if (!imported) return false
    const toStep = input.steps[edge.to - 1]
    return toStep.files.some((file) => {
      const target = load(file.path)
      if (!target) return false
      const def = pick(target, symbol)
      if (!def) return false
      const same = file.path === callerFile.path
      if (!same) {
        const group = imported.parent
        const decl = group?.parent
        if (group?.name !== 'ImportGroup' || decl?.name !== 'ImportDeclaration' || decl.parent?.name !== 'Script')
          return false
        if (decl.getChild('type')) return false
        const prev = imported.prevSibling?.name
        if (prev !== '{' && prev !== ',') return false
        const spec = decl.getChild('String')
        const base = spec && importBase(callerFile.path, textOf(caller.text, spec).slice(1, -1))
        if (!base || !matchesImport(base, file.path)) return false
      }
      const parent = def.parent
      if (parent?.name === 'FunctionDeclaration') {
        if (!parent.getChild('Block')) return false
      } else if (parent?.name === 'VariableDeclaration') {
        if (
          parent.firstChild?.name !== 'const' ||
          def.nextSibling?.name !== 'Equals' ||
          def.nextSibling.nextSibling?.name !== 'ArrowFunction'
        )
          return false
      } else {
        return false
      }
      const holder = parent.parent
      const atScript = holder?.name === 'Script'
      const namedExport =
        holder?.name === 'ExportDeclaration' && holder.parent?.name === 'Script' && !holder.getChild('default')
      if (!(same ? atScript || namedExport : namedExport)) return false
      const line = target.lineAt(def.from)
      return line >= file.fromLine && line <= file.toLine
    })
  }
  const verified: boolean[] = []
  for (const edge of arch.edges) {
    await setImmediate()
    requireTool(!signal.aborted, '本次架构导读已取消')
    verified.push(verifyEdge(edge))
  }
  return { ...arch, edges: arch.edges.map((edge, i) => ({ ...edge, verified: verified[i] })) }
}
