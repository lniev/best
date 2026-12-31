import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AgentError } from '../../../../../src/main/agent/errors'
import { startTerminalServicesMcp } from '../../../../../src/main/terminal/services/mcp'
import type { ThreadTerminalInput, ThreadTerminalResult } from '@best/contracts'

async function connectClient(mcp: { url: string; token: string }) {
  const client = new Client({ name: 'terminal-services-mcp-spec', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } },
  })
  await client.connect(transport)
  return client
}

const contentText = (result: unknown) =>
  (result as { content?: { type?: string; text?: string }[] }).content
    ?.find((item) => item.type === 'text')
    ?.text ?? ''

const terminalInfo = (terminalId: string) => ({
  terminalId,
  title: '开发服务',
  active: true,
  cwd: '/tmp/project',
  command: 'npm run dev',
  state: 'running' as const,
  ports: [5173],
})

describe('terminal services MCP', () => {
  it('exposes dev_service and the two read-only terminal tools with strict task-local inputs', async () => {
    const controller = new AbortController()
    const terminalId = randomUUID()
    const devService = vi.fn(async () => ({ services: [] }))
    const query = vi.fn(async (input: ThreadTerminalInput): Promise<ThreadTerminalResult> =>
      input.op === 'list'
        ? { terminals: [terminalInfo(terminalId)] }
        : {
            terminal: terminalInfo(terminalId),
            output: 'READY',
            truncated: false,
          },
    )
    const server = await startTerminalServicesMcp(devService, controller.signal, query)
    let client: Client | undefined
    try {
      client = await connectClient(server.mcp)
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'dev_service',
        'list_terminals',
        'read_thread_terminal',
      ])

      const serviceResult = await client.callTool({ name: 'dev_service', arguments: { op: 'list' } })
      expect(serviceResult.isError).not.toBe(true)
      expect(JSON.parse(contentText(serviceResult))).toEqual({ services: [] })
      expect(devService).toHaveBeenCalledExactlyOnceWith({ op: 'list' })

      const listResult = await client.callTool({ name: 'list_terminals', arguments: {} })
      expect(listResult.isError).not.toBe(true)
      expect(JSON.parse(contentText(listResult))).toEqual({ terminals: [terminalInfo(terminalId)] })

      const defaultRead = await client.callTool({ name: 'read_thread_terminal', arguments: {} })
      expect(defaultRead.isError).not.toBe(true)
      expect(JSON.parse(contentText(defaultRead))).toMatchObject({
        terminal: { terminalId },
        output: 'READY',
        truncated: false,
      })

      const readResult = await client.callTool({
        name: 'read_thread_terminal',
        arguments: { terminalId, lines: 20 },
      })
      expect(readResult.isError).not.toBe(true)
      expect(JSON.parse(contentText(readResult))).toMatchObject({ terminal: { terminalId } })
      expect(query.mock.calls.map(([input]) => input)).toEqual([
        { op: 'list' },
        { op: 'read' },
        { op: 'read', terminalId, lines: 20 },
      ])
      for (const [input] of query.mock.calls) {
        expect(Object.keys(input).sort()).toEqual(
          input.op === 'list' ? ['op'] : input.terminalId ? ['lines', 'op', 'terminalId'] : ['op'],
        )
      }
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })

  it('keeps the read-only terminal tools available when service storage is unavailable', async () => {
    const controller = new AbortController()
    const terminalId = randomUUID()
    const query = vi.fn(async (): Promise<ThreadTerminalResult> => ({
      terminals: [terminalInfo(terminalId)],
    }))
    const server = await startTerminalServicesMcp(undefined, controller.signal, query)
    let client: Client | undefined
    try {
      client = await connectClient(server.mcp)
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual(['list_terminals', 'read_thread_terminal'])
      const result = await client.callTool({ name: 'list_terminals', arguments: {} })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(contentText(result))).toEqual({ terminals: [terminalInfo(terminalId)] })
      expect(query).toHaveBeenCalledExactlyOnceWith({ op: 'list' })
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })

  it('rejects project/session injection, extra fields and invalid terminal input before execution', async () => {
    const controller = new AbortController()
    const terminalId = randomUUID()
    const devService = vi.fn(async () => ({ services: [] }))
    const query = vi.fn(async (): Promise<ThreadTerminalResult> => ({
      terminals: [terminalInfo(terminalId)],
    }))
    const server = await startTerminalServicesMcp(devService, controller.signal, query)
    let client: Client | undefined
    try {
      client = await connectClient(server.mcp)
      const invalid = [
        { name: 'list_terminals', arguments: { projectId: randomUUID() } },
        { name: 'list_terminals', arguments: { conversationId: randomUUID() } },
        { name: 'list_terminals', arguments: { op: 'read' } },
        { name: 'list_terminals', arguments: { terminalId } },
        { name: 'read_thread_terminal', arguments: { projectId: randomUUID() } },
        { name: 'read_thread_terminal', arguments: { conversationId: randomUUID() } },
        {
          name: 'read_thread_terminal',
          arguments: { terminalId, lines: 10, projectId: randomUUID() },
        },
        { name: 'read_thread_terminal', arguments: { op: 'list' } },
        { name: 'read_thread_terminal', arguments: { terminalId: 'not-a-uuid' } },
        { name: 'read_thread_terminal', arguments: { lines: 0 } },
        { name: 'read_thread_terminal', arguments: { lines: 501 } },
        { name: 'dev_service', arguments: { op: 'list', projectId: randomUUID() } },
      ]
      for (const call of invalid) {
        const result = await client.callTool(call)
        expect(result.isError, JSON.stringify(call)).toBe(true)
      }
      expect(devService).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })

  it('sanitizes cross-scope errors instead of returning raw failures', async () => {
    const controller = new AbortController()
    const query = vi.fn(async (): Promise<ThreadTerminalResult> => {
      throw new AgentError('会话已移动或归档，终端不可读取')
    })
    const server = await startTerminalServicesMcp(undefined, controller.signal, query)
    let client: Client | undefined
    try {
      client = await connectClient(server.mcp)
      const result = await client.callTool({ name: 'read_thread_terminal', arguments: {} })
      expect(result.isError).toBe(true)
      expect(contentText(result)).toBe('会话已移动或归档，终端不可读取')
    } finally {
      await client?.close()
      server.dispose()
      controller.abort()
    }
  })
})
