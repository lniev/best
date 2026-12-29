import { setImmediate as yieldImmediate } from 'node:timers/promises'
import { javascriptLanguage, jsxLanguage, tsxLanguage, typescriptLanguage } from '@codemirror/lang-javascript'
import type { CodeGuide } from '@best/contracts'

type Sources = NonNullable<CodeGuide['analysis']>['sources']
type ImportEntry = Sources[number]['imports'][number]
type FileRead = { text: string; prior?: { text: string; source: 'turn' | 'git' } | null }
type Parser = typeof typescriptLanguage.parser
type SyntaxNode = ReturnType<Parser['parse']>['topNode']

const MAX_SOURCES = 20
const MAX_IMPORTS = 40
const MAX_TARGET = 256
const MAX_VERSION_LENGTH = 96 * 1024
const MAX_TOTAL_INPUT = 512 * 1024
const MAX_JSON_BYTES = 24 * 1024
const SAFE_SEGMENT = /^[\p{L}\p{N}@.\-_~]+$/u

const parsers: Partial<Record<string, Parser>> = {
  '.js': javascriptLanguage.parser,
  '.mjs': javascriptLanguage.parser,
  '.cjs': javascriptLanguage.parser,
  '.jsx': jsxLanguage.parser,
  '.ts': typescriptLanguage.parser,
  '.cts': typescriptLanguage.parser,
  '.mts': typescriptLanguage.parser,
  '.tsx': tsxLanguage.parser,
}

function extensionOf(path: string): string | undefined {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : undefined
}

function safeTarget(specifier: string): string | undefined {
  const clean = specifier.replace(/[?#].*$/s, '')
  if (clean.length === 0 || clean.length > MAX_TARGET) return undefined
  if (clean.includes('\\') || clean.startsWith('/') || clean.startsWith('//')) return undefined
  if (clean.startsWith('~')) return undefined
  let prefix = ''
  let path = clean
  if (clean.startsWith('./')) {
    prefix = './'
    path = clean.slice(2)
  } else if (clean.startsWith('../')) {
    const relative = /^((?:\.\.\/)+)(.*)$/.exec(clean)
    if (!relative) return undefined
    prefix = relative[1]
    path = relative[2]
  } else if (clean.startsWith('node:')) {
    prefix = 'node:'
    path = clean.slice(5)
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(clean)) return undefined
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed.length === 0) return undefined
  const parts = trimmed.split('/')
  if (prefix === 'node:' && trimmed.includes('..')) return undefined
  if (parts.some((part) => !SAFE_SEGMENT.test(part))) return undefined
  if (parts.some((part) => part === '.' || part === '..')) {
    if (prefix === '' || prefix === 'node:') return undefined
  }
  if (prefix === '' && trimmed.startsWith('@') && parts.length < 2) return undefined
  return clean
}

function literalValue(source: string, node: SyntaxNode): { value: string; literal: boolean } | undefined {
  if (node.name !== 'String' && node.name !== 'TemplateString') return undefined
  const raw = source.slice(node.from, node.to)
  let quote: string
  if (node.name === 'TemplateString') {
    if (!raw.startsWith('`') || !raw.endsWith('`') || raw.length < 2) return undefined
    quote = '`'
  } else {
    const first = raw[0]
    if ((first !== '"' && first !== "'") || raw.length < 2 || raw[raw.length - 1] !== first) return undefined
    quote = first
  }
  const inner = raw.slice(1, -1)
  let escaped = false
  for (let index = 0; index < inner.length; index++) {
    const ch = inner[index]
    if (ch === '\\') { escaped = true; index++; continue }
    if (quote === '`' && ch === '$' && inner[index + 1] === '{') return undefined
    if (quote !== '`' && (ch === '\n' || ch === '\r')) return undefined
  }
  return { value: inner, literal: !escaped }
}

function textOf(source: string, node: SyntaxNode): string {
  return source.slice(node.from, node.to)
}

function children(node: SyntaxNode): SyntaxNode[] {
  const list: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.type.name === 'LineComment' || child.type.name === 'BlockComment') continue
    list.push(child)
  }
  return list
}

type VersionResult = { imports: ImportEntry[]; partial: boolean }

function analyzeVersion(parser: Parser, text: string): VersionResult {
  const imports: ImportEntry[] = []
  let partial = false
  let truncated = false
  const tree = parser.parse(text)
  const lineStarts: number[] = [0]
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lineStarts.push(index + 1)
  }
  const lineOf = (offset: number): number => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (lineStarts[mid] <= offset) low = mid
      else high = mid - 1
    }
    return low + 1
  }

  const add = (kind: ImportEntry['kind'], specifier: string, line: number): void => {
    if (truncated) return
    const target = safeTarget(specifier)
    if (!target) {
      partial = true
      return
    }
    if (imports.length >= MAX_IMPORTS) {
      truncated = true
      return
    }
    imports.push({ target, kind, line })
  }

  const typeOnlyGroup = (group: SyntaxNode): boolean => {
    const nodes: SyntaxNode[] = []
    for (let child = group.firstChild; child; child = child.nextSibling) nodes.push(child)
    const open = nodes.find((child) => child.name === '{')
    const close = nodes.find((child) => child.name === '}')
    if (!open || !close || open.to > close.from) return false
    const items: SyntaxNode[][] = [[]]
    for (const child of nodes) {
      if (child.from < open.to || child.to > close.from) continue
      const name = child.type.name
      if (name === 'LineComment' || name === 'BlockComment') continue
      if (child.from === child.to) continue
      if (name === ',') {
        items.push([])
        continue
      }
      if (name === '{' || name === '}') continue
      items[items.length - 1].push(child)
    }
    const groups = items.filter((item) => item.length > 0)
    return groups.length > 0 && groups.every((item) => item[0].name === 'type')
  }

  const handle = (node: SyntaxNode): void => {
    switch (node.name) {
      case 'ImportDeclaration': {
        const parts = children(node)
        const group = parts.find((child) => child.name === 'ImportGroup')
        const from = parts.find((child) => child.name === 'from')
        const strings = parts.filter((child) => child.name === 'String')
        const string = strings.length === 1 ? strings[0] : null
        if (!string || (group && !from)) { partial = true; return }
        if (!from) {
          const others = parts.filter((child) => !['import', 'String', ';'].includes(child.name) && child.from !== child.to)
          if (others.length > 0) { partial = true; return }
        }
        if (group && from && from.from < group.to) { partial = true; return }
        const literal = literalValue(text, string)
        if (!literal || !literal.literal) { partial = true; return }
        const typeOnly = parts.some((child) => child.name === 'type')
          || (group !== undefined && !parts.some((child) => child.name === 'VariableDefinition') && typeOnlyGroup(group))
        add(typeOnly ? 'type' : 'import', literal.value, lineOf(node.from))
        return
      }
      case 'ExportDeclaration': {
        const parts = children(node)
        if (!parts.some((child) => child.name === 'from')) return
        const strings = parts.filter((child) => child.name === 'String')
        const string = strings.length === 1 ? strings[0] : null
        if (!string) { partial = true; return }
        const literal = literalValue(text, string)
        if (!literal || !literal.literal) { partial = true; return }
        const group = parts.find((child) => child.name === 'ExportGroup')
        const typeOnly = parts.some((child) => child.name === 'type')
          || (group !== undefined && !parts.some((child) => child.name === 'VariableDefinition') && typeOnlyGroup(group))
        add(typeOnly ? 'type' : 'export', literal.value, lineOf(node.from))
        return
      }
      case 'DynamicImport':
      case 'ImportType': {
        const parts = children(node).filter((child) => child.from !== child.to && child.type.name !== 'LineComment' && child.type.name !== 'BlockComment')
        const strings = parts.filter((child) => child.name === 'String' || child.name === 'TemplateString')
        const string = strings.length === 1 ? strings[0] : null
        const allowed = ['import', '(', ')', 'String', 'TemplateString']
        const wellFormed = parts.length === 4 && parts.every((child) => allowed.includes(child.name))
        const literal = string && wellFormed ? literalValue(text, string) : undefined
        if (!literal || !literal.literal) { partial = true; return }
        add(node.name === 'DynamicImport' ? 'dynamic' : 'type', literal.value, lineOf(node.from))
        return
      }
      case 'CallExpression': {
        const parts = children(node)
        if (parts.length !== 2 || parts[0].name !== 'VariableName' || textOf(text, parts[0]) !== 'require') return
        if (parts[1].name !== 'ArgList') return
        const args = children(parts[1]).filter((child) => child.from !== child.to && child.type.name !== 'LineComment' && child.type.name !== 'BlockComment')
        if (args.length !== 3 || args[0].name !== '(' || args[2].name !== ')' || (args[1].name !== 'String' && args[1].name !== 'TemplateString')) {
          partial = true
          return
        }
        const literal = literalValue(text, args[1])
        if (!literal || !literal.literal) { partial = true; return }
        add('require', literal.value, lineOf(node.from))
        return
      }
    }
  }
  tree.iterate({
    enter(ref) {
      if (truncated) return false
      if (ref.type.isError) partial = true
      else handle(ref.node)
      return undefined
    },
  })
  return { imports, partial: partial || truncated }
}

function indexValue(step: number, file: number, current: VersionResult, old: VersionResult | undefined, prior: FileRead['prior']): Sources[number] {
  const source: Sources[number] = {
    step,
    file,
    imports: current.imports,
  }
  if (current.partial) source.partial = true
  if (old && prior && typeof prior.text === 'string') {
    source.before = {
      source: prior.source === 'git' ? 'git' : 'turn',
      imports: old.imports,
    }
    if (old.partial) source.partial = true
  }
  return source
}

export async function analyzeDependencies(
  steps: CodeGuide['steps'],
  reads: ReadonlyMap<string, FileRead>,
  signal: AbortSignal,
): Promise<Sources> {
  signal.throwIfAborted()
  const sources: Sources = []
  const seen = new Set<string>()
  let totalInput = 0
  let remaining = MAX_JSON_BYTES - 2048

  for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
    const files = steps[stepIndex].files
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      signal.throwIfAborted()
      await yieldImmediate(undefined, { signal }).catch((error: unknown) => {
        if (signal.aborted) throw signal.reason ?? error
        throw error
      })
      signal.throwIfAborted()
      if (sources.length >= MAX_SOURCES) return sources
      const file = files[fileIndex]
      if (seen.has(file.path)) continue
      seen.add(file.path)
      const parser = parsers[extensionOf(file.path) ?? '']
      if (!parser) continue
      const read = reads.get(file.path)
      if (!read) continue

      const analyzeText = (text: string): VersionResult => {
        const normalized = text.replace(/\r\n?/g, '\n')
        const bytes = Buffer.byteLength(normalized, 'utf8')
        if (bytes > MAX_VERSION_LENGTH) return { imports: [], partial: true }
        if (totalInput + bytes > MAX_TOTAL_INPUT) {
          totalInput = MAX_TOTAL_INPUT
          return { imports: [], partial: true }
        }
        totalInput += bytes
        try {
          return analyzeVersion(parser, normalized)
        } catch {
          signal.throwIfAborted()
          return { imports: [], partial: true }
        }
      }

      const current = analyzeText(read.text)
      const prior = read.prior
      const old = prior && typeof prior.text === 'string' ? analyzeText(prior.text) : undefined
      const source = indexValue(stepIndex + 1, fileIndex + 1, current, old, prior)
      const bytes = Buffer.byteLength(JSON.stringify(source), 'utf8') + 1
      if (bytes <= remaining) {
        sources.push(source)
        remaining -= bytes
      } else {
        sources.push({ step: stepIndex + 1, file: fileIndex + 1, imports: [], partial: true })
      }
      signal.throwIfAborted()
    }
  }
  signal.throwIfAborted()
  return sources
}
