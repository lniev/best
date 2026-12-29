import type { DataTypeDef, QName, TableConstraint, TableReference } from 'pgsql-ast-parser'
import type { Table } from './database'

type Field = Table['fields'][number]
type Created = { table: Table; fields: Map<string, Field> }

const keyOf = (q: QName) => (q.schema === undefined ? q.name : `${q.schema}.${q.name}`)

function typeOf(def: DataTypeDef): string {
  if (def.kind === 'array') return `${typeOf(def.arrayOf)}[]`
  const name = keyOf(def)
  return def.config ? `${name}(${def.config.join(',')})` : name
}

function reference(ref: TableReference): NonNullable<Field['ref']> | undefined {
  const target = ref.foreignColumns[0]
  return target ? { table: keyOf(ref.foreignTable), field: target.name } : undefined
}

function applyConstraint(target: Created, c: TableConstraint) {
  if (c.type === 'primary key') {
    for (const n of c.columns) {
      const f = target.fields.get(n.name)
      if (f) f.primary = true
    }
  } else if (c.type === 'foreign key') {
    if (c.localColumns.length !== c.foreignColumns.length) return
    c.localColumns.forEach((local, i) => {
      const f = target.fields.get(local.name)
      const foreign = c.foreignColumns[i]
      if (!f || !foreign) return
      f.ref = { table: keyOf(c.foreignTable), field: foreign.name }
    })
  }
}

export async function parseSql(text: string): Promise<Table[]> {
  const { parse } = await import('pgsql-ast-parser')
  const statements = parse(text, { locationTracking: true })
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  const lineOf = (offset: number): number => {
    const pos = offset > 0 && offset <= text.length ? offset : 0
    let lo = 0,
      hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= pos) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const created: Created[] = []
  const byName = new Map<string, Created | null>()
  for (const stmt of statements) {
    if (stmt.type !== 'create table' || !stmt._location) continue
    const name = keyOf(stmt.name)
    const table: Table = { name, line: lineOf(stmt._location.start), fields: [] }
    const fields = new Map<string, Field>()
    for (const col of stmt.columns) {
      if (col.kind !== 'column') continue
      const f: Field = { name: col.name.name, type: typeOf(col.dataType) }
      for (const c of col.constraints ?? []) {
        if (c.type === 'primary key') f.primary = true
        else if (c.type === 'reference') {
          const ref = reference(c)
          if (ref) f.ref = ref
        }
      }
      table.fields.push(f)
      fields.set(f.name, f)
    }
    const rec: Created = { table, fields }
    for (const c of stmt.constraints ?? []) applyConstraint(rec, c)
    created.push(rec)
    byName.set(name, byName.has(name) ? null : rec)
  }
  for (const stmt of statements) {
    if (stmt.type !== 'alter table') continue
    const target = byName.get(keyOf(stmt.table))
    if (target === undefined || target === null) continue
    for (const change of stmt.changes) {
      if (change.type === 'add constraint') applyConstraint(target, change.constraint)
    }
  }
  return created.map((c) => c.table)
}
