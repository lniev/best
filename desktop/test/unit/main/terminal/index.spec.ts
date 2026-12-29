import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { executeTool, localToolsAvailable, openProject, type ToolContext } from '../../../../src/main/projects'

const local = it.runIf(localToolsAvailable)
const cleanups = new Set<string>()
afterEach(() => {
  for (const root of cleanups) rmSync(root, { recursive: true, force: true })
  cleanups.clear()
})

async function setup(script = 'node test.cjs') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-shell-'))
  cleanups.add(root)
  const dir = join(root, 'app (a)')
  mkdirSync(dir)
  const manifest = (test: string) => writeFileSync(join(dir, 'package.json'), JSON.stringify({
    scripts: { pretest: 'exit 8', test, posttest: 'exit 9' },
  }))
  manifest(script)
  const project = await openProject(dir)
  const approve = vi.fn<ToolContext['approve']>(async () => true)
  const controller = new AbortController()
  const output = vi.fn<ToolContext['output']>()
  const ctx = { approve, signal: controller.signal, output, changed: vi.fn() }
  const run = () => executeTool(project, { kind: 'run', script: 'test' }, ctx)
  return { project, dir, root, ctx, controller, approve, manifest, run, output }
}

local('runs the approved script against an isolated node_modules with actual npm package resolution', async () => {
  const { dir, run, approve } = await setup('node --test test.cjs')
  const modules = join(dir, 'node_modules')
  const library = dirname(createRequire(import.meta.url).resolve('diff/package.json'))
  cpSync(library, join(modules, '.pnpm/diff/node_modules/diff'), { recursive: true })
  symlinkSync('.pnpm/diff/node_modules/diff', join(modules, 'diff'))
  writeFileSync(join(dir, 'test.cjs'), [
    "const {test} = require('node:test')",
    "const assert = require('node:assert/strict')",
    "const {diffLines} = require('diff')",
    "test('local dependency', () => assert.equal(diffLines('a', 'b')[0].removed, true))",
  ].join('\n'))
  expect(await run()).toMatch(/local dependency[\s\S]*退出码 0/)
  expect(approve.mock.calls[0][1]).toContain('node --test test.cjs')
})

local('supports project-local script shims and a regular npm node_modules directory', async () => {
  const { dir, run } = await setup('best-check')
  const modules = join(dir, 'node_modules')
  const library = dirname(createRequire(import.meta.url).resolve('diff/package.json'))
  cpSync(library, join(modules, 'diff'), { recursive: true })
  mkdirSync(join(modules, '.bin'))
  writeFileSync(join(modules, '.bin/best-check'), '#!/bin/sh\nexec node check.cjs\n', {mode: 0o755})
  writeFileSync(join(dir, 'check.cjs'), "console.log(require('diff').diffLines('a','b')[0].removed)")
  expect(await run()).toMatch(/true[\s\S]*退出码 0/)
})

local('blocks project writes, credential and sibling reads, links, network and inherited environment', async () => {
  const { root, dir, run } = await setup()
  writeFileSync(join(dir, '.env'), 'fixture')
  writeFileSync(join(root, 'external'), 'fixture')
  symlinkSync(join(root, 'external'), join(dir, 'linked'))
  writeFileSync(join(dir, 'test.cjs'), [
    "const fs = require('node:fs')",
    "const assert = require('node:assert/strict')",
    "for(const file of ['.env', '../external','linked']) assert.throws(() => fs.readFileSync(file), {code:'EPERM'})",
    "assert.throws(() => fs.writeFileSync('created','x'),{code:'EPERM'})",
    "assert.equal(process.env.USER,undefined)",
    "fs.writeFileSync(process.env.TMPDIR+'/scratch','x')",
    "const server = require('node:net').createServer()",
    "server.on('error', e => {assert.equal(e.code,'EPERM');console.log('isolation-ok')})",
    "server.listen(0,'127.0.0.1',() => {server.close();process.exitCode=2})",
  ].join('\n'))
  expect(await run()).toContain('isolation-ok')
  expect(existsSync(join(dir, 'created'))).toBe(false)
})

local('refuses stale scripts, rejected approvals and arbitrary script names before spawn', async () => {
  const { ctx, project, run, manifest, approve, output } = await setup('echo hello')
  approve.mockResolvedValueOnce(false)
  await expect(run()).rejects.toThrow('未批准')
  approve.mockImplementationOnce(async () => {
    manifest('echo changed')
    return true
  })
  await expect(run()).rejects.toThrow('更改')
  await expect(executeTool(project, { kind: 'run', script: 'test;echo extra' as 'test' }, ctx)).rejects.toThrow()
  expect(output).not.toHaveBeenCalled()
})

local('bounds streaming output and reports a nonzero exit code as failure', async () => {
  const { dir, run, output } = await setup()
  writeFileSync(join(dir, 'test.cjs'), "process.stdout.write('x'.repeat(20000)); process.exitCode = 7")
  await expect(run()).rejects.toThrow('退出码 7')
  const log = output.mock.calls.flat().join('')
  expect(log.length).toBeLessThan(8400)
  expect(log).toMatch(/已截断[\s\S]*退出码 7/)
})

local('cancels a running process group and verifies that its child stopped', async () => {
  const { run, controller, output } = await setup('sleep 30 & echo $!; wait')
  let child = 0
  output.mockImplementation(value => {
    if (/^[0-9]+$/.test(value.trim())) {
      child = Number(value.trim())
      controller.abort()
    }
  })
  await expect(run()).rejects.toThrow('停止')
  expect(child).toBeGreaterThan(0)
  expect(() => process.kill(child, 0)).toThrow()
})

local('rejects read-only and allows approved workspace writes and loopback TCP', async () => {
  const { root, dir, ctx, project, approve } = await setup()
  writeFileSync(join(root, 'external'), 'fixture')
  symlinkSync(join(root, 'external'), join(dir, 'linked'))
  writeFileSync(join(dir, '.env'), 'fixture')
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git/config'), 'fixture')
  writeFileSync(join(dir, 'test.cjs'), [
    "const fs = require('node:fs')",
    "const net = require('node:net')",
    "const assert = require('node:assert/strict')",
    "fs.writeFileSync('created.txt', 'written')",
    "assert.equal(fs.readFileSync('created.txt', 'utf8'), 'written')",
    "for(const file of ['.env', '.git/config', '../external', 'linked']) assert.throws(() => fs.readFileSync(file), {code:'EPERM'})",
    "for(const file of ['.env', '.git/config', '../external', 'linked']) assert.throws(() => fs.writeFileSync(file, 'x'), {code:'EPERM'})",
    "const server = net.createServer(socket => socket.pipe(socket))",
    "server.listen(0, '127.0.0.1', () => {",
    "  const { port } = server.address()",
    "  const client = net.connect({ port, host: '127.0.0.1' }, () => client.write('ping'))",
    "  let seen = ''",
    "  client.on('data', chunk => {",
    "    seen += chunk",
    "    if (seen === 'ping') { client.end(); server.close() }",
    "  })",
    "  client.on('end', () => { assert.equal(seen, 'ping'); console.log('workspace-ok') })",
    "})",
  ].join('\n'))
  await expect(executeTool(project, { kind: 'run', script: 'test' }, { ...ctx, permission: 'read-only' })).rejects.toThrow('只读模式不允许运行脚本')
  expect(approve).not.toHaveBeenCalled()
  const approveScript = vi.fn<NonNullable<ToolContext['approveScript']>>(async () => 'local')
  const result = await executeTool(project, { kind: 'run', script: 'test' }, { ...ctx, approveScript, permission: 'workspace-write' })
  expect(result).toContain('workspace-ok')
  expect(approveScript).toHaveBeenCalledTimes(1)
  expect(existsSync(join(dir, 'created.txt'))).toBe(true)
})

local('denies workspace-write execution and allows approved full-access without BEST_ sentinels', async () => {
  const { root, dir, project, ctx, approve } = await setup()
  const outside = join(root, 'parent-scratch')
  vi.stubEnv('BEST_PROMPT_SENTINEL', 'do-not-inherit')
  try {
    writeFileSync(join(dir, 'test.cjs'), "require('node:fs').writeFileSync('denied-marker', 'ran')")
    const approveScript = vi.fn<NonNullable<ToolContext['approveScript']>>(async () => 'deny')
    await expect(executeTool(
      project,
      { kind: 'run', script: 'test' },
      { ...ctx, approveScript, permission: 'workspace-write' },
    )).rejects.toThrow('未批准')
    expect(approveScript).toHaveBeenCalledTimes(1)
    expect(existsSync(join(dir, 'denied-marker'))).toBe(false)

    writeFileSync(join(dir, 'test.cjs'), [
      "const assert = require('node:assert/strict')",
      "assert.equal(Object.keys(process.env).filter(key => key.startsWith('BEST_')).length, 0)",
      "require('node:fs').writeFileSync(" + JSON.stringify(outside) + ", 'outside')",
      "console.log('full-ok')",
    ].join('\n'))
    const result = await executeTool(
      project,
      { kind: 'run', script: 'test' },
      { ...ctx, approveScript, permission: 'full-access' },
    )
    expect(result).toContain('full-ok')
    expect(approveScript).toHaveBeenCalledTimes(1)
    expect(approve).toHaveBeenCalledTimes(1)
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(join(dir, 'denied-marker'))).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})
