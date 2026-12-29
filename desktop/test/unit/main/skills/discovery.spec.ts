import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLocalSkills } from '../../../../src/main/skills/discovery'

const skillDoc = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\nallowed-tools: Read\n---\n${body}`

describe('local skills discovery', () => {
  let base: string
  let home: string

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'best-skills-')))
    home = path.join(base, 'home')
    await mkdir(home)
  })

  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  const putSkill = async (dir: string, content: string, mode = 0o600) => {
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'SKILL.md')
    await writeFile(file, content)
    await chmod(file, mode)
    return file
  }

  const root = (name: string) => path.join(home, name, 'skills')
  const engine = () => createLocalSkills(home, {})

  it('lists summaries without instructions or physical paths', async () => {
    await putSkill(path.join(root('.agents'), 'alpha'), skillDoc('alpha', '摘要一', 'SECRET_ALPHA_BODY'))
    await putSkill(path.join(root('.codex'), 'beta'), skillDoc('beta', '摘要二', 'SECRET_BETA_BODY'))
    const skills = engine()
    const result = await skills.list()
    expect(result.truncated).toBe(false)
    expect(result.skills).toHaveLength(2)
    expect(result.skills.map((s) => s.name)).toEqual(['alpha', 'beta'])
    for (const skill of result.skills) {
      expect(Object.keys(skill).sort()).toEqual(['description', 'id', 'name', 'revision', 'slug', 'sources'])
      expect(skill.id).toMatch(/^[0-9a-f]{64}$/)
      expect(skill.revision).toMatch(/^[0-9a-f]{64}$/)
      expect(Array.isArray(skill.sources)).toBe(true)
      expect(skill.sources.length).toBeGreaterThan(0)
    }
    expect(JSON.stringify(result)).not.toContain('SECRET_ALPHA_BODY')
    expect(JSON.stringify(result)).not.toContain('SECRET_BETA_BODY')
    expect(JSON.stringify(result)).not.toContain(base)
    expect(JSON.stringify(result)).not.toContain(home)
    expect(result.warnings).toEqual([])
  })

  it('merges duplicate names across dirs, identical bytes and symlinks, keeping different content', async () => {
    const dirs = [path.join(home, '.agents'), path.join(home, '.codex'), path.join(home, '.claude')]
    for (const dir of dirs) {
      await putSkill(path.join(dir, 'skills', 'dup'), skillDoc('dup', '重复名称', `正文 ${path.basename(dir)}`))
    }
    const same = skillDoc('same', '相同字节', '同一份正文')
    const first = await putSkill(path.join(root('.agents'), 'one'), same)
    const second = await putSkill(path.join(root('.codex'), 'two'), same)
    expect(await realpath(first)).not.toBe(await realpath(second))
    await symlink(path.dirname(first), path.join(root('.claude'), 'one'))
    const result = await engine().list()
    const dups = result.skills.filter((s) => s.name === 'dup')
    expect(dups).toHaveLength(3)
    for (const dup of dups) expect(dup.sources).toHaveLength(1)
    expect(new Set(dups.map((s) => s.id)).size).toBe(3)
    const sameEntries = result.skills.filter((s) => s.name === 'same')
    expect(sameEntries).toHaveLength(1)
    expect(sameEntries[0]!.sources.length).toBeGreaterThanOrEqual(3)
  })

  it('reads original instructions and rejects stale, deleted, invalid and foreign ids, reloads changes', async () => {
    const body = 'LINE-ONE\nline-two with 中文\n\nEND'
    const file = await putSkill(path.join(root('.agents'), 'reader'), skillDoc('reader', '可读取', body))
    const skills = engine()
    const listed = await skills.list()
    const entry = listed.skills.find((s) => s.name === 'reader')!
    const detail = await skills.read(entry.id, entry.revision)
    expect(detail.instructions).toContain(body)
    expect(detail.description).toBe('可读取')
    expect(detail.name).toBe('reader')

    await expect(
      skills.read(
        entry.id,
        entry.revision.replace(/^./, (c) => (c === '0' ? '1' : '0')),
      ),
    ).rejects.toThrow()
    const other = await engine().list()
    const foreign = other.skills.find((s) => s.name === 'reader')!
    await expect(skills.read(foreign.id, foreign.revision)).rejects.toThrow()
    await expect(skills.read('0'.repeat(64), '0'.repeat(64))).rejects.toThrow()

    const updated = skillDoc('reader', '已更新', 'NEW-BODY')
    await writeFile(file, updated)
    await chmod(file, 0o600)
    await expect(skills.read(entry.id, entry.revision)).rejects.toThrow()
    const reloaded = await skills.list()
    const next = reloaded.skills.find((s) => s.name === 'reader')!
    expect(next.revision).not.toBe(entry.revision)
    expect((await skills.read(next.id, next.revision)).instructions).toContain('NEW-BODY')

    await rm(file)
    await expect(skills.read(next.id, next.revision)).rejects.toThrow()
  })

  it('isolates broken YAML, file links, escaping dir links, loops and overflow', async () => {
    await putSkill(path.join(root('.agents'), 'good'), skillDoc('good', '正常技能', 'good body'))
    await putSkill(path.join(root('.agents'), 'bad-yaml'), '---\nname: [unclosed\n---\nbody')
    const target = await putSkill(path.join(base, 'outside', 'linked'), skillDoc('linked', '文件链接', 'body'))
    await putSkill(path.join(root('.agents'), 'file-link'), 'placeholder')
    await rm(path.join(root('.agents'), 'file-link', 'SKILL.md'))
    await symlink(target, path.join(root('.agents'), 'file-link', 'SKILL.md'))
    const outsideDir = path.join(base, 'outside-dir')
    await putSkill(outsideDir, skillDoc('outside', '越界', 'body'))
    await symlink(outsideDir, path.join(root('.agents'), 'escape'))
    await mkdir(path.join(root('.agents'), 'loop'), { recursive: true })
    await symlink(path.join(root('.agents'), 'loop'), path.join(root('.agents'), 'loop', 'self'))
    const huge = path.join(root('.agents'), 'huge')
    await mkdir(huge, { recursive: true })
    const hugeFile = path.join(huge, 'SKILL.md')
    await writeFile(hugeFile, skillDoc('huge', '超限', 'x'.repeat(262144)))
    await chmod(hugeFile, 0o600)
    expect((await lstat(hugeFile)).size).toBeGreaterThan(262144)

    const result = await engine().list()
    const good = result.skills.find((s) => s.name === 'good')
    expect(good).toBeDefined()
    expect(result.skills.some((s) => s.name === 'linked')).toBe(false)
    expect(result.skills.some((s) => s.name === 'outside')).toBe(false)
    expect(result.skills.some((s) => s.name === 'huge')).toBe(false)
    expect(result.skills.some((s) => s.name === 'bad-yaml')).toBe(false)
    expect(result.warnings.length).toBeGreaterThan(0)
    const engineWithGood = engine()
    const reread = await engineWithGood.list()
    const entry = reread.skills.find((s) => s.name === 'good')!
    expect((await engineWithGood.read(entry.id, entry.revision)).instructions).toContain('good body')
  })

  it('includes orca plugin skill only via directory symlink and invalidates after moving it', async () => {
    const realDir = path.join(home, '.orca', 'plugins', 'fixture', 'skills', 'sample')
    await putSkill(realDir, skillDoc('sample', '插件技能', 'ORCA_BODY'))
    expect((await engine().list()).skills.some((s) => s.name === 'sample')).toBe(false)

    const link = path.join(root('.agents'), 'sample')
    await mkdir(root('.agents'), { recursive: true })
    await symlink(realDir, link)
    const skills = engine()
    const listed = await skills.list()
    const entry = listed.skills.find((s) => s.name === 'sample')!
    expect(entry).toBeDefined()
    expect((await skills.read(entry.id, entry.revision)).instructions).toContain('ORCA_BODY')

    await mkdir(path.join(home, 'moved-sample-link'), { recursive: true })
    await rename(link, path.join(home, 'moved-sample-link', 'sample'))
    await expect(skills.read(entry.id, entry.revision)).rejects.toThrow()
    expect((await skills.list()).skills.some((s) => s.name === 'sample')).toBe(false)
    expect(await readdir(path.join(root('.agents')))).toEqual([])
  })
})
