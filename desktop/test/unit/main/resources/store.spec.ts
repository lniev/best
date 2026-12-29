import { it, expect, afterEach } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  rmdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  renameSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { openResources } from '../../../../src/main/resources/store'
import type {
  ResourceCatalog,
  ResourceLocalRow,
  ResourceReply,
  ResourceRequest,
  ResourceSnapshot,
  DiskResource,
  CloudAttachment,
} from '@best/contracts'

const scope = 'a'.repeat(64)
const scope2 = 'b'.repeat(64)
const text = (name: string, body: string): CloudAttachment => ({ kind: 'text', name, text: body })
const emptyCatalog = (): ResourceCatalog => ({ spaces: [], rules: [], stars: [], recent: [], threads: {} })
const req = (s: ReturnType<typeof openResources>, r: ResourceRequest): Promise<ResourceReply> => s.request(r)
async function list(s: ReturnType<typeof openResources>): Promise<ResourceSnapshot> {
  const r = await req(s, { op: 'list' })
  if (r.op !== 'list') throw new Error('list')
  return r.snapshot
}
async function read(s: ReturnType<typeof openResources>, id: string): Promise<CloudAttachment> {
  const r = await req(s, { op: 'read', id })
  if (r.op !== 'read') throw new Error('read')
  return r.attachment
}
async function save(
  s: ReturnType<typeof openResources>,
  a: CloudAttachment,
  page: boolean,
  id?: string,
  version?: string,
): Promise<DiskResource> {
  const r = await req(s, { op: 'save', attachment: a, page, id, version })
  if (r.op !== 'save') throw new Error('save')
  return r.item
}
const dirs: string[] = []
function makeDocs(): string {
  const d = mkdtempSync(path.join(realpathSync(tmpdir()), 'best-space-'))
  dirs.push(d)
  return d
}
it('indexes subscription reports in the automation folder and rejects redirected directories', async () => {
  const s = openResources(makeDocs(), scope, () => {})
  try {
    await req(s, { op: 'finish', catalog: emptyCatalog() })
    const subscriptionId = randomUUID()
    const automation = { subscriptionId, day: '2026-12-28' }
    const input = { op: 'save', automation, page: true, attachment: text('report.md', '本期内容') } as const
    const saved = await req(s, input)
    if (saved.op !== 'save') throw new Error('missing report')
    const snapshot = await list(s)
    const row = snapshot.items.find(item => item.id === saved.item.id)
    expect(row?.relative).toBe('Automations/' + subscriptionId + '/2026-12/report.md')
    expect(await read(s, saved.item.id)).toEqual(input.attachment)
    const foreign = randomUUID()
    const target = makeDocs()
    symlinkSync(target, path.join(snapshot.root, 'Automations', foreign))
    await expect(req(s, { ...input, automation: { ...automation, subscriptionId: foreign } })).rejects.toThrow()
    expect(existsSync(path.join(target, '2026-12', 'report.md'))).toBe(false)
  } finally {
    s.close()
  }
})
it('migrates legacy notes idempotently without overwriting originals', async () => {
  const docs = makeDocs()
  const legacy = path.join(docs, 'AIWorkspace', 'Notes')
  mkdirSync(legacy, { recursive: true })
  const original = Buffer.from('\uFEFFSame.md\r\n故事\r\n', 'utf8')
  writeFileSync(path.join(legacy, 'Same.md'), original)
  const row: ResourceLocalRow = {
    id: 'local:' + randomUUID(),
    updated: 1700000000000,
    page: true,
    attachment: text('Same.md', '\uFEFFSame.md\r\n你好😀\r\n'),
  }
  const catalog: ResourceCatalog = {
    spaces: [{ id: 'sp1', name: '空间', ids: [row.id] }],
    rules: [],
    stars: [row.id],
    recent: [row.id],
    threads: { [row.id]: 'th1' },
  }
  let s = openResources(docs, scope, () => {})
  try {
    await req(s, { op: 'migrate', row })
    s.close()
    s = openResources(docs, scope, () => {})
    await req(s, { op: 'migrate', row })
    await req(s, { op: 'finish', catalog })
    const snap = await list(s)
    const same = snap.items.filter((i) => i.name === 'Same.md' || i.name === 'Same (2).md')
    expect(same.length).toBe(2)
    expect(new Set(same.map((i) => i.id)).size).toBe(2)
    expect(same.some((i) => i.id === row.id)).toBe(true)
    const migrated = same.find((i) => i.id === row.id)
    if (!migrated) throw new Error('migrated')
    expect(migrated.name).toBe('Same (2).md')
    const migratedPath = path.join(legacy, 'Same (2).md')
    expect(readFileSync(migratedPath)).toEqual(Buffer.from('\uFEFFSame.md\r\n你好😀\r\n', 'utf8'))
    expect(readFileSync(path.join(legacy, 'Same.md'))).toEqual(original)
    expect(snap.catalog).toEqual(catalog)
    expect(snap.migrated).toBe(true)
    const db = readFileSync(path.join(snap.root, '.best', 'index.sqlite'))
    expect(db.toString('utf8')).not.toContain('你好😀')
    await req(s, { op: 'migrate', row })
    expect((await list(s)).items.filter((i) => i.name === 'Same.md' || i.name === 'Same (2).md').length).toBe(
      2,
    )
  } finally {
    s.close()
  }
})
it('lists, reads, renames, versions and trashes files per account', async () => {
  const docs = makeDocs()
  let s = openResources(docs, scope, () => {})
  try {
    await req(s, { op: 'finish', catalog: emptyCatalog() })
    const root = (await list(s)).root
    const sub = path.join(root, 'Automations', 'sub')
    mkdirSync(sub, { recursive: true })
    writeFileSync(path.join(sub, 'a.md'), '# hi')
    const daily = await save(s, text('d.md', '# d'), false)
    expect(daily.page).toBe(false)
    writeFileSync(path.join(sub, 'b.csv'), 'x,y\n1,2')
    writeFileSync(path.join(root, '.hidden.md'), 'h')
    const outside = makeDocs()
    writeFileSync(path.join(outside, 'o.md'), 'o')
    symlinkSync(outside, path.join(root, 'link'))
    const snap = await list(s)
    const md = snap.items.find((i) => i.name === 'a.md')
    const csv = snap.items.find((i) => i.name === 'b.csv')
    if (!md || !csv) throw new Error('missing')
    expect(md.page).toBe(false)
    expect(snap.items.some((i) => i.name === 'o.md' || i.name === '.hidden.md')).toBe(false)
    expect(csv.page).toBe(false)
    expect((await read(s, md.id)).kind).toBe('text')
    renameSync(path.join(sub, 'b.csv'), path.join(sub, 'c.csv'))
    const renamed = (await list(s)).items.find((i) => i.name === 'c.csv')
    if (!renamed) throw new Error('rename')
    expect(renamed.id).toBe(csv.id)
    const editable = await save(s, text('e.md', '# e'), true)
    writeFileSync(path.join(root, 'Notes', 'e.md'), '# external')
    await expect(
      req(s, {
        op: 'save',
        attachment: text('e.md', '# new'),
        page: true,
        id: editable.id,
        version: editable.version,
      }),
    ).rejects.toThrow()
    expect(readFileSync(path.join(root, 'Notes', 'e.md'), 'utf8')).toBe('# external')
    const created = await save(s, text('n.md', '# n'), true)
    const edited = await save(s, text('n.md', '# n2'), true, created.id, created.version)
    expect(edited.version).not.toBe(created.version)
    await req(s, { op: 'remove', id: edited.id, version: edited.version })
    expect(existsSync(path.join(root, '.best', 'Trash'))).toBe(true)
    s.close()
    s = openResources(docs, scope, () => {})
    expect((await list(s)).items.some((i) => i.id === edited.id)).toBe(false)
    const other = openResources(docs, scope2, () => {})
    try {
      expect((await list(other)).items.length).toBe(0)
    } finally {
      other.close()
    }
  } finally {
    s.close()
  }
})
it('rejects publishing through a symlinked inbox', async () => {
  const docs = makeDocs()
  const outside = makeDocs()
  const s = openResources(docs, scope, () => {})
  try {
    await req(s, { op: 'finish', catalog: emptyCatalog() })
    const root = (await list(s)).root
    const inbox = path.join(root, 'Inbox')
    if (existsSync(inbox)) rmdirSync(inbox)
    symlinkSync(outside, inbox)
    await expect(req(s, { op: 'save', attachment: text('x.md', 'x'), page: false })).rejects.toThrow()
    expect(existsSync(path.join(outside, 'x.md'))).toBe(false)
  } finally {
    s.close()
  }
})
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
