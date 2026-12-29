import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { afterEach, expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import {
  access,
  localToolsAvailable,
  openProject,
  releaseProject,
  type Project,
} from '../../../../../src/main/projects/access'
import { GuideEvidence, mentionedNames } from '../../../../../src/main/plugins/code-guide/guide-evidence'
import { collectEvidence } from '../../../../../src/main/plugins/code-guide/automatic-evidence'

const roots: string[] = []
const projects: Project[] = []

afterEach(() => {
  for (const project of projects.splice(0)) releaseProject(project)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const OLD = [
  'export function applyDiscount(price: number, rate: number): number {',
  '  if (rate < 0 || rate > 1) {',
  '    throw new Error("invalid discount rate")',
  '  }',
  '  return price * (1 - rate)',
  '}',
].join('\n')

const NEW = OLD.replace(
  '  if (rate < 0 || rate > 1) {',
  '  if (!Number.isFinite(price) || !Number.isFinite(rate)) {\n    throw new Error("invalid input")\n  }\n  if (rate < 0 || rate > 1) {',
)

const patch = (path: string, before: string, after: string) =>
  createTwoFilesPatch(before === '' ? '/dev/null' : `a/${path}`, `b/${path}`, before, after, '', '', { context: 3 })

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-guide-evidence-'))
  roots.push(root)
  const project = await openProject(root)
  projects.push(project)
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return { root, project, write }
}

function makeTask(changes: LocalTask['changes'], prompt: string): LocalTask {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    projectId: '00000000-0000-4000-8000-000000000001',
    conversationId: '00000000-0000-4000-8000-000000000002',
    agentId: 'kimi',
    modelId: 'default',
    prompt,
    createdAt: 1,
    status: 'running',
    events: [],
    changes,
  }
}

function change(path: string, diff: string, extra: Partial<LocalTask['changes'][number]> = {}): LocalTask['changes'][number] {
  return { id: '00000000-0000-4000-8000-000000000021', path, diff, canUndo: false, undone: false, ...extra }
}

it('extracts only explicitly mentioned simple relative names', () => {
  const names = mentionedNames(
    '修复 src/pricing.ts 里 `src/other.ts` 的问题，忽略 https://example.com/src/pricing.ts 和 /abs/src/pricing.ts 与 ../src/pricing.ts',
  )
  expect(names).toContain('src/pricing.ts')
  expect(names).toContain('src/other.ts')
  expect(names.some((name) => name.includes('example.com') || name.startsWith('/') || name.includes('..'))).toBe(false)
  expect(mentionedNames(Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`).join(' ')).length).toBe(6)
})

it.runIf(localToolsAvailable)('verifies canUndo=false write and lets evidence pass without granting undo', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', OLD)
  write('src/other.ts', OLD)
  const grant = access(project)
  const running = makeTask(
    [change('src/pricing.ts', patch('src/pricing.ts', OLD, NEW)), change('src/other.ts', patch('src/other.ts', OLD, NEW))],
    '修改 src/pricing.ts',
  )
  const evidence = new GuideEvidence(grant, running)
  write('src/pricing.ts', NEW)
  write('src/other.ts', NEW)
  const verified = evidence.verified()
  expect(verified.has('src/pricing.ts')).toBe(true)
  expect(verified.has('src/other.ts')).toBe(false)
  expect(running.changes.every((row) => row.canUndo === false)).toBe(true)
  expect(collectEvidence(running).length).toBe(0)
  const items = collectEvidence(running, verified)
  expect(items.map((item) => item.path)).toEqual(['src/pricing.ts'])
})

it.runIf(localToolsAvailable)('rejects wrong prior version, stale changes, undone rows and missing seed', async () => {
  // 错误先前版本
  {
    const { project, write } = await setup()
    write('src/pricing.ts', OLD.replace('rate < 0', 'rate < -1'))
    const grant = access(project)
    const running = makeTask([change('src/pricing.ts', patch('src/pricing.ts', OLD, NEW))], '修改 src/pricing.ts')
    const evidence = new GuideEvidence(grant, running)
    write('src/pricing.ts', NEW)
    expect(evidence.verified().has('src/pricing.ts')).toBe(false)
  }
  // 正确版本后再 stale 修改，版本 map 不再匹配当前文件
  {
    const { project, write } = await setup()
    write('src/pricing.ts', OLD)
    const grant = access(project)
    const running = makeTask([change('src/pricing.ts', patch('src/pricing.ts', OLD, NEW))], '修改 src/pricing.ts')
    const evidence = new GuideEvidence(grant, running)
    write('src/pricing.ts', NEW)
    const verified = evidence.verified()
    expect(verified.has('src/pricing.ts')).toBe(true)
    write('src/pricing.ts', NEW + '\n// extra\n')
    expect(collectEvidence(running, verified).length).toBe(1)
  }
  // undone 记录拒绝；身份与 canUndo 不变
  {
    const { project, write } = await setup()
    write('src/pricing.ts', OLD)
    const grant = access(project)
    const running = makeTask(
      [change('src/pricing.ts', patch('src/pricing.ts', OLD, NEW), { undone: true })],
      '修改 src/pricing.ts',
    )
    const evidence = new GuideEvidence(grant, running)
    write('src/pricing.ts', NEW)
    expect(evidence.verified().has('src/pricing.ts')).toBe(false)
    expect(running.changes[0].undone).toBe(true)
    expect(running.changes[0].canUndo).toBe(false)
  }
  // 新文件 before 为 null/dev/null 可验证；既有文件 before 为 null 拒绝；seed 为 null 不构成证据
  {
    const { project, write } = await setup()
    const grant = access(project)
    write('src/seed.ts', OLD)
    const fresh = makeTask([change('src/fresh.ts', patch('src/fresh.ts', '', NEW))], '新建 src/fresh.ts')
    const freshEvidence = new GuideEvidence(grant, fresh)
    write('src/fresh.ts', NEW)
    expect(freshEvidence.verified().has('src/fresh.ts')).toBe(true)
    expect(freshEvidence.verified(new Map([['src/fresh.ts', null]])).has('src/fresh.ts')).toBe(true)
    const existing = makeTask([change('src/existing.ts', patch('src/existing.ts', OLD, NEW))], '修改 src/existing.ts')
    const existingEvidence = new GuideEvidence(grant, existing)
    write('src/existing.ts', NEW)
    expect(existingEvidence.verified(new Map([['src/existing.ts', null]])).has('src/existing.ts')).toBe(false)
  }
})

it.runIf(localToolsAvailable)('does not grant read proof for missing parent directory without trusted seed', async () => {
  const { project, write } = await setup()
  const grant = access(project)
  const fresh = makeTask([change('src/fresh.ts', patch('src/fresh.ts', '', NEW))], '新建 src/fresh.ts')
  const freshEvidence = new GuideEvidence(grant, fresh)
  write('src/fresh.ts', NEW)
  expect(freshEvidence.verified().has('src/fresh.ts')).toBe(false)
})
