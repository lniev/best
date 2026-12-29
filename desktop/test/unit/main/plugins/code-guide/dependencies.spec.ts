import { describe, expect, it } from 'vitest'
import type { CodeGuide } from '@best/contracts'
import { analyzeDependencies } from '../../../../../src/main/plugins/code-guide/dependencies'

type Steps = CodeGuide['steps']
type Sources = NonNullable<CodeGuide['analysis']>['sources']
type Reads = ReadonlyMap<
  string,
  { text: string; prior?: { text: string; source: 'turn' | 'git' } | null }
>

const signal = () => new AbortController().signal
const encode = (s: string) => [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')

const file = (path: string, code: string, startLine = 1): Steps[number]['files'][number] => ({
  path,
  startLine,
  code,
  notes: [],
})

const step = (files: Steps[number]['files'], title = '步骤'): Steps[number] => ({
  title,
  summary: '说明',
  files,
})

describe('analyzeDependencies', () => {
  it('识别 import/export/动态 import/require 并忽略注释、字符串、成员调用与表达式', async () => {
    const code = [
      "// import a from './comment-a'",
      "/* require('./comment-b') */",
      "import type { T } from './types'",
      "import { x } from './x'",
      "import './side-effect'",
      "import { a } from './src-a?token=SECRET_QUERY#frag'",
      "export * from './exported'",
      "const lazy = import('./lazy.js')",
      "const req = require('./required.cjs')",
      'const s = "import y from \'./in-string\' require(\'./in-string-req\')"',
      "const t = `require('./in-template')`",
      "obj.require('./member')",
      "const dyn = './dyn'",
      'const bad = import(`./${dyn}`)',
      'const bad2 = require(name)',
      "const bad3 = require('./' + dyn)",
    ].join('\r\n')
    const out: Sources = await analyzeDependencies(
      [step([file('src/a.ts', code, 10)]), step([file('src/a.ts', "require('./dup')")])],
      new Map([['src/a.ts', { text: '\n'.repeat(9) + code }]]),
      signal(),
    )

    expect(out).toHaveLength(1)
    expect(out[0].step).toBe(1)
    expect(out[0].file).toBe(1)
    expect(out[0].imports.map((i) => [i.target, i.kind, i.line])).toEqual([
      ['./types', 'type', 12],
      ['./x', 'import', 13],
      ['./side-effect', 'import', 14],
      ['./src-a', 'import', 15],
      ['./exported', 'export', 16],
      ['./lazy.js', 'dynamic', 17],
      ['./required.cjs', 'require', 18],
    ])
  })

  it('清除 query/hash，拒绝 URL、绝对路径和 shell 内容，不泄露秘密', async () => {
    const code = [
      "import a from './ok?token=TOPSECRET#hash'",
      "import b from 'https://evil.example/x.js'",
      "import c from 'data:text/javascript,alert(1)'",
      `import d from '${encode('/etc/passwd')}'`,
      "import e from '$(rm -rf /)'",
      "import f from './x;rm -rf ~'",
      "import g from './y && echo hi'",
      "import h from '/usr/bin/node'",
      "import i from 'C:\\\\Windows\\\\system32'",
      "import j from '~/secret'",
      "import k from 'http://a.b/c'",
      "import l from './x;curl http://evil'",
      "const fn = () => { require('../../lib/deep.js') }",
      "import scoped from '@scope/pkg/dir/sub'",
      "import fs from 'node:fs/promises'",
    ].join('\n')
    const out: Sources = await analyzeDependencies(
      [step([file('src/b.ts', code)])],
      new Map([['src/b.ts', { text: code }]]),
      signal(),
    )
    const targets = out[0].imports.map((i) => i.target)
    expect(targets).toContain('./ok')
    expect(targets).toContain('../../lib/deep.js')
    expect(targets).toContain('@scope/pkg/dir/sub')
    expect(targets).toContain('node:fs/promises')
    expect(targets.some((t) => t.includes('x;curl'))).toBe(false)
    expect(targets.some((t) => /^(https?:|data:)/.test(t))).toBe(false)
    expect(targets.some((t) => t.startsWith('/') || t.startsWith('~'))).toBe(false)
    const json = JSON.stringify(out)
    expect(json).not.toContain('TOPSECRET')
    expect(json).not.toContain('rm -rf')
    expect(json).not.toContain('echo hi')
    expect(json).not.toContain('evil.example')
  })

  it('识别普通函数调用、导出函数与无插值模板中的调用，拒绝 obj.require，保留 query 去除', async () => {
    const code = [
      "function a() { require('./fn-req') }",
      "export function b() { return import('./exported-dyn') }",
      "const c = require(`./template-req`)",
      "const d = import(`./template-dyn?token=SECRET#frag`)",
      "obj.require('./member-call')",
    ].join('\n')
    const out: Sources = await analyzeDependencies(
      [step([file('src/c.ts', code)])],
      new Map([['src/c.ts', { text: code }]]),
      signal(),
    )
    expect(out[0].imports.map((i) => i.target)).toEqual([
      './fn-req',
      './exported-dyn',
      './template-req',
      './template-dyn',
    ])
  })

  it('无 prior 不生成 before，空 prior 仍生成基线，旧版 import 可读来源，重复 path 只分析一次', async () => {
    const text = "import a from './current'\n"
    const priorText = "import b from './old'\n"
    const map: Reads = new Map([
      ['src/one.ts', { text }],
      ['src/two.ts', { text, prior: { text: '', source: 'turn' } }],
      ['src/three.ts', { text, prior: { text: priorText, source: 'git' } }],
    ])
    const out: Sources = await analyzeDependencies(
      [step([file('src/one.ts', text), file('src/two.ts', text), file('src/three.ts', text)])],
      map,
      signal(),
    )

    expect(out[0].before).toBeUndefined()
    expect(out[1].before).toEqual({ source: 'turn', imports: [] })
    expect(out[0].partial).toBeFalsy()
    expect(out[2].partial).toBeFalsy()
    const three = out[2]
    expect(three.before?.source).toBe('git')
    expect(three.before?.imports.map((i) => i.target)).toEqual(['./old'])
    expect(three.before?.imports[0].line).toBe(1)

    const again: Sources = await analyzeDependencies(
      [step([file('src/one.ts', text), file('src/one.ts', text)])],
      map,
      signal(),
    )
    expect(again).toHaveLength(1)
  })

  it('语法错误、超长源文件和超过 40 个 import 时 partial 截断，取消信号拒绝', async () => {
    const broken = "import a from './a'\nconst x = (\nimport b from './b'\n"
    const long = `import a from './a'\n${'// pad\n'.repeat(50000)}`
    const many = Array.from({ length: 60 }, (_, i) => `import m${i} from './m${i}'`).join('\n')
    const map: Reads = new Map([
      ['src/broken.ts', { text: broken }],
      ['src/long.ts', { text: long }],
      ['src/many.ts', { text: many }],
    ])
    const out: Sources = await analyzeDependencies(
      [step([file('src/broken.ts', broken), file('src/long.ts', long), file('src/many.ts', many)])],
      map,
      signal(),
    )
    expect(out[0].partial).toBe(true)
    expect(out[1].partial).toBe(true)
    expect(out[2].imports.length).toBe(40)
    expect(out[2].partial).toBe(true)

    const controller = new AbortController()
    controller.abort()
    await expect(
      analyzeDependencies(
        [step([file('src/a.ts', "import a from './a'")])],
        new Map(),
        controller.signal,
      ),
    ).rejects.toThrow()
  })

  it('四步共 20 个大文件在 JSON 预算溢出时保留全部索引、首个文件 40 条且最后一项目标 partial', async () => {
    const target = (fileIndex: number, i: number) => `./${'d'.repeat(175)}/${fileIndex}-${i}`
    const steps: Steps = []
    const map = new Map<string, { text: string }>()
    for (let stepIndex = 0; stepIndex < 4; stepIndex++) {
      const files = Array.from({ length: 5 }, (_, offset) => {
        const fileIndex = stepIndex * 5 + offset
        const path = `src/step-${stepIndex + 1}-${offset}.ts`
        const code = Array.from({ length: 40 }, (_, i) => `import m${i} from '${target(fileIndex, i)}'`).join('\n')
        map.set(path, { text: code })
        return file(path, code)
      })
      steps.push(step(files, `步骤${stepIndex + 1}`))
    }
    const out: Sources = await analyzeDependencies(steps, map, signal())

    expect(out).toHaveLength(20)
    expect(out.map((source) => [source.step, source.file])).toEqual(
      Array.from({ length: 20 }, (_, index) => [Math.floor(index / 5) + 1, (index % 5) + 1]),
    )
    expect(out[0].imports).toHaveLength(40)
    expect(out[0].imports.every((i) => i.target.length >= 170 && i.target.length <= 200)).toBe(true)
    expect(out[19].partial).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(24 * 1024)
  })

  it('导入解析边界仅识别 export type 命名、命名空间、内联 type 与带注释 require，拒绝动态拼接', async () => {
    const code = [
      "export type { X } from './x'",
      "import * as Foo from './foo'",
      "import { type Bar } from './bar'",
      "require(/*comment*/'./ok')",
      "import(name) && import('./' + name)",
    ].join('\n')
    const out: Sources = await analyzeDependencies(
      [step([file('src/edge.ts', code)])],
      new Map([['src/edge.ts', { text: code }]]),
      signal(),
    )
    expect(out[0].imports.map((i) => [i.target, i.kind])).toEqual([
      ['./x', 'type'],
      ['./foo', 'import'],
      ['./bar', 'type'],
      ['./ok', 'require'],
    ])
  })
})
