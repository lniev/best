import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startPluginToolsMcp } from '../../../../src/main/plugins/agent-tools'
import type { CodeGuideInput } from '@best/contracts'

describe('agent-tools MCP', () => {
  it('plugin_tool 仅为省略 args 的 call 补空对象，保留操作和参数校验', async () => {
    const controller = new AbortController()
    const execute = vi.fn(async (input: unknown) => JSON.stringify(input))
    const server = await startPluginToolsMcp(execute, controller.signal)
    const client = new Client({ name: 'agent-tools-test', version: '1.0.0' })
    try {
      const transport = new StreamableHTTPClientTransport(new URL(server.mcp.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + server.mcp.token } },
      })
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name)).toContain('plugin_tool')
      const listInput = { op: 'list' }
      const listResult = await client.callTool({ name: 'plugin_tool', arguments: listInput })
      expect(listResult.isError).toBeFalsy()
      expect(listResult.content).toEqual([{ type: 'text', text: JSON.stringify(listInput) }])
      const linkId = randomUUID()
      const callInput = { op: 'call', linkId, args: { value: 'test' } }
      const callResult = await client.callTool({ name: 'plugin_tool', arguments: callInput })
      expect(callResult.isError).toBeFalsy()
      expect(callResult.content).toEqual([{ type: 'text', text: JSON.stringify(callInput) }])
      expect(execute).toHaveBeenCalledTimes(2)
      for (const args of [undefined, {}]) {
        const result = await client.callTool({
          name: 'plugin_tool',
          arguments: { op: 'call', linkId, ...(args === undefined ? {} : { args }) },
        })
        expect(result.isError).toBeFalsy()
        expect(execute).toHaveBeenLastCalledWith({ op: 'call', linkId, args: {} })
      }
      for (const invalid of [
        { op: 'call' },
        { op: 'list', args: {} },
        { op: 'call', linkId, args: null },
        { op: 'call', linkId, args: [] },
      ]) {
        const result = await client.callTool({ name: 'plugin_tool', arguments: invalid })
        expect(result.isError).toBe(true)
      }
      expect(execute).toHaveBeenCalledTimes(4)
    } finally {
      await client.close()
      server.dispose()
      controller.abort()
    }
  })
})

it('只读 parent_context 可通过真实 MCP 回环调用并拒绝 conversationId', async () => {
  const controller = new AbortController()
  const parent = vi.fn(async (input: unknown) => JSON.stringify(input))
  const server = await startPluginToolsMcp(undefined, controller.signal, undefined, parent)
  const client = new Client({ name: 'agent-tools-test', version: '1.0.0' })
  try {
    const transport = new StreamableHTTPClientTransport(new URL(server.mcp.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + server.mcp.token } },
    })
    await client.connect(transport)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['parent_context'])
    const summaryInput = { op: 'summary' }
    const summaryResult = await client.callTool({ name: 'parent_context', arguments: summaryInput })
    expect(summaryResult.isError).toBeFalsy()
    expect(summaryResult.content).toEqual([{ type: 'text', text: JSON.stringify(summaryInput) }])
    const forbiddenResult = await client.callTool({
      name: 'parent_context',
      arguments: { op: 'summary', conversationId: randomUUID() },
    })
    expect(forbiddenResult.isError).toBe(true)
    expect(parent).toHaveBeenCalledTimes(1)
  } finally {
    await client.close()
    server.dispose()
    controller.abort()
  }
})

it('启用 codeGuide 时真实 MCP 回环仅发布 code_guide 并严格校验入参与输出', async () => {
  const controller = new AbortController()
  const codeGuide = vi.fn(async (input: CodeGuideInput) => ({
    id: '11111111-1111-4111-8111-111111111111',
    title: input.title,
    steps: input.steps.length,
    code: 'SOURCE_CODE_SHOULD_NOT_LEAK',
  }))
  const server = await startPluginToolsMcp(undefined, controller.signal, undefined, undefined, codeGuide)
  const client = new Client({ name: 'agent-tools-test', version: '1.0.0' })
  try {
    expect(server.mcp.codeGuide).toBe(true)
    expect(server.mcp.pluginTools).toBe(false)
    const transport = new StreamableHTTPClientTransport(new URL(server.mcp.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + server.mcp.token } },
    })
    await client.connect(transport)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['code_guide'])
    const input: CodeGuideInput = {
      title: '请求链路导读',
      summary: '客户端按请求分配标识，方便定位出错的调用。',
      steps: [
        {
          title: '发起请求',
          summary: '客户端构造请求并发送',
          files: [
            {
              path: 'src/main.ts',
              fromLine: 1,
              toLine: 20,
              notes: [{ line: 5, endLine: 8, title: '入口', body: '调用入口函数' }],
            },
          ],
        },
      ],
    }
    const result = await client.callTool({
      name: 'code_guide',
      arguments: input,
    })
    expect(result.isError).toBeFalsy()
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          title: '请求链路导读',
          steps: 1,
        }),
      },
    ])
    expect(codeGuide).toHaveBeenCalledTimes(1)
    expect(codeGuide).toHaveBeenCalledWith(input)
    for (const forbidden of [
      { ...input, conversationId: randomUUID() },
      { ...input, source: 'const secret = 1' },
      { ...input, summary: '字'.repeat(601) },
      { ...input, steps: [] },
      { ...input, steps: [{ ...input.steps[0], extra: true }] },
    ]) {
      const rejected = await client.callTool({ name: 'code_guide', arguments: forbidden })
      expect(rejected.isError).toBe(true)
    }
    expect(codeGuide).toHaveBeenCalledTimes(1)
  } finally {
    await client.close()
    server.dispose()
    controller.abort()
  }
})

it('code_guide 复核结果只保留 step/token 与通用候选三字段并剥离嵌套来源', async () => {
  const controller = new AbortController()
  const token = '0123456789abcdef0123456789abcdef'
  const codeGuide = vi.fn(async () => ({
    id: '11111111-1111-4111-8111-111111111111',
    title: '请求链路导读',
    steps: 1,
    review: [
      {
        step: 1,
        token,
        id: 'LEAK_ID',
        title: 'LEAK_TITLE',
        steps: ['LEAK_STEP'],
        candidate: {
          name: '校验输入',
          description: '概念描述',
          learningGoal: '识别原理',
          aliases: ['LEAK_ALIAS'],
          sources: [{ projectId: randomUUID(), path: 'src/LEAK.ts', name: 'LEAK_SOURCE' }],
          definition: { description: 'LEAK_DEF', learningGoal: 'LEAK_GOAL', category: 'LEAK_CATEGORY' },
        },
      },
    ],
  }))
  const confirm = vi.fn(() => ({
    id: '11111111-1111-4111-8111-111111111111',
    title: '请求链路导读',
    steps: 2,
    extra: 'LEAK_CONFIRM',
  }))
  const server = await startPluginToolsMcp(
    undefined,
    controller.signal,
    undefined,
    undefined,
    codeGuide,
    confirm,
  )
  const client = new Client({ name: 'agent-tools-test', version: '1.0.0' })
  try {
    const transport = new StreamableHTTPClientTransport(new URL(server.mcp.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + server.mcp.token } },
    })
    await client.connect(transport)
    const input: CodeGuideInput = {
      title: '请求链路导读',
      steps: [
        {
          title: '发起请求',
          summary: '客户端构造请求并发送',
          files: [
            {
              path: 'src/main.ts',
              fromLine: 1,
              toLine: 20,
              notes: [{ line: 5, endLine: 8, title: '入口', body: '调用入口函数' }],
            },
          ],
        },
      ],
    }
    const result = await client.callTool({ name: 'code_guide', arguments: input })
    expect(result.isError).toBeFalsy()
    const text = (result.content as { type: 'text'; text: string }[])[0].text
    const parsed = JSON.parse(text)
    expect(Object.keys(parsed).sort()).toEqual(['review'])
    expect(Object.keys(parsed.review[0]).sort()).toEqual(['candidate', 'step', 'token'])
    expect(Object.keys(parsed.review[0].candidate).sort()).toEqual(['description', 'learningGoal', 'name'])
    expect(parsed).toEqual({
      review: [
        {
          step: 1,
          token,
          candidate: { name: '校验输入', description: '概念描述', learningGoal: '识别原理' },
        },
      ],
    })
    for (const leaked of ['LEAK_', '11111111-1111-4111-8111-111111111111', 'LEAK_ALIAS', 'LEAK_SOURCE', 'LEAK_DEF']) {
      expect(text).not.toContain(leaked)
    }
    expect(codeGuide).toHaveBeenCalledTimes(1)
    const confirmInput = { decisions: [{ token, relation: 'same' }] }
    const confirmed = await client.callTool({ name: 'code_guide', arguments: confirmInput })
    expect(confirmed.isError).toBeFalsy()
    expect(confirmed.content).toEqual([
      {
        type: 'text',
        text: '{"id":"11111111-1111-4111-8111-111111111111","title":"请求链路导读","steps":2}',
      },
    ])
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(confirmInput)

    const publish = vi.fn(async (guide: CodeGuideInput) => ({
      id: '22222222-2222-4222-8222-222222222222',
      title: guide.title,
      steps: guide.steps.length,
    }))
    const publishConfirm = vi.fn(() => ({
      id: '22222222-2222-4222-8222-222222222222',
      title: '不应提交',
      steps: 1,
    }))
    const publishServer = await startPluginToolsMcp(
      undefined,
      controller.signal,
      undefined,
      undefined,
      publish,
      publishConfirm,
    )
    const publishClient = new Client({ name: 'agent-tools-test', version: '1.0.0' })
    try {
      const publishTransport = new StreamableHTTPClientTransport(new URL(publishServer.mcp.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + publishServer.mcp.token } },
      })
      await publishClient.connect(publishTransport)
      const { title: _omitted, ...withoutTitle } = input
      const published = await publishClient.callTool({
        name: 'code_guide',
        arguments: { steps: input.steps },
      })
      expect(published.isError).toBeFalsy()
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish).toHaveBeenCalledWith({ ...withoutTitle, title: '发起请求' })
      expect(JSON.parse((published.content as { type: 'text'; text: string }[])[0].text)).toEqual({
        id: '22222222-2222-4222-8222-222222222222',
        title: '发起请求',
        steps: 1,
      })
      const rejected = [
        { title: '', steps: input.steps },
        { decisions: [{ token, relation: 'same' }], steps: input.steps },
        { ...withoutTitle, decisions: [{ token, relation: 'same' }] },
      ]
      for (const bad of rejected) {
        const res = await publishClient.callTool({ name: 'code_guide', arguments: bad })
        expect(res.isError).toBe(true)
      }
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publishConfirm).not.toHaveBeenCalled()
    } finally {
      await publishClient.close()
      publishServer.dispose()
    }
  } finally {
    await client.close()
    server.dispose()
    controller.abort()
  }
})
