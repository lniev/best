import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  codeGuideInputSchema,
  codeGuidePositionSchema,
  codeGuideSchema,
  type CodeGuideInput,
} from '@best/contracts'
import {
  localToolsAvailable,
  openProject,
  releaseProject,
  type Project,
} from '../../../../../src/main/projects/access'
import { captureCodeGuide } from '../../../../../src/main/plugins/code-guide/capture'
import { AgentError } from '../../../../../src/main/agent/errors'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
const projects: Project[] = []

afterEach(() => {
  for (const project of projects.splice(0)) releaseProject(project)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const signal = () => new AbortController().signal

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-architecture-'))
  roots.push(root)
  const project = await openProject(root)
  projects.push(project)
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return { project, write }
}

type Input = CodeGuideInput
type Edge = NonNullable<CodeGuideInput['architecture']>['edges'][number]

const file = (
  path: string,
  fromLine: number,
  toLine: number,
  noteLine = fromLine,
  note: { detail?: string } = {},
): Input['steps'][number]['files'][number] => ({
  path,
  fromLine,
  toLine,
  notes: [{ line: noteLine, title: '批注', body: '说明', ...note }],
})

const guide = (steps: Input['steps'], architecture?: Input['architecture']): Input => ({
  title: '架构',
  steps,
  ...(architecture ? { architecture } : {}),
})

const arch = (edges: Edge[], steps: number[], summary = '概述'): NonNullable<Input['architecture']> => ({
  summary,
  edges,
  flows: [{ title: '路径', steps }],
})

const callEdge = (edge: Partial<Edge> = {}): Edge => ({
  from: 1,
  to: 2,
  label: '调用',
  file: 1,
  note: 1,
  symbol: 'helper',
  ...edge,
})

mac('keeps legacy guides and bounds views', async () => {
  const { project, write } = await setup()
  write('a.ts', 'export const a = 1\n')
  const saved = await captureCodeGuide(
    guide([
      {
        title: '步骤',
        summary: '摘要',
        files: [file('a.ts', 1, 1), file('a.ts', 1, 1, 1, { detail: '深入说明' })],
      },
    ]),
    project,
    [],
    signal(),
  )
  expect(saved.architecture).toBeUndefined()
  expect(saved.steps[0].files[0].notes[0].detail).toBeUndefined()
  expect(saved.steps[0].files[1].notes[0].detail).toBe('深入说明')
  const position = { step: 0, file: 0, note: 0, mode: 'diff' }
  expect(codeGuidePositionSchema.safeParse(position).success).toBe(true)
  expect(
    codeGuidePositionSchema.safeParse({
      ...position,
      view: 'flow',
      zoom: 2,
      panX: -20000,
      panY: 20000,
      flow: 7,
      folded: [0, 5],
    }).success,
  ).toBe(true)
  expect(codeGuidePositionSchema.safeParse({ ...position, zoom: 0.39 }).success).toBe(false)
  expect(codeGuidePositionSchema.safeParse({ ...position, panY: -20001 }).success).toBe(false)
  expect(codeGuidePositionSchema.safeParse({ ...position, folded: [6] }).success).toBe(false)
})

it('rejects client verified and out-of-range architecture fields', async () => {
  const steps = [
    { title: '一', summary: '摘要', files: [file('a.ts', 1, 1)] },
    { title: '二', summary: '摘要', files: [file('b.ts', 1, 1)] },
  ]
  const base = arch([callEdge({ symbol: undefined })], [1, 2])
  const parse = (architecture: unknown) =>
    codeGuideInputSchema.safeParse({ title: '架构', steps, architecture }).success
  expect(parse(base)).toBe(true)
  expect(parse({ ...base, edges: [{ ...callEdge({ symbol: undefined }), verified: false }] })).toBe(false)
  expect(parse({ ...base, edges: [callEdge({ from: 1, to: 9, symbol: undefined })] })).toBe(false)
  expect(parse({ ...base, flows: [{ title: '路径', steps: [1, 9] }] })).toBe(false)
  expect(parse({ ...base, extra: true })).toBe(false)
})

async function capture(caller: string, target: string, steps: Input['steps'], edge = callEdge()) {
  const { project, write } = await setup()
  write('caller.ts', caller)
  if (target) write('helper.ts', target)
  const input = guide(steps, arch([edge], [1, 2]))
  const result = await captureCodeGuide(input, project, [], signal())
  expect(codeGuideSchema.safeParse({ ...result, architecture: input.architecture }).success).toBe(false)
  return result.architecture!.edges[0].verified
}

mac('verifies cross-file import calls and top-level same-file calls', async () => {
  const cross = await capture(
    'import { helper } from "./helper"\nhelper()\n',
    'export function helper() { return 1 }\n',
    [
      { title: '调用方', summary: '摘要', files: [file('caller.ts', 1, 2, 2)] },
      { title: '目标', summary: '摘要', files: [file('helper.ts', 1, 1)] },
    ],
  )
  expect(cross).toBe(true)
  const arrow = await capture(
    'import { helper } from "./helper.js"\nhelper()\n',
    'export const helper = () => 1\n',
    [
      { title: '调用方', summary: '摘要', files: [file('caller.ts', 1, 2, 2)] },
      { title: '目标', summary: '摘要', files: [file('helper.ts', 1, 1)] },
    ],
  )
  expect(arrow).toBe(true)
  const same = await capture('function helper() { return 1 }\n\nhelper()\n', '', [
    { title: '同文件', summary: '摘要', files: [file('caller.ts', 1, 3, 3)] },
    { title: '其他', summary: '摘要', files: [file('caller.ts', 1, 1)] },
  ])
  expect(same).toBe(true)
})

mac('marks non-call, out-of-range, unbound and shadowed references unverified', async () => {
  const target = 'export function helper() { return 1 }\n'
  const steps = [
    { title: '调用方', summary: '摘要', files: [file('caller.ts', 1, 2, 2)] },
    { title: '目标', summary: '摘要', files: [file('helper.ts', 1, 1)] },
  ]
  for (const second of [
    '// helper()',
    'const s = "helper()"',
    'obj.helper()',
    'function start(helper: () => void){ helper() }',
  ]) {
    expect(await capture(`import { helper } from "./helper"\n${second}\n`, target, steps)).toBe(false)
  }
  expect(
    await capture('import { helper } from "./helper"\nhelper()\n', target, steps, callEdge({ symbol: undefined })),
  ).toBe(false)
  expect(
    await capture('import { helper } from "./helper"\nhelper()\n', 'function helper() { return 1 }\n', steps),
  ).toBe(false)
  expect(
    await capture(
      'import { helper } from "./helper"\nhelper()\n',
      'const other = 1\nexport function helper() { return 1 }\n',
      [
        { title: '调用方', summary: '摘要', files: [file('caller.ts', 1, 2, 2)] },
        { title: '目标', summary: '摘要', files: [file('helper.ts', 1, 1)] },
      ],
    ),
  ).toBe(false)
  expect(await capture('import { helper } from "./wrong"\nhelper()\n', target, steps)).toBe(false)
  expect(await capture('import type { helper } from "./helper"\nhelper()\n', target, steps)).toBe(false)
  const outside = await capture('import { helper } from "./helper"\nhelper()\n', target, [
    { title: '调用方', summary: '摘要', files: [file('caller.ts', 1, 1)] },
    { title: '目标', summary: '摘要', files: [file('helper.ts', 1, 1)] },
  ])
  expect(outside).toBe(false)
})

mac('rejects invalid references and unreachable flows', async () => {
  const { project, write } = await setup()
  write('a.ts', 'export function helper() { return 1 }\n')
  const steps = [
    { title: '一', summary: '摘要', files: [file('a.ts', 1, 1)] },
    { title: '二', summary: '摘要', files: [file('a.ts', 1, 1)] },
  ]
  const check = async (input: Input, text: string) => {
    const error = await captureCodeGuide(input, project, [], signal()).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(AgentError)
    expect((error as Error).message).toContain(text)
  }
  await check(guide(steps, arch([callEdge()], [1])), '索引从 1 开始')
  await check(guide(steps, arch([callEdge({ to: 3 })], [1, 2])), '不存在')
  await check(guide(steps, arch([callEdge({ file: 2 })], [1, 2])), '文件')
  await check(guide(steps, arch([callEdge({ note: 2 })], [1, 2])), '批注')
  await check(guide(steps, arch([callEdge(), callEdge()], [1, 2])), '重复')
  await check(guide(steps, arch([callEdge({ to: 1 })], [1, 2])), '同一模块')
  await check(guide(steps.slice(0, 1), arch([callEdge()], [1, 2])), '模块')
  await check(
    guide(steps, {
      summary: '概述',
      edges: [callEdge({ from: 2, to: 1 })],
      flows: [{ title: '路径', steps: [1, 2] }],
    }),
    '有向边',
  )
})
