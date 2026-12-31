import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { adapters } from '../../../../src/main/agent/registry'

const posix = it.runIf(process.platform !== 'win32')
const temporary: string[] = []
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(claudeModels: unknown[] = [
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'blocked', disabled: true },
]) {
  const root = mkdtempSync(join(tmpdir(), 'best-inventory-'))
  temporary.push(root)
  const paths = {
    codex: join(root, 'codex'),
    claude: join(root, 'claude'),
    gemini: join(root, 'missing'),
    acp: join(root, 'custom'),
  }
  for (const file of [paths.codex, paths.claude, paths.acp]) {
    writeFileSync(
      file,
      `#!/usr/bin/env node
      const {appendFileSync} = require('node:fs')
      const args = process.argv.slice(2)
      const name = require('node:path').basename(__filename)
      appendFileSync(__filename + '.log', JSON.stringify(args) + '\\n')
      if (args[0] === '--version') {
        console.log(name === 'codex' ? 'codex-cli 0.150.1' : '2.0.20 (Claude Code)')
      } else if (args.join(' ') === 'login status') {
        console.error('Logged in using ChatGPT private-identity')
      } else if (args.join(' ') === 'auth status --json') {
        console.log(JSON.stringify({loggedIn:false, email:'private-identity'}))
        process.exitCode = 1
      } else if (name === 'claude' && args[0] === '-p') {
        const input = require('node:fs').readFileSync(0,'utf8')
        const request = JSON.parse(input)
        if (!args.includes('--strict-mcp-config') || request.type !== 'control_request'
          || args[args.indexOf('--setting-sources')+1] !== 'user'
          || !JSON.parse(args[args.indexOf('--settings')+1]).disableAllHooks
          || request.request.subtype !== 'list_models') process.exit(1)
        console.log(JSON.stringify({type:'control_response',response:{
          subtype:'success',request_id:request.request_id,response:{models:${JSON.stringify(claudeModels)}}
        }}))
      } else if (name === 'codex' && args.join(' ') === 'app-server') {
        require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
          const {id,method,params} = JSON.parse(line)
          if(method === 'initialized') return
          if(method === 'initialize') return console.log(JSON.stringify({id,result:{}}))
          if(method !== 'model/list' || params.includeHidden !== false) process.exit(1)
          const result = params.cursor === 'second'
            ? {data:[{id:'m1'}, {model:'m2',displayName:'Second'}]}
            : {data:[{id:'m1'}, {id:'blocked',hidden:true}],nextCursor:'second'}
          console.log(JSON.stringify({id,result}))
        })
      } else process.exit(1)
    `,
      { mode: 0o700 },
    )
  }
  const engines = adapters(paths)
  const get = (id: string) => engines.find((engine) => engine.info.id === id)!
  return { root, paths, engines, get }
}

posix('keeps Claude Code picker order, provider labels and exact CC Switch routes including the native default', async () => {
  const routes = [
    { id: 'ccs-claude-moda--kimi-k3.1-pro[1m]', name: 'kimi-k3.1-pro（moda）' },
    { id: 'ccs-claude-moda--kimi-k2.6', name: 'kimi-k2.6（moda）' },
    { id: 'ccs-claude-moda--glm-5.3-flash[1m]', name: 'glm-5.3-flash（moda）' },
    { id: 'ccs-claude-moda--deepseek-v4-flash[1m]', name: 'deepseek-v4-flash（moda）' },
    { id: 'ccs-claude-ds--deepseek-flash[1m]', name: 'deepseek-flash（ds）' },
  ]
  const last = routes.at(-1)!
  const { root, get } = fixture([
    { value: 'default', resolvedModel: last.id, displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['high'] },
    ...routes.map(({ id, name }) => ({ value: id, resolvedModel: id, displayName: name })),
    { value: last.id, displayName: 'duplicate' },
    { value: 'bad[1m]extra' },
  ])
  expect(await get('claude').models!(root, AbortSignal.timeout(4000))).toEqual([
    ...routes.slice(0, -1),
    { ...last, isDefault: true, efforts: ['high'] },
  ])
})

posix(
  'lists missing presets without execution and probes only fixed CLI arguments without exposing identity',
  async () => {
    const { paths, engines, get } = fixture()
    expect(engines.map((a) => a.info.id)).toEqual([
      'codex',
      'claude',
      'gemini',
      'qwen',
      'kimi',
      'kiro',
      'dsh',
      'acp',
    ])
    expect(get('gemini').info).toMatchObject({ available: false, customPath: true })
    expect(get('acp').probe).toBeUndefined()
    for (const file of Object.values(paths)) expect(existsSync(file + '.log')).toBe(false)
    const signal = new AbortController().signal
    for (const id of ['codex', 'claude'] as const) {
      const agent = get(id)
      const report = await agent.probe!(signal)
      expect(report.login).toBe(id === 'codex' ? 'signed-in' : 'signed-out')
      expect(report.version).toBe(id === 'codex' ? '0.150.1' : '2.0.20')
      expect(JSON.stringify(report)).not.toContain('private-identity')
      expect(agent.info.pathLabel).not.toContain('/')
      const log = paths[id] + '.log'
      const calls = readFileSync(log, 'utf8')
      expect(
        calls
          .trim()
          .split('\n')
          .map((s) => JSON.parse(s)),
      ).toEqual([['--version'], id === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json']])
      writeFileSync(paths[id], '#!/usr/bin/env node\nthrow Error("replaced")')
      expect((await agent.probe!(signal)).login).toBe('unknown')
      expect(readFileSync(log, 'utf8')).toBe(calls)
    }
  },
)

posix(
  'uses only model-list controls, paginates Codex and omits unavailable or duplicate models',
  async () => {
    const { root, get } = fixture()
    const signal = AbortSignal.timeout(4000)
    expect(await get('codex').models!(root, signal)).toEqual([
      { id: 'm1', name: 'm1' },
      { id: 'm2', name: 'Second' },
    ])
    expect(await get('claude').models!(root, signal)).toEqual([{ id: 'sonnet', name: 'Sonnet' }])
  },
)
