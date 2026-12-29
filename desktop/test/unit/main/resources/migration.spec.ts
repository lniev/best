import { afterEach, describe, expect, it } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  renameSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createLibrary } from '../../../../src/main/resources/library'
import { openResources } from '../../../../src/main/resources/store'

const scope = 'a'.repeat(64)
const emptyCatalog = { spaces: [], rules: [], stars: [], recent: [], threads: {} }
const noop = () => {}
const dirs = [
  'Inbox',
  'Documents',
  'Notes',
  'Artifacts',
  'Automations',
  'Sites',
  'Assets',
  'Assets/Images',
  'Archive',
]
const temps: string[] = []
const closers: Array<() => void> = []

function temp(): string {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'best-'))
  temps.push(d)
  return d
}
function setup(): { docs: string; profile: string } {
  const base = temp()
  const docs = join(base, 'Documents')
  const profile = join(base, 'profile')
  mkdirSync(docs)
  mkdirSync(profile)
  return { docs, profile }
}
function track<T extends { close(): void }>(x: T): T {
  closers.push(() => x.close())
  return x
}
afterEach(() => {
  for (const c of closers.splice(0)) c()
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('library migration', () => {
  it('migrates legacy Best root preserving data and does not reimport', async () => {
    const { docs, profile } = setup()
    const old = join(docs, 'Best')
    mkdirSync(old)
    const store = track(openResources(docs, scope, noop, old))
    expect(store.root).toBe(old)
    for (const d of dirs) expect(existsSync(join(old, d))).toBe(true)
    expect(existsSync(join(old, 'AGENTS.md'))).toBe(true)
    let r = await store.request({ op: 'finish', catalog: emptyCatalog })
    if (r.op !== 'ok') throw new Error('finish')
    r = await store.request({
      op: 'save',
      attachment: { name: 'a.md', kind: 'text', text: 'page-body' },
      page: true,
    })
    if (r.op !== 'save') throw new Error('save')
    const page = r.item
    r = await store.request({
      op: 'save',
      attachment: { name: 'b.txt', kind: 'text', text: 'attach-body' },
      page: false,
    })
    if (r.op !== 'save') throw new Error('save')
    const attach = r.item
    const catalog = { ...emptyCatalog, stars: [page.id], threads: { [page.id]: 'preserved' } }
    r = await store.request({ op: 'catalog', revision: 0, catalog })
    if (r.op !== 'catalog') throw new Error('catalog')
    store.close()
    closers.pop()

    renameSync(join(old, 'Notes'), join(old, '我的笔记'))
    renameSync(join(old, 'Inbox'), join(old, '收件箱'))
    renameSync(join(old, 'Artifacts'), join(old, '对话产物'))
    renameSync(join(old, 'Automations'), join(old, '日常任务'))
    const db = new DatabaseSync(join(old, '.best', 'index.sqlite'))
    db.exec(
      "UPDATE resources SET relative = replace(replace(replace(replace(relative,'Notes/','我的笔记/'),'Inbox/','收件箱/'),'Artifacts/','对话产物/'),'Automations/','日常任务/')",
    )
    db.close()
    rmSync(join(old, 'AGENTS.md'))

    const lib = track(createLibrary(docs, profile, scope, noop))
    await lib.request({ op: 'list' })
    expect(lib.root).toBe(join(docs, 'AIWorkspace'))
    for (const d of dirs) expect(existsSync(join(lib.root, d))).toBe(true)
    expect(existsSync(join(lib.root, 'AGENTS.md'))).toBe(true)
    expect(readFileSync(join(lib.root, 'Notes', 'a.md'), 'utf8')).toBe('page-body')
    expect(readFileSync(join(lib.root, 'Inbox', 'b.txt'), 'utf8')).toBe('attach-body')
    r = await lib.request({ op: 'list' })
    if (r.op !== 'list') throw new Error('list')
    const ids = r.snapshot.items.map((i) => i.id)
    expect(ids).toContain(page.id)
    expect(ids).toContain(attach.id)
    expect(r.snapshot.catalog.stars).toEqual([page.id])
    expect(r.snapshot.catalog.threads[page.id]).toBe('preserved')
    r = await lib.request({ op: 'save', attachment: { name: 'c.md', kind: 'text', text: 'new' }, page: true })
    if (r.op !== 'save') throw new Error('save')
    const added = r.item
    lib.close()
    closers.pop()

    const lib2 = track(createLibrary(docs, profile, scope, noop))
    r = await lib2.request({ op: 'list' })
    if (r.op !== 'list') throw new Error('list')
    const ids2 = r.snapshot.items.map((i) => i.id)
    expect(ids2.filter((x) => x === page.id)).toHaveLength(1)
    expect(ids2).toContain(added.id)
  })

  it('supports custom folder choice, fromChat save and resetFolder', async () => {
    const { docs, profile } = setup()
    const lib = track(createLibrary(docs, profile, scope, noop))
    let r = await lib.request({ op: 'finish', catalog: emptyCatalog })
    if (r.op !== 'ok') throw new Error('finish')
    r = await lib.request({
      op: 'save',
      attachment: { name: 'n.md', kind: 'text', text: 'note' },
      page: true,
    })
    if (r.op !== 'save') throw new Error('save')
    const note = r.item
    const custom = join(temp(), 'custom')
    mkdirSync(custom)
    writeFileSync(join(custom, 'AGENTS.md'), 'custom-guide')
    r = await lib.request({ op: 'chooseFolder' }, async () => custom)
    if (r.op !== 'location') throw new Error('location')
    expect(r.root).toBe(custom)
    expect(readFileSync(join(custom, 'AGENTS.md'), 'utf8')).toBe('custom-guide')
    r = await lib.request({ op: 'list' })
    if (r.op !== 'list') throw new Error('list')
    expect(r.snapshot.items.map((i) => i.id)).toContain(note.id)
    expect(existsSync(join(lib.root, 'Notes', 'n.md'))).toBe(true)
    lib.close()
    closers.pop()

    const lib2 = track(createLibrary(docs, profile, scope, noop))
    await lib2.request({ op: 'list' })
    expect(lib2.root).toBe(custom)
    r = await lib2.request({
      op: 'save',
      attachment: { name: 'c.md', kind: 'text', text: 'chat' },
      page: true,
      fromChat: true,
    })
    if (r.op !== 'save') throw new Error('save')
    const chat = r.item
    r = await lib2.request({ op: 'resetFolder' })
    if (r.op !== 'location') throw new Error('location')
    expect(r.root).toBe(join(docs, 'AIWorkspace'))
    r = await lib2.request({ op: 'list' })
    if (r.op !== 'list') throw new Error('list')
    const ids = r.snapshot.items.map((i) => i.id)
    expect(ids).toContain(note.id)
    expect(ids).toContain(chat.id)
    expect(existsSync(join(custom, 'Artifacts', 'c.md'))).toBe(true)
  })

  it('rejects cancel, nested and unrelated folders and isolates scopes', async () => {
    const { docs, profile } = setup()
    const lib = track(createLibrary(docs, profile, scope, noop))
    await lib.request({ op: 'list' })
    const before = lib.root
    let r = await lib.request({ op: 'chooseFolder' }, async () => undefined)
    if (r.op !== 'location') throw new Error('location')
    expect(r.root).toBe(before)
    const nested = join(before, 'Notes')
    await expect(lib.request({ op: 'chooseFolder' }, async () => nested)).rejects.toThrow()
    expect(r.root).toBe(before)
    const unrelated = join(temp(), 'other')
    mkdirSync(unrelated)
    writeFileSync(join(unrelated, 'x.txt'), 'x')
    await expect(lib.request({ op: 'chooseFolder' }, async () => unrelated)).rejects.toThrow()
    expect(r.root).toBe(before)

    const scope2 = 'b'.repeat(64)
    const lib2 = track(createLibrary(docs, profile, scope2, noop))
    expect(lib2.root).not.toBe(lib.root)
    r = await lib2.request({ op: 'list' })
    if (r.op !== 'list') throw new Error('list')
    expect(r.snapshot.items).toHaveLength(0)
  })
})
