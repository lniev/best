import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSkillLibrary, type SkillPreference } from '../../../../src/main/skills/library'
import { prepareGlobalSkills } from '../../../../src/main/skills/turn'
import type { LocalSkillUse } from '@best/contracts'

const skillDoc = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`

describe('global skills turn preparation', () => {
  let base: string
  let home: string
  let skillDir: string
  let skillFile: string
  let guideFile: string
  let saved: SkillPreference[]

  const BODY = 'BODY-PROBE'
  const REF = 'REFERENCE-PROBE'
  const PROJECT = 'PROJECT-PROBE'

  const put = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
    await chmod(file, 0o600)
  }

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'best-skills-turn-')))
    home = path.join(base, 'home')
    await mkdir(home)
    skillDir = path.join(home, '.agents', 'skills', 'release-plan')
    skillFile = path.join(skillDir, 'SKILL.md')
    guideFile = path.join(skillDir, 'references', 'guide.md')
    await put(skillFile, skillDoc('release-plan', '编写发布计划与回滚清单', BODY))
    await put(guideFile, REF)
    const projectDir = path.join(home, 'projects', 'P', '.agents', 'skills', 'release-plan')
    await put(path.join(projectDir, 'SKILL.md'), skillDoc('release-plan', '编写发布计划与回滚清单', PROJECT))
    saved = []
  })

  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  const library = (preferences: SkillPreference[] = []) =>
    createSkillLibrary({
      secret: 'fixed',
      preferences,
      save: (next) => {
        saved = next
      },
      valid: () => true,
      home,
      env: {},
    })

  const row = async (lib: ReturnType<typeof library>) => {
    const listed = await lib.list()
    const found = listed.skills.find((s) => s.name === 'release-plan')
    expect(found).toBeDefined()
    expect(listed.skills).toHaveLength(1)
    return found!
  }

  const prepare = (
    lib: ReturnType<typeof library>,
    options: { prompt?: string; choice?: { id: string; revision: string }; skip?: boolean; text?: string } = {},
  ) => {
    const uses: LocalSkillUse[] = []
    const prompt = options.prompt ?? '请帮我规划发布'
    return prepareGlobalSkills(lib, {
      prompt,
      text: options.text ?? prompt,
      choice: options.choice,
      automaticIds: lib.automaticIds(),
      skip: options.skip ?? false,
      active() {},
      used: (records) => uses.push(...records),
    }).then((result) => ({ ...result, uses }))
  }

  it('keeps manual skills out of automatic turns by default', async () => {
    const lib = library()
    const entry = await row(lib)
    expect(entry.enabled).toBe(true)
    expect(entry.autoTrigger).toBe(false)
    expect(lib.automaticIds()).toEqual([])

    const result = await prepare(lib, { prompt: '编写 /release-plan 发布计划' })
    expect(result.text).not.toContain(BODY)
    expect(result.instructions).toBeUndefined()
    expect(result.toolInstructions).toBeUndefined()
    expect(result.execute).toBeUndefined()
  })

  it('injects an explicit choice, reads details and references on demand with dedup', async () => {
    const lib = library()
    const entry = await row(lib)
    const prompt = '请编写发布计划'
    const result = await prepare(lib, {
      prompt,
      choice: { id: entry.id, revision: entry.revision },
    })
    expect(result.text).toContain(BODY)
    expect(result.text).toContain('references/guide.md')
    expect(result.text).not.toContain(REF)
    expect(result.text).not.toContain(PROJECT)
    expect(result.text.startsWith(prompt)).toBe(true)
    expect(result.text).not.toContain('global_skill')
    expect(result.text).not.toContain('技能只提供工作指导')
    expect(result.instructions).toContain('不搜索项目技能')
    expect(result.instructions).not.toContain('global_skill')
    expect(result.toolInstructions).toContain('op=reference')
    for (const data of [BODY, prompt, entry.id, entry.name, 'references/guide.md', home]) {
      expect(result.instructions).not.toContain(data)
      expect(result.toolInstructions).not.toContain(data)
    }
    expect(result.execute).toBeTypeOf('function')
    const execute = result.execute!

    const listed = JSON.parse(await execute({ op: 'list' }))
    expect(Array.isArray(listed)).toBe(true)
    expect(listed).toHaveLength(1)
    expect(listed[0].id).toBe(entry.id)
    expect(listed[0].name).toBe('release-plan')
    expect(JSON.stringify(listed)).not.toContain(BODY)
    expect(JSON.stringify(listed)).not.toContain(REF)
    expect(JSON.stringify(listed)).not.toContain(PROJECT)

    await expect(execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).resolves.toContain(
      REF,
    )
    await expect(execute({ op: 'reference', id: entry.id, path: '../SKILL.md' })).rejects.toThrow()
    await expect(execute({ op: 'reference', id: entry.id, path: '/etc/passwd' })).rejects.toThrow()

    const read = JSON.parse(await execute({ op: 'read', id: entry.id }))
    expect(read.id).toBe(entry.id)
    expect(read.name).toBe('release-plan')
    expect(read.instructions).toContain(BODY)
    expect(read.references).toEqual(['references/guide.md'])
    expect(JSON.stringify(read)).not.toContain(REF)
    expect(JSON.stringify(read)).not.toContain(PROJECT)

    const ref = JSON.parse(await execute({ op: 'reference', id: entry.id, path: 'references/guide.md' }))
    expect(ref.path).toBe('references/guide.md')
    expect(ref.text).toContain(REF)
    expect(ref.text).not.toContain(PROJECT)

    const flat = result.uses
    expect(flat.length).toBeGreaterThan(0)
    expect(flat.every((u) => u.mode === 'manual')).toBe(true)
    const references = flat.flatMap((u) => u.references)
    expect(references).toContain('references/guide.md')
    expect(new Set(references).size).toBe(1)
    expect(references.filter((r) => r === 'references/guide.md')).toHaveLength(1)

    await expect(execute({ op: 'read', id: '0'.repeat(64) })).rejects.toThrow()
  })

  it('invalidates references after file changes', async () => {
    const lib = library()
    const entry = await row(lib)
    const result = await prepare(lib, {
      prompt: '请编写发布计划',
      choice: { id: entry.id, revision: entry.revision },
    })
    const execute = result.execute!
    await execute({ op: 'read', id: entry.id })
    expect(
      JSON.parse(await execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).text,
    ).toContain(REF)

    await put(guideFile, 'REFERENCE-CHANGED')
    await expect(execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).rejects.toThrow()

    await put(skillFile, skillDoc('release-plan', '编写发布计划与回滚清单', 'BODY-CHANGED'))
    await expect(execute({ op: 'read', id: entry.id })).rejects.toThrow()
    await expect(execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).rejects.toThrow()
  })

  it('triggers automatically with /release-plan, restores preferences, skips, and invalidates on disable', async () => {
    const first = library()
    const entry = await row(first)
    await first.manage({
      op: 'configure',
      id: entry.id,
      revision: entry.revision,
      enabled: true,
      autoTrigger: true,
    })
    expect(saved).toHaveLength(1)
    expect(first.automaticIds()).toEqual([entry.id])
    const configured = await row(first)
    expect(configured.autoTrigger).toBe(true)

    const restored = library(saved.map((item) => ({ ...item })))
    expect(restored.automaticIds()).toEqual([entry.id])
    const restoredRow = await row(restored)
    expect(restoredRow.autoTrigger).toBe(true)

    const skipped = await prepare(restored, { prompt: '编写 /release-plan 发布计划', skip: true })
    expect(skipped.text).not.toContain(BODY)
    expect(skipped.instructions).toBeUndefined()
    expect(skipped.execute).toBeUndefined()

    const unrelated = await prepare(restored, { prompt: '整理一下周报' })
    expect(unrelated.text).toBe('整理一下周报')
    expect(unrelated.instructions).not.toContain('global_skill')
    expect(unrelated.toolInstructions).toContain('op=list')
    expect(unrelated.toolInstructions).toContain('op=read')
    expect(unrelated.instructions).not.toContain(BODY)
    expect(unrelated.execute).toBeTypeOf('function')
    const dir = JSON.parse(await unrelated.execute!({ op: 'list' }))
    expect(dir).toHaveLength(1)
    expect(dir[0].id).toBe(entry.id)
    expect(JSON.stringify(dir)).not.toContain(BODY)
    expect(JSON.stringify(dir)).not.toContain(REF)
    expect(JSON.stringify(dir)).not.toContain(PROJECT)
    await expect(
      unrelated.execute!({ op: 'reference', id: entry.id, path: 'references/guide.md' }),
    ).rejects.toThrow()
    const unrelatedRead = JSON.parse(await unrelated.execute!({ op: 'read', id: entry.id }))
    expect(unrelatedRead.instructions).toContain(BODY)
    expect(JSON.stringify(unrelatedRead)).not.toContain(REF)
    const unrelatedRef = JSON.parse(
      await unrelated.execute!({ op: 'reference', id: entry.id, path: 'references/guide.md' }),
    )
    expect(unrelatedRef.text).toContain(REF)

    const auto = await prepare(restored, { prompt: '编写 /release-plan 发布计划' })
    expect(auto.text).toContain(BODY)
    expect(auto.toolInstructions).toContain('op=reference')
    expect(auto.instructions).not.toContain(BODY)
    expect(auto.text).not.toContain('不搜索项目技能')
    expect(auto.text).toContain('references/guide.md')
    expect(auto.text).not.toContain(REF)
    expect(auto.text).not.toContain(PROJECT)
    const execute = auto.execute!
    await expect(execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).resolves.toContain(
      REF,
    )
    const read = JSON.parse(await execute({ op: 'read', id: entry.id }))
    expect(read.instructions).toContain(BODY)
    expect(JSON.stringify(read)).not.toContain(PROJECT)
    const ref = JSON.parse(await execute({ op: 'reference', id: entry.id, path: 'references/guide.md' }))
    expect(ref.text).toContain(REF)
    const autoUses: LocalSkillUse[] = auto.uses
    expect(autoUses.length).toBeGreaterThan(0)
    expect(autoUses.every((u) => u.mode === 'auto')).toBe(true)
    expect(autoUses.flatMap((u) => u.references)).toContain('references/guide.md')

    await restored.manage({
      op: 'configure',
      id: entry.id,
      revision: entry.revision,
      enabled: false,
      autoTrigger: false,
    })
    expect(restored.automaticIds()).toEqual([])
    await expect(execute({ op: 'list' })).rejects.toThrow()
    await expect(execute({ op: 'read', id: entry.id })).rejects.toThrow()
    await expect(execute({ op: 'reference', id: entry.id, path: 'references/guide.md' })).rejects.toThrow()
    const afterDisable = await prepare(restored, { prompt: '编写 /release-plan 发布计划' })
    expect(afterDisable.text).not.toContain(BODY)
    expect(afterDisable.execute).toBeUndefined()
    await expect(
      prepare(restored, {
        prompt: '编写发布计划',
        choice: { id: entry.id, revision: entry.revision },
      }),
    ).rejects.toThrow()
  })
})
