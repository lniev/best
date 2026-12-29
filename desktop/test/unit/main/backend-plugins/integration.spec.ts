import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, expect, it, vi } from 'vitest'
import type { BackendPluginRequest, BackendGrant } from '@best/contracts'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { openPersistence } from '../../../../src/main/storage/persistence'
import { AgentManager } from '../../../../src/main/tasks/manager'

const temporary: string[] = []
const managers: AgentManager[] = []
const clients: Client[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {})
  for (const manager of managers.splice(0)) await manager.stop()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const FIXTURE_TEXT = 'fixture-body'
const ENTRY = `def lookup(args, ctx):\n    return args['title'] + '-' + open(ctx['projectRoot'] + '/fixture.txt').read()\n`
const MANIFEST = {
  schemaVersion: 1,
  id: 'lookup-plugin',
  name: 'Lookup',
  packageVersion: '1.0.0',
  backend: { runtime: 'python', entry: 'entry.py' },
  tools: [
    {
      name: 'lookup',
      description: 'Lookup a title',
      permissions: ['project.read'],
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    },
  ],
} as const

function fixture() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-plugins-'))
  temporary.push(profile)
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'best-p0-project-'))
  temporary.push(projectDir)
  const pluginDir = join(profile, 'plugin')
  mkdirSync(join(projectDir, '.git'))
  mkdirSync(pluginDir)
  writeFileSync(join(projectDir, 'fixture.txt'), FIXTURE_TEXT)
  writeFileSync(join(pluginDir, 'entry.py'), ENTRY)
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(MANIFEST))

  const run = vi.fn(async (turn: HostTurn) => {
    const mcp = turn.pluginToolsMcp
    expect(mcp).toBeDefined()
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    clients.push(client)
    const transport = new StreamableHTTPClientTransport(new URL(mcp!.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + mcp!.token } },
    })
    await client.connect(transport)
    const listed = await client.listTools()
    expect(listed.tools.map((tool) => tool.name)).toContain('plugin_tool')
    const listResult = await client.callTool({
      name: 'plugin_tool',
      arguments: { op: 'list' },
    })
    const listText = (listResult.content as { type: string; text?: string }[])[0]?.text ?? ''
    const directory = JSON.parse(listText) as {
      tools: { linkId: string; name: string }[]
    }
    const lookup = directory.tools.find((tool) => tool.name === 'lookup')
    expect(lookup).toBeDefined()
    const missingArgsResult = await client.callTool({
      name: 'plugin_tool',
      arguments: { op: 'call', linkId: lookup!.linkId },
    })
    expect(missingArgsResult.isError).toBe(true)
    expect(missingArgsResult.content).toEqual([
      { type: 'text', text: expect.stringContaining('缺少必填工具参数：title') },
    ])
    const callResult = await client.callTool({
      name: 'plugin_tool',
      arguments: { op: 'call', linkId: lookup!.linkId, args: { title: 'hello' } },
    })
    const callText = (callResult.content as { type: string; text?: string }[])[0]?.text ?? ''
    const output = JSON.parse(callText) as { output: string }
    expect(output.output).toBe('hello-' + FIXTURE_TEXT)
    expect(callText).not.toContain('undefined')
    turn.bind('thread-' + randomUUID())
    turn.emit('answer', output.output)
  })

  const engines = (['codex', 'kimi'] as const).map((id) => ({
    info: {
      id,
      name: id === 'codex' ? 'Codex' : 'Kimi',
      available: true,
      resume: true,
      models: [{ id: 'default', name: 'Default' }],
    },
    executable: '/fixture/' + id,
    run,
  }))

  function open() {
    const store = openPersistence(profile, 'https://api.example.test', 1)
    const manager = new AgentManager({
      userId: 1,
      valid: () => true,
      notify() {},
      choose: async () => projectDir,
      chooseBackendDirectory: async () => pluginDir,
      confirm: async () => true,
      engines,
      persistence: { store, state: store.load() },
    })
    managers.push(manager)
    const request = (input: BackendPluginRequest) => manager.manageBackendPlugin(input)
    const send = manager.request.bind(manager)
    const snapshot = async () => {
      return send({ op: 'snapshot' })
    }
    return { manager, request, send, snapshot }
  }

  return { open, run, projectDir, pluginDir }
}

async function installAndGrant(one: ReturnType<ReturnType<typeof fixture>['open']>) {
  const projectId = (await one.send({ op: 'pick' })).projects[0].id

  const preview = await one.request({ op: 'preview' })
  expect(preview.preview).toBeDefined()
  const ticket = preview.preview!.ticket
  const installed = await one.request({ op: 'install', ticket })
  const plugin = installed.plugins.find((p) => p.manifest.id === 'lookup-plugin')
  expect(plugin).toBeDefined()
  const digest = plugin!.digest
  await one.request({ op: 'enable', id: 'lookup-plugin', digest, enabled: true })
  const grant: BackendGrant = {
    projectId,
    tools: ['lookup'],
    permissions: ['project.read' as const],
  }
  await one.request({
    op: 'grant',
    id: 'lookup-plugin',
    digest,
    grant,
    expected: null,
  })
  return { projectId, digest, ticket }
}

it.runIf(process.platform === 'darwin')(
  'installs, grants, runs plugin tools across restart, and revokes on disable',
  async () => {
    const { open, run } = fixture()
    const one = open()
    const { projectId, digest, ticket } = await installAndGrant(one)

    const start = (agentId: 'codex' | 'kimi') => ({
      op: 'start' as const,
      agentId,
      taskId: randomUUID(),
      projectId,
      modelId: 'default',
      prompt: 'test',
    })

    await one.send(start('codex'))
    await vi.waitFor(async () => expect((await one.snapshot()).tasks.at(-1)?.status).toBe('completed'), {
      timeout: 5000,
    })
    const first = await one.snapshot()
    expect(first.tasks[0].status).toBe('completed')
    expect(first.tasks[0].events.at(-1)?.text).toBe('hello-' + FIXTURE_TEXT)
    expect(JSON.stringify(first)).not.toContain(ENTRY)
    expect(JSON.stringify(first)).not.toContain(ticket)

    await one.manager.stop()
    const two = open()
    const reopened = await two.request({ op: 'list' })
    expect(reopened.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.enabled).toBe(true)
    expect(reopened.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.grants).toHaveLength(1)

    await two.send(start('kimi'))
    await vi.waitFor(async () => expect((await two.snapshot()).tasks.at(-1)?.status).toBe('completed'), {
      timeout: 5000,
    })
    const second = await two.snapshot()
    expect(second.tasks).toHaveLength(2)
    expect(second.tasks[1].status).toBe('completed')
    expect(second.tasks[1].events.at(-1)?.text).toBe('hello-' + FIXTURE_TEXT)
    expect(run).toHaveBeenCalledTimes(2)

    await two.request({ op: 'enable', id: 'lookup-plugin', digest, enabled: false })
    const disabled = await two.request({ op: 'list' })
    expect(disabled.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.enabled).toBe(false)
    await two.manager.stop()

    const three = open()
    const afterRestart = await three.request({ op: 'list' })
    expect(afterRestart.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.enabled).toBe(false)
    expect(afterRestart.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.grants).toHaveLength(0)
  },
)

it.runIf(process.platform === 'darwin')(
  'revokes a project grant and keeps it revoked across restart without running agents',
  async () => {
    const { open, run } = fixture()
    const one = open()
    const { projectId } = await installAndGrant(one)
    await one.send({ op: 'revoke', projectId })
    const revoked = await one.request({ op: 'list' })
    expect(revoked.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.grants).toEqual([])
    await one.manager.stop()

    const two = open()
    const reopened = await two.request({ op: 'list' })
    expect(reopened.plugins.find((p) => p.manifest.id === 'lookup-plugin')?.grants).toEqual([])
    expect(run).not.toHaveBeenCalled()
  },
)
