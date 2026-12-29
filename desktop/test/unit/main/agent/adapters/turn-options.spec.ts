import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { AgentTurn } from '@best/agent-core'
import { expect, it, vi } from 'vitest'
import { runClaude } from '../../../../../src/main/agent/adapters/claude'
import { runCodex } from '../../../../../src/main/agent/adapters/codex'
import { listedClaudeModels, listCodexModelPages } from '../../../../../src/main/agent/inventory/models'

const { launch, query } = vi.hoisted(() => ({ launch: vi.fn(), query: vi.fn() }))
vi.mock('../../../../../src/main/agent/adapters/process', () => ({ launch, programEnv: () => ({}) }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))

const program = { file: '/fixture', args: [], path: '', identity: '' }
const fixtureRoot = fileURLToPath(new URL('.', import.meta.url))
function turn(agentId: 'codex' | 'claude'): AgentTurn {
  return {
    root: fixtureRoot,
    task: {
      id: 'task',
      conversationId: 'conversation',
      projectId: 'project',
      modelId: 'new',
      agentId,
      prompt: 'check',
      status: 'running',
      createdAt: 1,
      events: [],
      changes: [],
    },
    history: [],
    signal: new AbortController().signal,
    active() {},
    bind() {},
    emit() {},
    approve: async () => false,
  }
}

it('uses the model-specific Codex tier id, supports legacy tier lists and retains six real levels', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const models = await listCodexModelPages(async () => ({
    data: [
      {
        model: 'new',
        isDefault: true,
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [...levels, 'low', 'auto'].map((reasoningEffort) => ({ reasoningEffort })),
        serviceTiers: [{ id: 'priority', name: 'Fast' }],
        additionalSpeedTiers: ['fast'],
      },
      { model: 'old', serviceTiers: [], additionalSpeedTiers: ['fast'] },
      { model: 'slow', serviceTiers: [{ id: 'flex', name: 'Flex' }], additionalSpeedTiers: ['fast'] },
    ],
  }))
  expect(models).toMatchObject([
    {
      id: 'new',
      isDefault: true,
      efforts: levels,
      defaultEffort: 'low',
      supportsFast: true,
      fastTier: 'priority',
    },
    { id: 'old', supportsFast: true, fastTier: 'fast' },
    { id: 'slow', supportsFast: false },
  ])
})

it('binds Claude capabilities to the resolved model and its aliases without inferring unreported ones', () => {
  const options = {
    resolvedModel: 'new',
    supportsFastMode: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'max', 'ultra'],
  }
  expect(
    listedClaudeModels([
      { ...options, value: 'default' },
      { ...options, value: 'opus' },
      { value: 'legacy', supportsEffort: false, supportsFastMode: false },
    ]),
  ).toMatchObject([
    { id: 'new', isDefault: true, efforts: ['low', 'max'], supportsFast: true },
    { id: 'opus', efforts: ['low', 'max'], supportsFast: true },
    { id: 'legacy', efforts: [], supportsFast: false },
  ])
})

// Capture the real JSON-RPC transport, with no provider process or model requests.
function codexWire() {
  const sent: Record<string, unknown>[] = []
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  createInterface({ input: stdin }).on('line', (line) => {
    const { method, id, params } = JSON.parse(line)
    const reply = (result: unknown) => stdout.write(JSON.stringify({ id, result }) + '\n')
    if (method === 'initialize') reply({})
    if (method === 'model/list')
      reply({ data: [{ model: 'new', serviceTiers: [{ id: 'fast', name: 'Fast' }] }] })
    if (method === 'thread/resume') {
      reply({
        thread: { id: 'thread' },
        sandbox: { type: 'workspaceWrite' },
        approvalPolicy: 'on-request',
        model: 'new',
      })
    }
    if (method === 'turn/start') {
      sent.push(params)
      reply({ turn: { id: 'turn' } })
      stdout.write(
        JSON.stringify({
          method: 'turn/completed',
          params: {
            threadId: 'thread',
            turn: { id: 'turn', status: 'completed' },
          },
        }) + '\n',
      )
    }
  })
  launch.mockReturnValueOnce({
    child: { stdin, stdout },
    closed: new Promise(() => {}),
    close: () => stdin.end(),
  })
  return sent
}

it('sends Codex Fast and effort on the wire, clears both on resume, and never submits an unsupported tier', async () => {
  const options = {
    ...turn('codex'),
    nativeId: 'thread',
    previousModelId: 'old',
    model: {
      id: 'new',
      name: 'New',
      efforts: ['low', 'ultra'],
      defaultEffort: 'low',
      supportsFast: true,
      fastTier: 'priority',
    },
  }
  const first = codexWire()
  await runCodex(program, { ...options, task: { ...options.task, fast: true, effort: 'ultra' } })
  expect(first).toMatchObject([{ model: 'new', serviceTier: 'priority', effort: 'ultra' }])
  const next = codexWire()
  await runCodex(program, { ...options, previousFast: true, previousEffort: 'ultra' })
  expect(next).toMatchObject([{ model: 'new', serviceTier: 'default', effort: 'low' }])
  const rejected = codexWire()
  await expect(
    runCodex(program, {
      ...options,
      model: { ...options.model, supportsFast: false },
      task: { ...options.task, fast: true },
    }),
  ).rejects.toThrow('Fast')
  expect(rejected).toEqual([])
})

it('uses the actual native default without overriding it with the recommended model', async () => {
  const base = turn('codex')
  const sent = codexWire()
  await runCodex(program, {
    ...base,
    nativeId: 'thread',
    previousModelId: 'default',
    task: { ...base.task, modelId: 'default', fast: true },
    model: { id: 'recommended', name: 'Recommended', supportsFast: true, fastTier: 'priority' },
  })
  expect(sent).toMatchObject([{ serviceTier: 'fast' }])
  expect(sent[0]).not.toHaveProperty('model')
})

it('holds the Claude prompt back if the SDK rejects a flag', async () => {
  const base = turn('claude')
  const received: unknown[] = []
  query.mockImplementationOnce(({ prompt }) => {
    void (async () => {
      for await (const message of prompt) received.push(message)
    })()
    return {
      applyFlagSettings: async () => {
        throw new Error('unsupported')
      },
      close() {},
    }
  })
  await expect(
    runClaude(program, {
      ...base,
      task: { ...base.task, fast: true },
      model: { id: 'new', name: 'New', supportsFast: true },
    }),
  ).rejects.toThrow('本轮未发送')
  expect(received).toEqual([])
})

it('waits for Claude model and flag acceptance before releasing any prompt, including resetting both', async () => {
  const options = {
    ...turn('claude'),
    nativeId: 'thread',
    previousModelId: 'old',
    model: { id: 'new', name: 'New', efforts: ['max'], supportsFast: true },
  }
  const order: unknown[] = []
  for (const reset of [false, true]) {
    query.mockImplementationOnce(({ prompt }) => ({
      setModel: async (id: string) => order.push(id),
      applyFlagSettings: async (flags: unknown) => order.push(flags),
      async *[Symbol.asyncIterator]() {
        for await (const _ of prompt) order.push('input')
        yield { type: 'result', subtype: 'success', result: 'done', session_id: 'thread' }
      },
      close() {},
    }))
    await runClaude(
      program,
      reset
        ? { ...options, previousEffort: 'max', previousFast: true }
        : { ...options, task: { ...options.task, effort: 'max', fast: true } },
    )
  }
  expect(order).toEqual([
    'new',
    { effortLevel: 'max', fastMode: true },
    'input',
    'new',
    { effortLevel: null, fastMode: false },
    'input',
  ])
})
