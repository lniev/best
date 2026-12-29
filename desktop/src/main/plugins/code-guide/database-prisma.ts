import type { Table } from './database'
import type {
  BlockAttribute,
  FieldAttribute,
  FieldDeclaration,
  ModelDeclaration,
  NamedArgument,
  SchemaArgument,
} from '@loancrate/prisma-schema-parser'

type Field = Table['fields'][number]
type Info = { decl: ModelDeclaration; name: string; line: number; fields: FieldDeclaration[] }
type Row = { name: string; type: string; primary?: boolean; table?: string; column?: string }
type Rel = { target: string; fields: string[]; refs: string[] }
type Built = { info: Info; rows: Map<string, Row>; rels: Rel[] }

const SCALARS = new Set(['String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes'])
const ident = (v: string) => v.length <= 120 && v.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(v)
const attrName = (a: { path: { value: string[] } }) => a.path.value.join('.').replace(/@/g, '')
const named = (args: SchemaArgument[] | undefined, name: string): NamedArgument | undefined =>
  args?.find((x): x is NamedArgument => x.kind === 'namedArgument' && x.name.value === name)
const str = (args: SchemaArgument[] | undefined, name: string) => {
  const a = named(args, name)
  const e = a ? a.expression : args?.[0]
  return e?.kind === 'literal' && typeof e.value === 'string' ? e.value : undefined
}
const list = (args: SchemaArgument[] | undefined, name: string) => {
  const a = named(args, name)
  const e = a ? a.expression : name === 'fields' && args?.[0]?.kind === 'array' ? args[0] : undefined
  if (e?.kind !== 'array') return undefined
  const out = e.items.map((i) => (i.kind === 'path' && i.value.length === 1 ? i.value[0] : undefined))
  return out.every((p): p is string => p !== undefined) ? out : undefined
}
const block = (m: ModelDeclaration, name: string) =>
  m.members.find((n): n is BlockAttribute => n.kind === 'blockAttribute' && attrName(n) === name)
const fAttrs = (f: FieldDeclaration) =>
  (f.attributes ?? []).filter((a): a is FieldAttribute => a.kind === 'fieldAttribute')
const physical = (f: FieldDeclaration) =>
  str(fAttrs(f).find((a) => attrName(a) === 'map')?.args, 'name') ?? f.name.value
const resolve = (info: Info, name: string) => info.fields.find((f) => f.name.value === name)

function primaryNames(info: Info): Set<string> {
  const ids = list(block(info.decl, 'id')?.args, 'fields') ?? []
  const logical = ids.length
    ? ids
    : info.fields.filter((f) => fAttrs(f).some((a) => attrName(a) === 'id')).map((f) => f.name.value)
  return new Set(
    logical.map((n) => {
      const f = info.fields.find((x) => x.name.value === n)
      return f ? physical(f) : n
    }),
  )
}

function build(info: Info, enumTypes: Set<string>): Built {
  const ids = primaryNames(info)
  const rows = new Map<string, Row>()
  const rels: Rel[] = []
  for (const f of info.fields) {
    const name = physical(f)
    if (!ident(f.name.value) || !ident(name)) continue
    let t = f.type
    while (t.kind === 'optional' || t.kind === 'required') t = t.type
    const isList = t.kind === 'list'
    if (isList && t.kind === 'list') t = t.type
    if (t.kind !== 'typeId' || t.name.value === 'Unsupported' || !ident(t.name.value)) continue
    const target = t.name.value
    const rel = fAttrs(f).find((a) => attrName(a) === 'relation')
    if (rel) {
      const fk = list(rel.args, 'fields')
      const rf = list(rel.args, 'references')
      if (fk?.length && rf && fk.length === rf.length) rels.push({ target, fields: fk, refs: rf })
      continue // 反向列表（Post[]）、可选关系列（User?）、非持久化虚拟字段不输出
    }
    if (!SCALARS.has(target) && !enumTypes.has(target)) continue
    const type = target + (isList ? '[]' : '') + (f.type.kind === 'optional' ? '?' : '')
    rows.set(name, { name, type, ...(ids.has(name) ? { primary: true } : {}) })
  }
  return { info, rows, rels }
}

function linkFk(item: Built, target: Info | undefined, rel: Rel) {
  if (!target) return
  const cols = rel.refs.map((n) => resolve(target, n))
  if (cols.some((c) => !c || !ident(c.name.value) || !ident(physical(c)))) return
  rel.fields.forEach((n, i) => {
    const fkDecl = resolve(item.info, n)
    const fkName = fkDecl ? physical(fkDecl) : undefined
    if (!fkDecl || !fkName || !ident(fkName)) return
    const row = item.rows.get(fkName)
    if (!row) return
    row.table = target.name
    row.column = physical(cols[i]!)
  })
}

function toTable(item: Built): Table {
  return {
    name: item.info.name,
    line: item.info.line,
    fields: [...item.rows.values()].map(({ name, type, primary, table, column }): Field => ({
      name,
      type,
      ...(primary ? { primary: true } : {}),
      ...(table && column ? { ref: { table, field: column } } : {}),
    })),
  }
}

export async function parsePrisma(text: string): Promise<Table[]> {
  const { parsePrismaSchema } = await import('@loancrate/prisma-schema-parser')
  const models = new Map<string, Info>()
  const enumTypes = new Set<string>()
  for (const d of parsePrismaSchema(text).declarations) {
    if (d.kind === 'enum' && ident(d.name.value)) {
      enumTypes.add(d.name.value)
      continue
    }
    if (d.kind !== 'model' || !d.location || !ident(d.name.value)) continue
    const base = str(block(d, 'map')?.args, 'name') ?? d.name.value
    const schema = str(block(d, 'schema')?.args, 'name')
    if (!ident(base) || (schema !== undefined && !ident(schema))) continue
    models.set(d.name.value, {
      decl: d,
      name: schema ? `${schema}.${base}` : base,
      line: d.name.location?.start.line ?? d.location.start.line,
      fields: d.members.filter((n): n is FieldDeclaration => n.kind === 'field'),
    })
  }
  const built = [...models.values()].map((m) => build(m, enumTypes))
  const byName = new Map(built.map((b) => [b.info.decl.name.value, b]))
  for (const item of built) for (const rel of item.rels) linkFk(item, byName.get(rel.target)?.info, rel)
  return built.map(toTable)
}
