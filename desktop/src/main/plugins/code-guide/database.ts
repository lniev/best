import { setImmediate } from 'node:timers/promises'
import type { CodeGuide } from '@best/contracts'
import { parsePrisma } from './database-prisma'
import { parseSql } from './database-sql'

type Result = Pick<NonNullable<CodeGuide['analysis']>, 'entities' | 'dbIssues'>
export type Table = Omit<Result['entities'][number], 'step' | 'file'>
export type Entity = Result['entities'][number]

type Snapshot = { step: number; file: number; startLine: number; endLine: number }
const MAX_VISIBLE = 16,
  MAX_OUTSIDE = 16,
  MAX_FIELDS = 24,
  MAX_FILE = 128 * 1024,
  MAX_TOTAL = 384 * 1024
const bad = (v: string) => v.length > 120 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(v)
const ok = (v: string) => v.trim().length > 0 && !bad(v)
const isKey = (f: Table['fields'][number]) => Boolean(f.primary || f.ref)

export async function analyzeDatabase(
  steps: CodeGuide['steps'],
  reads: ReadonlyMap<string, { text: string }>,
  signal: AbortSignal,
): Promise<Result> {
  signal.throwIfAborted()
  const byPath = new Map<string, Snapshot[]>()
  for (const [si, step] of steps.entries())
    for (const [fi, f] of step.files.entries())
      if (/\.(sql|prisma)$/i.test(f.path) && reads.has(f.path))
        byPath.set(f.path, [
          ...(byPath.get(f.path) ?? []),
          { step: si + 1, file: fi + 1, startLine: f.startLine, endLine: f.startLine + f.code.split('\n').length },
        ])
  if (!byPath.size) return { entities: [] }
  const issues: string[] = []
  const add = (msg: string) => {
    if (issues.length < 8 && !issues.includes(msg)) issues.push(msg)
  }
  const inRange = (s: Snapshot, line: number) => line >= s.startLine && line < s.endLine
  const visible: Entity[] = []
  const outside: Entity[] = []
  let budget = MAX_TOTAL

  const build = (row: Table, list: Snapshot[]): Entity | undefined => {
    const name = row.name
    if (!ok(name) || !Number.isInteger(row.line) || row.line < 1) {
      add('部分表的表名或行号无效，已跳过。')
      return undefined
    }
    const fields = row.fields.filter(
      (f) => ok(f.name) && ok(f.type) && (!f.ref || (ok(f.ref.table) && ok(f.ref.field))),
    )
    if (fields.length < row.fields.length) add('部分字段名称或类型无效，已省略。')
    if (!fields.length) {
      add('部分表未包含有效字段，已跳过；请重新提供包含完整字段定义的 schema 或迁移文件。')
      return undefined
    }
    let kept = fields
    if (fields.length > MAX_FIELDS) {
      const keys = fields.filter(isKey)
      if (keys.length >= MAX_FIELDS) {
        kept = keys.slice(0, MAX_FIELDS)
      } else {
        const rest = fields.filter((f) => !isKey(f))
        const order = new Map(fields.map((f, i) => [f, i]))
        kept = [...keys, ...rest.slice(0, MAX_FIELDS - keys.length)].sort((a, b) => order.get(a)! - order.get(b)!)
      }
      add('部分表超过 24 个字段，优先保留主键和外键。')
    }
    const snap = list.find((s) => inRange(s, row.line)) ?? list[0]!
    return {
      step: snap.step,
      file: snap.file,
      name,
      line: row.line,
      fields: kept,
    }
  }
  const collect = (rows: Table[], list: Snapshot[]) => {
    for (const row of rows) {
      const entity = build(row, list)
      if (!entity) continue
      ;(list.some((s) => inRange(s, row.line)) ? visible : outside).push(entity)
    }
  }

  for (const [path, list] of byPath) {
    signal.throwIfAborted()
    const { text } = reads.get(path)!
    const kb = Buffer.byteLength(text, 'utf8')
    if (kb > MAX_FILE || kb > budget) {
      add('部分数据库文件过长或超出解析预算，请重新提供较小的 schema 片段。')
      continue
    }
    await setImmediate()
    signal.throwIfAborted()
    budget -= kb
    let rows: Table[]
    try {
      rows = await (/\.prisma$/i.test(path) ? parsePrisma(text) : parseSql(text))
    } catch {
      signal.throwIfAborted()
      add('部分数据库文件解析失败，请重新提供其 schema。')
      continue
    }
    signal.throwIfAborted()
    if (!rows.length) {
      add(
        /\.prisma$/i.test(path)
          ? '部分 Prisma 文件中没有找到可识别的 model，请重新提供包含 model 的 schema。'
          : '部分 SQL 文件中没有找到可识别的 CREATE TABLE 语句，请重新提供包含建表语句的 schema。',
      )
      continue
    }
    collect(rows, list)
  }
  signal.throwIfAborted()
  const entities = [...visible.slice(0, MAX_VISIBLE), ...outside.slice(0, MAX_OUTSIDE)].slice(0, MAX_VISIBLE)
  if (visible.length + outside.length > MAX_VISIBLE)
    add(`表数量超过 ${MAX_VISIBLE} 张，已截断，请提供核心 schema。`)
  if (outside.length > 0 && visible.length < MAX_VISIBLE)
    add('部分表定义位于导读片段之外，若需跳转请将这些定义加入导读。')
  return issues.length ? { entities, dbIssues: issues } : { entities }
}
