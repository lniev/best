import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startPluginToolsMcp } from '../../../../src/main/plugins/agent-tools'

const id = 'a'.repeat(64)

async function connectClient(mcp: { url: string; token: string }) {
  const client = new Client({ name: 'global-skill-spec', version: '0.0.0' })
  const requestInit = { headers: { Authorization: `Bearer ${mcp.token}` } }
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit })
  await client.connect(transport)
  return client
}

describe('global_skill 技能代理', () => {
  it('scopes fallback instructions to one MCP initialization without changing tool content', async () => {
    const signal = new AbortController().signal
    const execute = async () => 'skill data'
    const first = await startPluginToolsMcp(undefined, signal, execute)
    const second = await startPluginToolsMcp(undefined, signal, execute)
    const clients: Client[] = []
    try {
      first.mcp.setInstructions?.('host instructions')
      clients.push(await connectClient(first.mcp), await connectClient(second.mcp))
      expect(clients[0].getInstructions()).toBe('host instructions')
      expect(clients[1].getInstructions()).toBeUndefined()
      expect(JSON.stringify(await clients[0].listTools())).not.toContain('host instructions')
      expect(JSON.stringify(first.mcp)).not.toContain('host instructions')
    } finally {
      await Promise.all(clients.map((client) => client.close()))
      first.dispose()
      second.dispose()
    }
  })

  it('仅技能代理时只暴露 global_skill、精确回传参数并拒绝非法入参', async () => {
    const controller = new AbortController()
    const skill = vi.fn(async (input: unknown) => JSON.stringify(input))
    const server = await startPluginToolsMcp(undefined, controller.signal, skill)
    let client: Client | undefined
    try {
      expect(server.mcp.globalSkills).toBe(true)
      expect(server.mcp.pluginTools).toBe(false)
      client = await connectClient(server.mcp)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name)).toEqual(['global_skill'])

      const calls = [{ op: 'list' }, { op: 'read', id }, { op: 'reference', id, path: 'references/basic.md' }]
      for (const args of calls) {
        const result = await client.callTool({ name: 'global_skill', arguments: args })
        expect(result.isError).not.toBe(true)
        expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(args) }])
      }
      expect(skill.mock.calls.map(([input]) => input)).toEqual(calls)

      const before = skill.mock.calls.length
      const invalid = [{ op: 'read' }, { op: 'list', extra: 'x' }, { op: 'read', id: 'A'.repeat(64) }]
      for (const args of invalid) {
        const result = await client.callTool({ name: 'global_skill', arguments: args })
        expect(result.isError).toBe(true)
      }
      expect(skill.mock.calls.length).toBe(before)
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })

  it('技能与插件同时代理时按工具名路由到各自回调', async () => {
    const controller = new AbortController()
    const skill = vi.fn(async (input: unknown) => JSON.stringify(input))
    const plugin = vi.fn(async (input: unknown) => JSON.stringify(input))
    const server = await startPluginToolsMcp(plugin, controller.signal, skill)
    let client: Client | undefined
    try {
      client = await connectClient(server.mcp)
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual(['global_skill', 'plugin_tool'])

      const input = { op: 'list' }
      const r1 = await client.callTool({ name: 'global_skill', arguments: input })
      const r2 = await client.callTool({ name: 'plugin_tool', arguments: input })
      expect(r1.content).toEqual([{ type: 'text', text: JSON.stringify(input) }])
      expect(r2.content).toEqual([{ type: 'text', text: JSON.stringify(input) }])
      expect(skill.mock.calls[0]?.[0]).toEqual(input)
      expect(plugin.mock.calls[0]?.[0]).toEqual(input)
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })
})
