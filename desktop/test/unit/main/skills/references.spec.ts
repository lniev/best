import { afterEach, describe, expect, it } from 'vitest'
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listSkillReferences, readSkillReference } from '../../../../src/main/skills/references'

const roots: string[] = []
const MSG = '参考文档不可用，请刷新技能'

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'best-refs-')))
  roots.push(root)
  await mkdir(join(root, 'references', '指南'), { recursive: true })
  return root
}

async function make(root: string, rel: string, body: string | Buffer = '这是 normal 中文 body') {
  const file = join(root, rel)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, body)
  return file
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('skill references', () => {
  it('lists and reads nested chinese normal files', async () => {
    const root = await setup()
    await make(root, 'references/中文 指南/入门.txt', '安全 内容')
    await make(root, 'references/top.md', '# 标题')
    await make(root, 'references/a/b/deep.md', 'deeper')
    expect(await listSkillReferences(root)).toEqual([
      'references/a/b/deep.md',
      'references/top.md',
      'references/中文 指南/入门.txt',
    ])
    expect(await readSkillReference(root, 'references/中文 指南/入门.txt')).toBe('安全 内容')
    expect(await readSkillReference(root, 'references/top.md')).toBe('# 标题')
    expect(await readSkillReference(root, 'references/a/b/deep.md')).toBe('deeper')
  })

  it('rejects traversal, forged and non-normal paths', async () => {
    const root = await setup()
    await make(root, 'references/a.md')
    await make(root, 'secret.md', 'text')
    for (const bad of [
      '../secret.md',
      'references/../secret.md',
      './references/a.md',
      '/references/a.md',
      'references\\a.md',
      'references%2fa.md',
      'references/a.md\0',
      'references/.a.md',
      '.references/a.md',
      'references//a.md',
      'references/a:b.md',
      'secret.md',
      '',
    ]) {
      await expect(readSkillReference(root, bad)).rejects.toThrow(MSG)
    }
  })

  it('rejects symlinks, hard links and out-of-depth dirs', async () => {
    const root = await setup()
    const target = await make(root, 'references/real.md')
    const outside = await make(root, 'outside/outside.md', 'outside')
    await symlink(target, join(root, 'references/link.md'))
    await symlink(join(root, 'outside'), join(root, 'references/linkdir'))
    await link(outside, join(root, 'references/hard.md'))
    await make(root, 'references/a/b/c/deep.md')
    await expect(readSkillReference(root, 'references/link.md')).rejects.toThrow(MSG)
    await expect(readSkillReference(root, 'references/linkdir/outside.md')).rejects.toThrow(MSG)
    await expect(readSkillReference(root, 'references/hard.md')).rejects.toThrow(MSG)
    const listed = await listSkillReferences(root)
    expect(listed).not.toContain('references/link.md')
    expect(listed).not.toContain('references/hard.md')
    expect(listed.every((p) => !p.startsWith('/') && !p.startsWith('references/linkdir'))).toBe(true)
    expect(listed.some((p) => p.startsWith('references/a/b/c'))).toBe(false)
  })

  it('rejects oversized, empty, binary, credentials and permissions', async () => {
    const root = await setup()
    await make(root, 'references/empty.md', '')
    await make(root, 'references/big.md', 'a'.repeat(24577))
    await make(root, 'references/max.md', 'b'.repeat(24576))
    await make(root, 'references/bin.md', Buffer.from([0xff, 0xfe, 0x00]))
    await make(root, 'references/key.md', 'api_key = sk-abcdefghijklmnopqrst')
    await make(root, 'references/credential.md', '普通内容')
    await make(root, 'references/blank.md', '  \n')
    await make(root, 'references/w.md', 'normal')
    await chmod(join(root, 'references/w.md'), 0o666)
    for (const p of [
      'references/empty.md',
      'references/big.md',
      'references/bin.md',
      'references/key.md',
      'references/credential.md',
      'references/blank.md',
      'references/w.md',
    ]) {
      await expect(readSkillReference(root, p)).rejects.toThrow(MSG)
    }
    expect(await readSkillReference(root, 'references/max.md')).toHaveLength(24576)
    expect(await listSkillReferences(root)).not.toContain('references/big.md')
  })

  it('lists by metadata only; credential body is listable but unreadable', async () => {
    const root = await setup()
    await chmod(root, 0o755)
    await make(root, 'references/note.txt', 'token: ghp_012345678901234567890123456789012345')
    expect(await listSkillReferences(root)).toContain('references/note.txt')
    await expect(readSkillReference(root, 'references/note.txt')).rejects.toThrow(MSG)
  })

  it('caps list at 32 sorted entries and survives missing dir', async () => {
    const root = await setup()
    await make(root, 'outside.md')
    for (let i = 0; i < 40; i++) await make(root, `references/f${String(i).padStart(2, '0')}.md`)
    const listed = await listSkillReferences(root)
    expect(listed).toHaveLength(32)
    expect([...listed].sort()).toEqual(listed)
    expect(listed).not.toContain('outside.md')
    expect(await listSkillReferences(join(root, 'missing'))).toEqual([])
  })
})
