import { execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { afterEach, expect, it } from 'vitest'
import type { CodeGuideInput, LocalTask } from '@best/contracts'
import {
  localToolsAvailable,
  openProject,
  releaseProject,
  type Project,
} from '../../../../../src/main/projects/access'
import { captureCodeGuide } from '../../../../../src/main/plugins/code-guide/capture'

const gitExecutable =
  [
    '/Library/Developer/CommandLineTools/usr/bin/git',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
  ].find(existsSync) ?? null

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
const projects: Project[] = []

afterEach(() => {
  for (const project of projects.splice(0)) releaseProject(project)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const lines = (count: number, prefix = 'line') =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join('\n') + '\n'

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-code-guide-capture-'))
  roots.push(root)
  const project = await openProject(root)
  projects.push(project)
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return { root, project, write }
}

function guide(files: CodeGuideInput['steps'][number]['files'], title = '流程'): CodeGuideInput {
  return { title, steps: [{ title: '步骤一', summary: '摘要', files }] }
}

function task(changes: LocalTask['changes']): LocalTask {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    projectId: '00000000-0000-4000-8000-000000000000',
    conversationId: '00000000-0000-4000-8000-000000000000',
    agentId: 'acp',
    modelId: 'default',
    prompt: 'edit',
    createdAt: 1,
    status: 'completed',
    events: [],
    changes,
  }
}

const change = (path: string, diff: string, undone = false): LocalTask['changes'][number] => ({
  id: '00000000-0000-4000-8000-00000000000' + (undone ? '2' : '1'),
  path,
  diff,
  undone,
})

const signal = () => new AbortController().signal

mac('computes current and prior line numbers, supports repeated fragments and /dev/null new files', async () => {
  const { project, write } = await setup()
  const oldText = lines(20, 'old')
  const newText = oldText.replace('old 5\n', 'new 5\n').replace('old 10\n', '')
  write('src/a.ts', newText)
  const diff = createTwoFilesPatch('a/src/a.ts', 'b/src/a.ts', oldText, newText, '', '', { context: 3 })
  const fresh = 'alpha\nbeta\n'
  write('src/b.ts', fresh)
  const freshDiff = createTwoFilesPatch('/dev/null', 'b/src/b.ts', '', fresh, '', '', { context: 3 })
  expect(freshDiff).toContain('--- /dev/null')
  const history = [task([change('src/a.ts', diff), change('src/b.ts', freshDiff)])]
  const input = guide([
    { path: 'src/a.ts', fromLine: 4, toLine: 7, notes: [{ line: 5, endLine: 6, title: '点一', body: '说明一' }] },
    { path: 'src/a.ts', fromLine: 8, toLine: 11, notes: [{ line: 9, title: '点二', body: '说明二' }] },
    { path: 'src/b.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: '新文件', body: '说明三' }] },
  ])
  input.summary = '  修改原有文件并添加第二个示例。  '
  const result = await captureCodeGuide(input, project, history, signal())
  expect(result.summary).toBe(input.summary.trim())
  expect(result.steps[0].summary).toBe('摘要')
  expect(result.steps[0].files).toHaveLength(3)
  const first = result.steps[0].files[0]
  expect(first.startLine).toBe(1)
  expect(first.code).toContain('old 3')
  expect(first.code).toContain('new 5')
  expect(first.code).toContain('old 7')
  expect(first.before).toMatchObject({ startLine: 1, source: 'turn' })
  expect(first.before?.code).toContain('old 3')
  expect(first.before?.code).toContain('old 5')
  expect(first.before?.code).toContain('old 7')
  expect(first.before?.code).not.toContain('new 5')

  const second = result.steps[0].files[1]
  expect(second.startLine).toBe(5)
  expect(second.code).toContain('old 7')
  expect(second.code).toContain('new 5')
  expect(second.code).not.toContain('old 10')
  expect(second.code).toContain('old 11')
  expect(second.before).toMatchObject({ startLine: 5, source: 'turn' })
  expect(second.before?.code).toContain('old 7')
  expect(second.before?.code).toContain('old 8')
  expect(second.before?.code).toContain('old 10')
  expect(second.before?.code).toContain('old 11')

  const freshOut = result.steps[0].files[2]
  expect(freshOut.before).toMatchObject({ startLine: 1, code: '', source: 'turn' })
  expect(freshOut.code).toBe(fresh.trimEnd())
})

mac('ignores tampered, undone and stale shifted patches from history', async () => {
  const { project, write } = await setup()
  const oldText = lines(10, 'base')
  const newText = oldText.replace('base 4\n', 'changed 4\n')
  write('src/t.ts', newText)
  const patch = createTwoFilesPatch('a/src/t.ts', 'b/src/t.ts', oldText, newText, '', '', { context: 3 })

  const shiftedSource = oldText.replace('base 1\n', 'extra 1\nbase 1\n')
  write('src/s.ts', 'unexpected shift\n' + shiftedSource)
  const shiftedPatch = createTwoFilesPatch('a/src/s.ts', 'b/src/s.ts', oldText, shiftedSource, '', '', {
    context: 3,
  })
  const input = guide([
    { path: 'src/t.ts', fromLine: 2, toLine: 4, notes: [{ line: 3, title: '篡改', body: '说明' }] },
    { path: 'src/s.ts', fromLine: 1, toLine: 3, notes: [{ line: 2, title: '移位', body: '说明' }] },
  ])

  const tampered = patch.replace('+changed 4', '+forged 4')
  const tamperedResult = await captureCodeGuide(input, project, [task([change('src/t.ts', tampered)])], signal())
  expect(tamperedResult.steps[0].files[0].before).toBeUndefined()

  const undoneResult = await captureCodeGuide(input, project, [task([change('src/t.ts', patch, true)])], signal())
  expect(undoneResult.steps[0].files[0].before).toBeUndefined()

  const shiftedResult = await captureCodeGuide(
    guide([{ path: 'src/s.ts', fromLine: 1, toLine: 3, notes: [{ line: 2, title: '移位', body: '说明' }] }]),
    project,
    [task([change('src/s.ts', shiftedPatch)])],
    signal(),
  )
  expect(shiftedResult.steps[0].files[0].before).toBeUndefined()
})

mac('tracks line numbers across inserted lines and a modified original line', async () => {
  const { project, write } = await setup()
  const original = lines(20, 'orig')
  const current = 'insert a\ninsert b\n' + original.replace('orig 15\n', 'edited 15\n')
  write('src/o.ts', current)
  const diff = createTwoFilesPatch('a/src/o.ts', 'b/src/o.ts', original, current, '', '', { context: 3 })
  const result = await captureCodeGuide(
    guide([{ path: 'src/o.ts', fromLine: 17, toLine: 19, notes: [{ line: 17, title: '偏移', body: '说明' }] }]),
    project,
    [task([change('src/o.ts', diff)])],
    signal(),
  )
  const out = result.steps[0].files[0]
  expect(out.startLine).toBe(14)
  expect(out.before).toMatchObject({ startLine: 12, source: 'turn' })
  expect(out.code).toContain('orig 14')
  expect(out.code).toContain('edited 15')
  expect(out.code).toContain('orig 16')
  expect(out.before?.code).toContain('orig 14')
  expect(out.before?.code).toContain('orig 15')
  expect(out.before?.code).toContain('orig 16')
  expect(out.before?.code).not.toContain('edited 15')
})

mac('rejects sensitive names, symlinks, hardlinks and traversal', async () => {
  const { project, root, write } = await setup()
  write('src/ok.ts', lines(5))
  write('passwords.json', '{"x":1}\n')
  write('sub/token.yaml', 'secret: 1\n')
  write('.env', 'A=1\n')
  const outside = join(root, 'outside.ts')
  write('outside.ts', 'outside\n')
  symlinkSync(outside, join(root, 'link.ts'))
  linkSync(join(root, 'src/ok.ts'), join(root, 'hard.ts'))

  const reject = (path: string) =>
    captureCodeGuide(
      guide([{ path, fromLine: 1, toLine: 1, notes: [{ line: 1, title: 't', body: 'b' }] }]),
      project,
      [],
      signal(),
    )

  await expect(reject('passwords.json')).rejects.toThrow('不可审阅')
  await expect(reject('sub/token.yaml')).rejects.toThrow('不可审阅')
  await expect(
    captureCodeGuide(
      guide([{ path: '../escape.ts', fromLine: 1, toLine: 1, notes: [{ line: 1, title: 't', body: 'b' }] }]),
      project,
      [],
      signal(),
    ),
  ).rejects.toThrow('格式有误')
  await expect(reject('link.ts')).rejects.toThrow()
  await expect(reject('hard.ts')).rejects.toThrow()
  await expect(reject('.env')).rejects.toThrow()
  await expect(reject('missing.ts')).rejects.toThrow()
})

mac('rejects binary files, out-of-range notes and snippets over 120 lines', async () => {
  const { project, write } = await setup()
  write('src/invalid.ts', 'hello\u0001world\n')
  write('src/long.ts', lines(130))
  const reject = (path: string, fromLine: number, toLine: number, noteLine: number, endLine?: number) =>
    captureCodeGuide(
      guide([
        {
          path,
          fromLine,
          toLine,
          notes: [{ line: noteLine, ...(endLine === undefined ? {} : { endLine }), title: 't', body: 'b' }],
        },
      ]),
      project,
      [],
      signal(),
    )

  await expect(reject('src/invalid.ts', 1, 1, 1)).rejects.toThrow('UTF-8')
  await expect(reject('src/long.ts', 1, 2, 3)).rejects.toThrow('批注行号超出片段')
  await expect(reject('src/long.ts', 1, 2, 1, 5)).rejects.toThrow('批注行号超出片段')
  await expect(reject('src/long.ts', 1, 2, 2, 1)).rejects.toThrow('结束行不能小于')
  await expect(reject('src/long.ts', 1, 130, 1)).rejects.toThrow('超过每片段 120 行上限')
  await expect(reject('src/long.ts', 1, 121, 1)).rejects.toThrow('超过每片段 120 行上限')
  await expect(reject('src/long.ts', 1, 2, 1)).resolves.toBeDefined()
  await expect(reject('src/long.ts', 1, 500, 1)).rejects.toThrow('实际共 130 行')
  await expect(reject('src/long.ts', 5, 4, 5)).rejects.toThrow('起止行号无效')
})

mac('rejects already-aborted signals and released projects', async () => {
  const { project, write } = await setup()
  write('src/c.ts', lines(4))
  const input = guide([{ path: 'src/c.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: 't', body: 'b' }] }])
  const controller = new AbortController()
  controller.abort()
  await expect(captureCodeGuide(input, project, [], controller.signal)).rejects.toThrow('本机操作已停止')
  releaseProject(project)
  await expect(captureCodeGuide(input, project, [], signal())).rejects.toThrow('请重新选择项目目录')
})

mac(
  'allows a short excerpt of a large file, rejects oversized snapshots and projects released mid-capture',
  async () => {
    const { project, write } = await setup()
    write('src/big.ts', 'x'.repeat(210000) + '\n' + lines(20))
    const big = (fromLine: number, toLine: number) =>
      guide([{ path: 'src/big.ts', fromLine, toLine, notes: [{ line: fromLine, title: 't', body: 'b' }] }])
    await expect(captureCodeGuide(big(10, 10), project, [], signal())).resolves.toBeDefined()
    await expect(captureCodeGuide(big(1, 1), project, [], signal())).rejects.toThrow('192 KiB')
    const crowded: CodeGuideInput = {
      title: '流程',
      steps: Array.from({ length: 5 }, (_, step) => ({
        title: `步骤${step + 1}`,
        summary: '摘要',
        files: Array.from({ length: 5 }, () => ({
          path: 'src/big.ts',
          fromLine: 10,
          toLine: 10,
          notes: [{ line: 10, title: 't', body: 'b' }],
        })),
      })),
    }
    await expect(captureCodeGuide(crowded, project, [], signal())).rejects.toThrow()

    write('src/c.ts', lines(4))
    const input = guide([
      { path: 'src/c.ts', fromLine: 1, toLine: 2, notes: [{ line: 1, title: 't', body: 'b' }] },
    ])
    const pending = captureCodeGuide(input, project, [], signal())
    releaseProject(project)
    await expect(pending).rejects.toThrow()
  },
)

it.runIf(localToolsAvailable && gitExecutable)(
  'uses Git HEAD as the prior without writing to the repository',
  async () => {
    const { project, root, write } = await setup()
    if (!gitExecutable) throw new Error('系统 Git 不可用')
    const git = (...args: string[]) =>
      execFileSync(gitExecutable, args, {
        cwd: root,
        encoding: 'utf8',
        env: {
          HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_DIR: join(root, '.git'),
          GIT_WORK_TREE: root,
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        },
      }).trim()
    git('init', '-q', '-b', 'sample')
    const committed = lines(12, 'head')
    write('src/git.ts', committed)
    git('add', 'src/git.ts')
    git('commit', '-q', '-m', 'fixture')
    const head = git('rev-parse', 'HEAD')
    const working = committed.replace('head 6\n', 'work 6\n')
    write('src/git.ts', working)
    const before = {
      index: readFileSync(join(root, '.git/index')),
      head: readFileSync(join(root, '.git/HEAD')),
      logs: readdirSync(join(root, '.git/logs')),
      files: readdirSync(root),
      mtime: statSync(join(root, 'src/git.ts')).mtimeMs,
    }
    const result = await captureCodeGuide(
      guide([{ path: 'src/git.ts', fromLine: 5, toLine: 7, notes: [{ line: 6, title: 'Git', body: '说明' }] }]),
      project,
      [],
      signal(),
    )
    expect(result.steps[0].files[0].before).toMatchObject({ source: 'git' })
    expect(result.steps[0].files[0].before?.code).toContain('head 6')
    expect(result.steps[0].files[0].code).toContain('work 6')
    expect(result.steps[0].files[0].code).not.toContain('head 6')
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(root, '.git/index'))).toEqual(before.index)
    expect(readFileSync(join(root, '.git/HEAD'))).toEqual(before.head)
    expect(readdirSync(join(root, '.git/logs'))).toEqual(before.logs)
    expect(readdirSync(root)).toEqual(before.files)
    expect(statSync(join(root, 'src/git.ts')).mtimeMs).toBe(before.mtime)
  },
)
