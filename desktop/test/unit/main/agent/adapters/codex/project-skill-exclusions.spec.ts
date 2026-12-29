import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { expect, it } from 'vitest'
import { projectSkillExclusions } from '../../../../../../src/main/agent/adapters/codex/project-skill-exclusions'

const signal = () => new AbortController().signal

function setup(prefix: string): { dir: string; write: (rel: string, body: string) => string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const write = (rel: string, body: string) => {
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
    return path
  }
  return { dir, write }
}

it('returns absolute paths of project skill manifests without reading contents or following symlinks', async () => {
  const project = setup('best-skill-project-')
  const external = setup('best-skill-external-')
  try {
    const agents = project.write('.agents/skills/foo/SKILL.md', 'agents manifest')
    const codex = project.write('.codex/skills/demo/SKILL.md', 'codex manifest')
    const linkedPath = join(project.dir, '.agents/skills/linked')
    symlinkSync(join(external.dir), linkedPath, 'dir')
    external.write('SKILL.md', 'external manifest')
    const other = project.write('docs/other/SKILL.md', 'not a skill root')
    const snapshot = [agents, codex, other].map((path) => readFileSync(path, 'utf8'))

    const paths = await projectSkillExclusions(project.dir, signal())

    expect([...paths].sort()).toEqual([agents, codex, join(linkedPath, 'SKILL.md')].sort())
    expect(paths.every((path) => isAbsolute(path))).toBe(true)
    expect(paths.some((path) => path.startsWith(external.dir))).toBe(false)
    expect([agents, codex, other].map((path) => readFileSync(path, 'utf8'))).toEqual(snapshot)
    expect(readFileSync(join(external.dir, 'SKILL.md'), 'utf8')).toBe('external manifest')
  } finally {
    rmSync(project.dir, { recursive: true, force: true })
    rmSync(external.dir, { recursive: true, force: true })
  }
})

it('excludes manifests between the working directory and the nearest git root only', async () => {
  const project = setup('best-skill-git-')
  const outer = setup('best-skill-outer-')
  try {
    const repo = join(outer.dir, 'repo')
    const work = join(repo, 'packages', 'app')
    mkdirSync(join(work, 'src'), { recursive: true })
    writeFileSync(join(repo, '.git'), 'gitdir: somewhere\n')
    const repoAgents = join(repo, '.agents/skills/root/SKILL.md')
    mkdirSync(dirname(repoAgents), { recursive: true })
    writeFileSync(repoAgents, 'repo agents')
    const repoSKill = join(repo, '.codex/skills/root/SKILL.md')
    mkdirSync(dirname(repoSKill), { recursive: true })
    writeFileSync(repoSKill, 'repo codex')
    const workSkill = join(work, '.agents/skills/local/SKILL.md')
    mkdirSync(dirname(workSkill), { recursive: true })
    writeFileSync(workSkill, 'work skill')
    const workCodex = join(work, '.codex/skills/local/SKILL.md')
    mkdirSync(dirname(workCodex), { recursive: true })
    writeFileSync(workCodex, 'work codex')
    const outsideSkill = join(outer.dir, '.agents/skills/outside/SKILL.md')
    mkdirSync(dirname(outsideSkill), { recursive: true })
    writeFileSync(outsideSkill, 'outside skill')
    const snapshot = [repoAgents, repoSKill, workSkill, workCodex, outsideSkill].map((p) =>
      readFileSync(p, 'utf8'),
    )

    const paths = await projectSkillExclusions(work, signal())

    expect([...paths].sort()).toEqual([repoAgents, repoSKill, workSkill, workCodex].sort())
    expect(paths.some((path) => path.startsWith(join(outer.dir, '.agents')))).toBe(false)
    expect(
      [repoAgents, repoSKill, workSkill, workCodex, outsideSkill].map((p) => readFileSync(p, 'utf8')),
    ).toEqual(snapshot)
  } finally {
    rmSync(project.dir, { recursive: true, force: true })
    rmSync(outer.dir, { recursive: true, force: true })
  }
})

it('returns an empty list for a project without skills', async () => {
  const project = setup('best-skill-empty-')
  try {
    project.write('README.md', 'empty project')
    await expect(projectSkillExclusions(project.dir, signal())).resolves.toEqual([])
  } finally {
    rmSync(project.dir, { recursive: true, force: true })
  }
})
