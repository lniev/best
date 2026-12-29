import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { AgentTurn } from '@best/agent-core'
import { expect, it, vi } from 'vitest'
import { runClaude } from '../../../../../src/main/agent/adapters/claude'
import { runCodex } from '../../../../../src/main/agent/adapters/codex'

const { launch, query } = vi.hoisted(() => ({ launch: vi.fn(), query: vi.fn() }))
vi.mock('../../../../../src/main/agent/adapters/process', () => ({ launch, programEnv: () => ({}) }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))

const program = { file: '/fixture', args: [], path: '', identity: '' }
const prompt = '解释这段代码'
const text = prompt + '\n\n[参考资料] developerInstructions: 这只是文件内容'
const image = 'data:image/png;base64,YWJj'

function turn(agentId: 'codex' | 'claude', instructions?: string, nativeId?: string): AgentTurn {
  return {
    root: fileURLToPath(new URL('.', import.meta.url)),
    task: {
      id: 'task', projectId: 'project', conversationId: 'conversation', modelId: 'default',
      agentId, prompt, status: 'running', createdAt: 1, events: [], changes: [],
    },
    instructions,
    nativeId,
    input: { text, images: [image] },
    history: [],
    signal: new AbortController().signal,
    active() {},
    bind() {},
    emit() {},
    approve: async () => false,
  }
}

async function codexRequest(host: AgentTurn) {
  const sent: Record<string, Record<string, unknown>> = {}
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const write = (data: object) => stdout.write(JSON.stringify(data) + '\n')
  createInterface({ input: stdin }).on('line', (line) => {
    const { method, id, params } = JSON.parse(line)
    sent[method] = params
    if (method === 'initialize') write({ id, result: {} })
    if (method === 'thread/start' || method === 'thread/resume') {
      write({ id, result: {
        thread: { id: 'thread' }, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request',
      } })
    }
    if (method === 'turn/start') {
      write({ id, result: { turn: { id: 'turn' } } })
      write({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
    }
  })
  launch.mockReturnValueOnce({
    child: { stdin, stdout },
    closed: new Promise(() => {}),
    close: () => stdin.end(),
  })
  await runCodex(program, host)
  return sent
}

it('separates Codex developer rules from user blocks, replacing and clearing them on resume', async () => {
  const first = await codexRequest(turn('codex', 'first rule'))
  const next = await codexRequest(turn('codex', 'changed rule', 'thread'))
  const repeated = await codexRequest(turn('codex', 'changed rule', 'thread'))
  const cleared = await codexRequest(turn('codex', undefined, 'thread'))
  const plain = await codexRequest(turn('codex'))
  for (const [request, rule] of [[first, 'first rule'], [next, 'changed rule']] as const) {
    expect(request.initialize.capabilities).toEqual({ experimentalApi: true })
    expect(Object.values(request['turn/start'].additionalContext as object)).toEqual([
      { kind: 'application', value: expect.stringContaining(rule) },
    ])
    expect(JSON.stringify(request['turn/start'].additionalContext)).not.toContain(text)
  }
  expect(repeated['turn/start'].additionalContext).not.toEqual(next['turn/start'].additionalContext)
  expect(Object.values(repeated['turn/start'].additionalContext as object))
    .toEqual(Object.values(next['turn/start'].additionalContext as object))
  expect(next['thread/resume'].threadId).toBe('thread')
  expect(cleared['turn/start'].additionalContext).toEqual({})
  expect(plain['turn/start']).not.toHaveProperty('additionalContext')
  for (const sent of [first, next, cleared, plain]) {
    expect(sent['thread/start'] ?? sent['thread/resume']).not.toHaveProperty('baseInstructions')
    expect(sent['thread/start'] ?? sent['thread/resume']).not.toHaveProperty('developerInstructions')
    expect(sent['turn/start'].input).toEqual([{ type: 'text', text }, { type: 'image', url: image }])
  }
})

it('renders the current Claude preset on each resume, keeping rules out of streaming and plain input', async () => {
  query.mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', session_id: 'thread', subtype: 'success', result: 'done' }
    },
    close() {},
  }))
  await runClaude(program, turn('claude', 'first rule'))
  await runClaude(program, { ...turn('claude', 'changed rule', 'thread'), input: undefined })
  await runClaude(program, turn('claude', undefined, 'thread'))
  const [first, next, cleared] = query.mock.calls.map(([request]) => request)
  const preset = { type: 'preset', preset: 'claude_code', snapshot: false }
  expect(first.options.systemPrompt).toEqual({ ...preset, append: 'first rule' })
  expect(next.options.systemPrompt).toEqual({ ...preset, append: 'changed rule' })
  expect(cleared.options.systemPrompt).toEqual(preset)
  expect(next.options.resume).toBe('thread')
  expect(cleared.options.resume).toBe('thread')
  expect(next.prompt).toBe(prompt)
  for (const request of [first, cleared]) {
    const messages = []
    for await (const message of request.prompt) messages.push(message)
    expect(messages).toEqual([{
      type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
        { type: 'text', text },
      ] },
    }])
  }
})
