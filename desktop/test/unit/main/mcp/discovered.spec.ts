import { describe, it, expect, vi } from 'vitest'

const state = vi.hoisted(() => ({ connects: 0, closes: 0 }))

vi.mock('../../../../src/main/mcp/discovery', () => ({
  scanMcpConfigs: async () => ({
    entries: [
      {
        id: 'a'.repeat(64),
        name: 'probe',
        sources: ['fixture'],
        transport: 'stdio',
        launch: { type: 'stdio', command: 'qa', args: [], env: {} },
        excluded: ['hidden'],
      },
    ],
    warnings: [],
  }),
}))

vi.mock('../../../../src/main/mcp/discovered-client', () => ({
  connectDiscoveredMcp: async () => {
    const n = ++state.connects
    return {
      tools: [
        { name: 'echo', inputSchema: { type: 'object' } },
        { name: 'hidden', inputSchema: { type: 'object' } },
      ],
      startupMs: 1,
      call: async () => 'ok',
      close: async () => {
        state.closes += 1
      },
      id: n,
    }
  },
}))

vi.mock('@best/mcp-client', () => ({
  createMcpTokenEstimator: () => ({
    estimate: async (tools: readonly unknown[]) => tools.length * 42,
    clear: () => undefined,
  }),
}))

import { createDiscoveredMcp } from '../../../../src/main/mcp/discovered'

describe('discovered clearCache', () => {
  it('clears tools and links, keeps enabled, does not start or forward to plugins', async () => {
    const id = 'a'.repeat(64)
    const save = vi.fn()
    const pluginInputs: unknown[] = []
    const confirm = vi.fn(async () => true)
    const signal = new AbortController().signal
    const mcp = createDiscoveredMcp({
      secret: 'secret',
      enabled: [id],
      save,
      valid: () => true,
      plugins: async (input) => {
        if (input.op !== 'list') pluginInputs.push(input)
        return '{"tools":[]}'
      },
    })
    try {
      const listed = JSON.parse(await mcp.execute({ op: 'list' }, signal)) as { tools: Array<{ linkId: string; name: string }> }
      expect(listed.tools).toHaveLength(1)
      expect(listed.tools[0].name).toBe('echo')
      const linkId = listed.tools[0].linkId
      expect(state.connects).toBe(1)
      expect(confirm).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()

      const before = await mcp.manage({ op: 'list' }, confirm)
      expect(before.servers[0].toolTokens).toBe(42)
      expect(before.servers[0].status).toBe('ready')

      await mcp.manage({ op: 'clearCache' }, confirm)
      expect(state.closes).toBe(1)
      expect(save).not.toHaveBeenCalled()
      expect(state.connects).toBe(1)

      const after = await mcp.manage({ op: 'list' }, confirm)
      expect(after.servers[0].status).toBe('idle')
      expect(after.servers[0].enabled).toBe(true)
      expect(after.servers[0].toolTokens).toBeUndefined()
      expect(state.connects).toBe(1)

      await expect(mcp.execute({ op: 'call', linkId, args: {} }, signal)).rejects.toThrow()
      expect(pluginInputs).toEqual([])

      const relisted = JSON.parse(await mcp.execute({ op: 'list' }, signal)) as { tools: Array<{ linkId: string }> }
      expect(state.connects).toBe(2)
      expect(relisted.tools).toHaveLength(1)
      expect(relisted.tools[0].linkId).not.toBe(linkId)
      expect(confirm).not.toHaveBeenCalled()
    } finally {
      await mcp.stop()
    }
  })
})
