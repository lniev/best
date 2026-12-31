import { randomUUID } from 'node:crypto'
import {
  appendFileSync, existsSync, linkSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  realpathSync, rmSync, symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentTurn } from '@best/agent-core'
import { JSONRPCClient } from 'json-rpc-2.0'
import { afterEach, expect, it, vi } from 'vitest'
import { acpModels, runAcp } from '../../../../../src/main/agent/adapters/acp'
import { kimiUsage } from '../../../../../src/main/agent/adapters/kimi-context'
import { runClaude } from '../../../../../src/main/agent/adapters/claude'
import { runCodex } from '../../../../../src/main/agent/adapters/codex'
import { codexEvents } from '../../../../../src/main/agent/adapters/codex/events'
import { codexImages } from '../../../../../src/main/agent/adapters/codex/generated-images'
import { localToolsAvailable } from '../../../../../src/main/projects/access'
import { resolveCuaCall } from '../../../../../src/main/agent/adapters/cui-acp'
import { computerUseServer } from '../../../../../src/main/agent/adapters/computer-use'
import { findProgram } from '../../../../../src/main/agent/adapters/process'
import {
  acpCommandPreviews,
  approveAcp,
  approveClaude,
} from '../../../../../src/main/agent/adapters/tool-permission'
import { listCodexModelPages } from '../../../../../src/main/agent/inventory/models'

const query = vi.hoisted(() => vi.fn())
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))

const peer = fileURLToPath(new URL('./peer.cjs', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(agentId: 'codex' | 'acp' | 'claude', resume = false, behavior = '') {
  const root = mkdtempSync(join(tmpdir(), 'best-adapter-'))
  roots.push(root)
  const controller = new AbortController()
  const program = findProgram('acp', {
    BEST_ACP_PATH: process.execPath,
    BEST_ACP_ARGS: JSON.stringify([peer, agentId, resume ? 'resume' : 'new', behavior]),
  })!
  const turn = {
    task: {
      id: randomUUID(),
      conversationId: randomUUID(),
      projectId: randomUUID(),
      modelId: agentId === 'codex' && resume ? 'saved-model' : 'default',
      agentId,
      prompt: 'Review files',
      createdAt: Date.now(),
      status: 'running',
      events: [],
      changes: [],
    },
    root,
    nativeId: resume ? 'fixture-thread' : undefined,
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    bind: vi.fn(),
    emit: vi.fn(),
    approve: vi.fn(async () => true),
    history: [],
  } satisfies AgentTurn
  return { program, controller, turn }
}

it('lists grouped ACP models without sending a prompt or exposing permission modes', async () => {
  const { program, turn } = fixture('acp', false, 'model-ok')
  expect(await acpModels(program, turn.root, turn.signal)).toEqual([
    { id: 'kimi-code/k2', name: 'K2', isDefault: true, efforts: [], supportsFast: false },
    { id: 'kimi-code/k3', name: 'K3' },
  ])
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    'session/new',
  ])
})

it('probes only the requested ACP model, retaining the native default without prompting', async () => {
  const { program, turn } = fixture('acp', false, 'effort-list')
  const list = (id?: string) => acpModels(program, turn.root, turn.signal, id)
  const [first, other] = await list()
  expect(first).toMatchObject({
    isDefault: true,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    supportsFast: false,
  })
  expect(other.efforts).toBeUndefined()
  expect(existsSync(join(turn.root, 'settings'))).toBe(false)
  const [original, selected] = await list(other.id)
  expect(original).toEqual(first)
  expect(selected).toMatchObject({ efforts: ['on', 'high'], defaultEffort: 'high', supportsFast: true })
  expect(selected.effortLabels?.[0]).toEqual({ value: 'on', label: 'Thinking on' })
  expect(readFileSync(join(turn.root, 'settings'), 'utf8')).toBe('choice=kimi-code/k3\n')
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    'session/new',
    'session/delete',
    'initialize',
    'session/new',
    'session/set_config_option',
    'session/delete',
  ])
})

it('deletes an ACP discovery session even when a provider refuses the probed model', async () => {
  const { program, turn } = fixture('acp', false, 'effort-unknown')
  await expect(acpModels(program, turn.root, turn.signal, 'kimi-code/k3')).rejects.toThrow('未确认所选模型')
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n').at(-1)).toBe('session/delete')
})

it('sets model, thinking and Fast in order on the resumed ACP thread', async () => {
  const { program, turn } = fixture('acp', true, 'effort-ok')
  await runAcp(program, {
    ...turn,
    task: { ...turn.task, modelId: 'kimi-code/k3', effort: 'on', fast: true },
  })
  expect(readFileSync(join(turn.root, 'settings'), 'utf8')).toBe(
    'choice=kimi-code/k3\nthinking=on\nfast=true\n',
  )
  expect(turn.bind).toHaveBeenCalledExactlyOnceWith(turn.nativeId)
})

it('resets a previously selected ACP effort and Fast using the catalog default', async () => {
  const { program, turn } = fixture('acp', true, 'effort-reset')
  await runAcp(program, {
    ...turn,
    previousEffort: 'on',
    previousFast: true,
    task: { ...turn.task, modelId: 'kimi-code/k3' },
    model: {
      id: 'kimi-code/k3',
      name: 'K3',
      defaultEffort: 'high',
      efforts: ['on', 'high'],
      supportsFast: true,
    },
  })
  expect(readFileSync(join(turn.root, 'settings'), 'utf8')).toBe('thinking=high\nfast=false\n')
  expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('session/new')
})

it('skips visual acceptance instructions when the ACP peer does not support HTTP MCP', async () => {
  const { program, turn } = fixture('acp')
  await runAcp(program, {
    ...turn,
    browser: {
      execute: async () => '',
      mcp: { name: 'best-browser-test', url: 'http://127.0.0.1:1234/mcp', token: 'test' },
    },
    visualAcceptance: { instructions: '[Everon 内置技能 · 视觉验收]', serverName: 'best-browser-test' },
  })
  expect(turn.emit).not.toHaveBeenCalledWith('progress', expect.stringContaining('视觉验收'))
  expect(turn.emit).not.toHaveBeenCalledWith('progress', expect.stringContaining('[Everon 内置技能'))
})

it('keeps ACP model probes free of instructions and rejects unsupported images before opening a session', async () => {
  const probe = fixture('acp', false, 'acp-instructions-probe')
  await acpModels(probe.program, probe.turn.root, probe.turn.signal)
  expect(JSON.parse(readFileSync(join(probe.turn.root, 'lifecycle'), 'utf8'))).toStrictEqual({ servers: [] })
  const { program, turn } = fixture('acp', false, 'acp-instructions-no-image')
  await expect(runAcp(program, {
    ...turn,
    task: { ...turn.task, agentId: 'kimi' },
    instructions: 'Host rules',
    input: { text: '', images: ['data:image/png;base64,AQID'] },
  })).rejects.toThrow('当前 ACP 程序不支持图片输入')
  expect(readFileSync(join(turn.root, 'requests'), 'utf8')).toBe('initialize\n')
})

it.each(['new', 'load', 'resume', 'legacy', 'fallback', 'no-http', 'mismatch', 'reject', 'image-only', 'no-rules'])(
  'keeps app instructions out of the ACP user message (%s)',
  async (mode) => {
    const existing = ['load', 'resume', 'reject', 'fallback'].includes(mode)
    const { program, turn } = fixture('acp', existing, 'acp-instructions-' + mode)
    const fallback = vi.fn()
    const other = vi.fn()
    const mcp = {
      name: 'best-browser-test',
      url: 'http://127.0.0.1:1234/mcp',
      token: 'test',
      ...(mode !== 'legacy' && { setInstructions: fallback }),
    }
    const run = runAcp(program, {
      ...turn,
      task: { ...turn.task, agentId: 'kimi' },
      input: { text: mode === 'image-only' ? '' : 'User input with context', images: ['data:image/png;base64,AQID'] },
      browser: { execute: async () => '', mcp },
      ...(mode === 'fallback' && { terminalServicesMcp: { ...mcp, name: 'best-terminal', setInstructions: other } }),
      ...(mode !== 'no-rules' && {
        instructions: 'Host rules',
        toolInstructions: 'Tool rules',
        visualAcceptance: { instructions: 'Visual rules', serverName: mode === 'mismatch' ? 'other' : mcp.name },
      }),
    })
    if (mode === 'reject') {
      await expect(run).rejects.toThrow('本轮问题未发送')
      expect(turn.bind).not.toHaveBeenCalled()
    } else {
      await run
      expect(turn.bind).toHaveBeenCalledExactlyOnceWith('fixture-thread')
    }
    const http = !['no-http', 'image-only'].includes(mode)
    const visual = http && !['legacy', 'mismatch', 'no-rules'].includes(mode)
    const native = !['legacy', 'fallback', 'no-rules'].includes(mode)
    const text = 'Host rules' + (http ? '\n\nTool rules' : '') + (visual ? '\n\nVisual rules' : '')
    expect(JSON.parse(readFileSync(join(turn.root, 'lifecycle'), 'utf8'))).toStrictEqual({
      servers: !http ? [] : mode === 'fallback' ? [mcp.name, 'best-terminal'] : [mcp.name],
      ...(native && { systemPrompt: { mode: 'append', content: [{ type: 'text', text }] } }),
    })
    expect(fallback.mock.calls).toEqual(mode === 'fallback' ? [[text]] : [])
    expect(other).not.toHaveBeenCalled()
    expect(turn.emit.mock.calls).toEqual(
      visual && mode !== 'reject' ? [['progress', '启用技能 · 视觉验收']] : [],
    )
    expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
      'initialize',
      existing ? mode === 'resume' ? 'session/resume' : 'session/load' : 'session/new',
      ...(mode === 'reject' ? [] : ['session/prompt']),
    ])
  },
)

it.each(['max', 'on'])(
  'never sends a prompt with an unsupported or unconfirmed ACP effort (%s)',
  async (effort) => {
    const { program, turn } = fixture('acp', true, 'effort-refuse')
    await expect(
      runAcp(program, { ...turn, task: { ...turn.task, modelId: 'kimi-code/k3', effort } }),
    ).rejects.toThrow('思考强度')
    expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('session/prompt')
    expect(turn.bind).not.toHaveBeenCalled()
  },
)

it.each([false, true])('applies an ACP model before prompting (resume %s)', async (resume) => {
  const { program, turn } = fixture('acp', resume, 'model-ok')
  await runAcp(program, { ...turn, task: { ...turn.task, modelId: 'kimi-code/k3' } })
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    resume ? 'session/load' : 'session/new',
    'session/set_config_option',
    'session/prompt',
  ])
})

it('does not fall back to an unconfirmed ACP model', async () => {
  const { program, turn } = fixture('acp', false, 'model-reject')
  await expect(runAcp(program, { ...turn, task: { ...turn.task, modelId: 'kimi-code/k3' } })).rejects.toThrow(
    '未确认所选模型',
  )
  expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('session/prompt')
})

it('reads an independent ACP default and applies it to the original session before prompting', async () => {
  const { program, turn } = fixture('acp', true, 'reset-acp')
  await runAcp(program, { ...turn, previousModelId: 'kimi-code/k3' })
  expect(turn.bind).toHaveBeenCalledExactlyOnceWith(turn.nativeId)
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    'session/new',
    'initialize',
    'session/load',
    'session/set_config_option',
    'session/prompt',
  ])
})

it.each(['switch', 'reset-config', 'reset-list'])(
  'overrides the model on the same Codex thread (%s)',
  async (behavior) => {
    const { program, turn } = fixture('codex', true, behavior)
    await runCodex(program, {
      ...turn,
      previousModelId: 'old-model',
      task: { ...turn.task, modelId: behavior === 'switch' ? 'saved-model' : 'default' },
    })
    expect(turn.bind).toHaveBeenCalledExactlyOnceWith(turn.nativeId)
    const methods = readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')
    expect(methods).toEqual([
      'initialize',
      'initialized',
      ...(behavior === 'switch' ? [] : ['config/read']),
      ...(behavior === 'reset-list' ? ['model/list'] : []),
      'thread/resume',
      'turn/start',
    ])
  },
)

it.each(['wrong-model', 'reset-unknown'])(
  'does not dispatch a Codex turn with an unknown or unconfirmed model (%s)',
  async (behavior) => {
    const { program, turn } = fixture('codex', true, behavior)
    await expect(
      runCodex(program, {
        ...turn,
        previousModelId: 'old-model',
        task: { ...turn.task, modelId: behavior === 'wrong-model' ? 'saved-model' : 'default' },
      }),
    ).rejects.toThrow('本轮未发送')
    expect(turn.bind).not.toHaveBeenCalled()
    expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('turn/start')
  },
)

it.each(['default', 'sonnet', 'ccs-claude-ds--deepseek-flash[1m]'])(
  'waits for Claude to accept the model on the resumed session (%s)',
  async (modelId) => {
    const { program, turn } = fixture('claude', true)
    const setModel = vi.fn(async () => {})
    query.mockClear().mockImplementationOnce(({ options, prompt }) => {
      expect(options.resume).toBe(turn.nativeId)
      const model = modelId === 'default' ? undefined : modelId
      expect(options.model).toBe(model)
      return {
        setModel,
        close() {},
        async *[Symbol.asyncIterator]() {
          expect(setModel).toHaveBeenCalledExactlyOnceWith(model)
          const messages: unknown[] = []
          for await (const message of prompt) messages.push(message)
          expect(messages).toMatchObject([
            { message: { content: [{ type: 'text', text: turn.task.prompt }] } },
          ])
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: turn.nativeId,
            result: 'done',
          }
        },
      }
    })
    await runClaude(program, { ...turn, previousModelId: 'opus', task: { ...turn.task, modelId } })
    expect(turn.bind).toHaveBeenCalledExactlyOnceWith(turn.nativeId)
  },
)

it('withholds the Claude message when a model change fails', async () => {
  const { program, turn } = fixture('claude', true)
  const received: unknown[] = []
  query.mockClear().mockImplementationOnce(({ prompt }) => {
    void (async () => {
      for await (const message of prompt) received.push(message)
    })()
    return {
      setModel: async () => {
        throw new Error('refused')
      },
      close() {},
    }
  })
  await expect(runClaude(program, { ...turn, previousModelId: 'opus' })).rejects.toThrow('本轮未发送')
  expect(received).toEqual([])
  expect(turn.bind).not.toHaveBeenCalled()
})

for (const [name, run] of [
  ['codex', runCodex],
  ['acp', runAcp],
] as const) {
  it(`${name} binds a new session, approves once and delivers one answer`, async () => {
    const { program, turn } = fixture(name)
    await run(program, turn)
    expect(turn.bind).toHaveBeenCalledWith('fixture-thread')
    expect(turn.approve).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.stringContaining('test-script'),
      expect.objectContaining({ kind: expect.any(String), tool: expect.any(String) }),
    )
    expect(turn.emit).toHaveBeenCalledExactlyOnceWith('answer', 'reviewed')
  })

  it(`${name} resumes the original session and cancels the in-flight turn`, async () => {
    const { program, turn, controller } = fixture(name, true)
    turn.emit.mockImplementation(() => controller.abort())
    await expect(run(program, turn)).rejects.toThrow()
    expect(turn.bind).toHaveBeenCalledWith(turn.nativeId)
    expect(turn.emit).toHaveBeenCalledExactlyOnceWith('answer', 'reviewed')
    expect(readFileSync(join(turn.root, 'stopped'), 'utf8')).toBe(
      name === 'codex' ? 'turn/interrupt' : 'session/cancel',
    )
  })
}

it.each([
  ['codex', 'missing', /找不到原 Codex 会话/],
  ['codex', 'busy', /正在使用/],
  ['codex', 'account', /原账户重新登录/],
  ['acp', 'gone', /找不到原 ACP 会话/],
] as const)('does not replace or send to a refused %s session (%s)', async (name, behavior, reason) => {
  const { program, turn } = fixture(name, true, behavior)
  const run = name === 'codex' ? runCodex : runAcp
  await expect(run(program, turn)).rejects.toThrow(reason)
  expect(turn.bind).not.toHaveBeenCalled()
  expect(turn.emit).not.toHaveBeenCalled()
  const methods = readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')
  expect(methods).toEqual(
    name === 'codex' ? ['initialize', 'initialized', 'thread/resume'] : ['initialize', 'session/load'],
  )
})

it('can reopen ACP sessions when the provider only advertises session/resume', async () => {
  const { program, turn } = fixture('acp', true, 'resume-only')
  const negotiated = vi.fn()
  await runAcp(program, turn, negotiated)
  expect(negotiated).toHaveBeenCalledWith(true)
  expect(turn.bind).toHaveBeenCalledWith(turn.nativeId)
  expect(turn.emit).toHaveBeenCalledExactlyOnceWith('answer', 'reviewed')
})

it('collects late Kimi usage after end_turn without interpreting model prose or replaying a usage prompt', async () => {
  const { program, turn } = fixture('acp', true, 'kimi-context-late')
  const usage = vi.fn()
  await runAcp(program, { ...turn, task: { ...turn.task, agentId: 'kimi' }, usage })
  expect(usage).toHaveBeenCalledExactlyOnceWith({ used: 1700, window: 10000 })
  expect(turn.emit).toHaveBeenCalledExactlyOnceWith('answer', 'Compaction completed.')
  expect(readFileSync(join(turn.root, 'commands'), 'utf8')).toBe('Review files\n')
})

it('merges native Kimi compaction notices without swallowing similar text in the answer', async () => {
  const { program, turn } = fixture('acp', true, 'kimi-context-native')
  await runAcp(program, { ...turn, task: { ...turn.task, agentId: 'kimi' }, usage: vi.fn() })
  expect(turn.emit.mock.calls).toEqual([
    ['answer', 'Compacting conversation context…'],
    ['compact', '正在压缩上下文', { id: 'ac1', action: 'compact', state: 'running' }],
    ['compact', '上下文已压缩 · 1,000 → 1,200 Token', { id: 'ac1', action: 'compact', state: 'completed' }],
    ['answer', '继续回答'],
  ])
})

it.each(['ready', 'delayed-catalog'])('waits for Kimi completion and reads the new window without leaking command text (%s)', async (mode) => {
  const { program, turn } = fixture('acp', true, 'kimi-context-' + mode)
  const usage = vi.fn()
  await runAcp(program, {
    ...turn,
    task: { ...turn.task, agentId: 'kimi', compact: true },
    instructions: 'Not for compaction',
    previousModelId: 'previous-model',
    previousEffort: 'high',
    input: { text: 'must not be sent', images: [] },
    usage,
  })
  expect(turn.emit.mock.calls).toEqual([
    ['compact', '正在压缩上下文', { id: 'ac1', action: 'compact', state: 'running' }],
    ['compact', '上下文已压缩 · 9,204 → 608 Token', { id: 'ac1', action: 'compact', state: 'completed' }],
  ])
  expect(usage).toHaveBeenCalledExactlyOnceWith({
    used: 600, window: 10000, input: 3220, output: 108, total: 3328, scope: 'session',
  })
  expect(readFileSync(join(turn.root, 'commands'), 'utf8')).toBe('/compact\n/usage\n')
  expect(turn.approve).not.toHaveBeenCalled()
})

it.each(['fail', 'cancel', 'exit', 'unsupported'])('does not accept an unconfirmed Kimi compression: %s', async (mode) => {
  const { program, turn } = fixture('acp', true, 'kimi-context-' + mode)
  const usage = vi.fn()
  await expect(runAcp(program, {
    ...turn, task: { ...turn.task, agentId: 'kimi', compact: true }, usage,
  })).rejects.toThrow(/Kimi/)
  expect(turn.emit.mock.calls.at(-1)?.[2]).toMatchObject({ state: mode === 'cancel' ? 'cancelled' : 'failed' })
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/PRIVATE|started|已压缩/)
  expect(usage).not.toHaveBeenCalled()
  if (mode === 'unsupported') expect(existsSync(join(turn.root, 'commands'))).toBe(false)
})

it('cancels a pending native compaction after Kimi acknowledged the command', async () => {
  const { program, turn, controller } = fixture('acp', true, 'kimi-context-pending')
  const done = runAcp(program, { ...turn, task: { ...turn.task, agentId: 'kimi', compact: true } })
  await vi.waitFor(() => expect(existsSync(join(turn.root, 'commands'))).toBe(true))
  controller.abort()
  await expect(done).rejects.toMatchObject({ name: 'AbortError' })
  expect(turn.emit.mock.calls.at(-1)?.[2]).toMatchObject({ state: 'cancelled' })
})

it('never fills unknown Kimi token counters with zero or accepts malformed readings', () => {
  expect(kimiUsage('Context: 0 / 900 tokens (0%)\nSession total: input unknown, 4 output'))
    .toEqual({ used: 0, window: 900 })
  expect(kimiUsage('Context: 12 tokens\nSession total: 80 input, 5 output'))
    .toEqual({ input: 80, output: 5, total: 85, scope: 'session' })
  expect(kimiUsage('Context: -2 / 0 tokens (0%)\nSession total: no LLM calls yet')).toBeUndefined()
  expect(kimiUsage('Context: 12 tokens\nSession total: 9007199254740991 input, 1 output')).toBeUndefined()
})

it('accepts live ACP windows and deduplicates private compaction updates without replaying history', async () => {
  const { program, turn } = fixture('acp', true, 'acp-usage')
  const usage = vi.fn()
  await runAcp(program, { ...turn, usage })
  expect(usage.mock.calls).toEqual([[{ used: 80, window: 100 }], [{ used: 0, window: 100 }]])
  expect(turn.emit.mock.calls).toEqual([
    ['compact', '正在压缩上下文', { id: 'ac1', action: 'compact', state: 'running' }],
    ['compact', '上下文已压缩', { id: 'ac1', action: 'compact', state: 'completed' }],
    ['compact', '上下文压缩失败', { id: 'ac2', action: 'compact', state: 'failed' }],
    ['compact', '已取消上下文压缩', { id: 'ac3', action: 'compact', state: 'cancelled' }],
  ])
})

it('correlates parallel ACP calls without persisting provider ids, thoughts, or raw inputs and outputs', async () => {
  const { program, turn } = fixture('acp', false, 'tools')
  await runAcp(program, turn)
  expect(turn.emit.mock.calls).toEqual([
    ['progress', 'Read', { id: 'a1', action: 'read', state: 'pending' }],
    ['progress', 'Read', { id: 'a2', action: 'read', state: 'pending' }],
    ['progress', 'Read notes.md', { id: 'a2', action: 'read', state: 'running' }],
    ['progress', 'Read', { id: 'a1', action: 'read', state: 'failed' }],
    ['progress', 'Read notes.md', { id: 'a2', action: 'read', state: 'completed' }],
  ])
})

it('correlates ACP commands, partial inputs and late locations independently from public tool rows', async () => {
  const { program, turn } = fixture('acp', false, 'commands')
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  await runAcp(program, { ...turn, command })
  expect(command.mock.calls.map(([event]) => event)).toEqual([
    { id: 'a1', phase: 'start' },
    { id: 'a2', phase: 'start', command: 'echo ok > a.ts', cwd: '/project' },
    { id: 'a1', phase: 'start', command: 'tool --write', cwd: 'src', paths: ['b.ts'] },
    { id: 'a2', phase: 'failed' },
    { id: 'a1', phase: 'done' },
    { id: 'a3', phase: 'done', command: 'node -e "fs.writeFileSync(\'c.ts\', \'ok\')"' },
  ])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/a\.ts|b\.ts|c\.ts|--write|ignored-output|ignored-input/)
})

it('collects late ACP edit metadata while leaving file contents out of public tool events', async () => {
  const { program, turn } = fixture('acp', false, 'edits')
  const fileEdit = vi.fn<NonNullable<AgentTurn['fileEdit']>>()
  await runAcp(program, { ...turn, fileEdit })
  expect(fileEdit.mock.calls).toEqual([
    [{ id: 'a1', phase: 'start', path: 'a' }],
    [{ id: 'a1', phase: 'done', path: 'a', before: 'old', after: 'new' }],
    [{ id: 'a2', phase: 'start', path: 'b', after: null }],
    [{ id: 'a2', phase: 'failed', path: 'b', after: null }],
    [{ id: 'a4', phase: 'done', path: 'c', after: '' }],
    [{ id: 'a5', phase: 'done', path: 'd', before: null, after: 'created' }],
  ])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/old|new|ignored/)
})

it('classifies Kimi Grep reads as searches and groups only equal targets across partial ACP updates', async () => {
  const { program, turn } = fixture('acp', false, 'file-activity')
  const fileEdit = vi.fn<NonNullable<AgentTurn['fileEdit']>>()
  await runAcp(program, { ...turn, root: realpathSync(turn.root), fileEdit })
  expect(turn.emit.mock.calls[0][2]).toMatchObject({ action: 'search', state: 'pending' })
  const completed = turn.emit.mock.calls.flatMap(([, , a]) =>
    a?.state === 'completed' ? [[a.action, a.groupKey]] : [])
  expect(completed).toEqual([
    ['search', 'g1'], ['read', 'g2'], ['edit', 'g3'],
    ['search', 'g1'], ['read', 'g2'], ['edit', 'g3'],
    ['search', 'g4'], ['read', 'g5'], ['edit', 'g6'],
    ['search', 'g7'], ['read', undefined],
  ])
  expect(fileEdit.mock.calls.map(([event]) => event.id)).toEqual(['a3', 'a3', 'a6', 'a6', 'a9', 'a9'])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/private|line_offset|fixture-thread/)
})

it('keeps ACP permission denial distinct from an execution failure', async () => {
  const { program, turn } = fixture('acp', false, 'deny')
  turn.approve.mockResolvedValue(false)
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  await runAcp(program, { ...turn, command })
  expect(command.mock.calls).toEqual([[{ id: 'a1', phase: 'start' }], [{ id: 'a1', phase: 'cancelled' }]])
  expect(turn.approve).toHaveBeenCalledTimes(1)
  expect(turn.emit.mock.calls).toEqual([
    ['command', 'ls', { id: 'a1', action: 'command', state: 'running' }],
    ['command', 'ls', { id: 'a1', action: 'command', state: 'cancelled' }],
  ])
})

it('correlates Kimi permission-only inputs with a status-only tool completion', async () => {
  const { program, turn } = fixture('acp', true, 'kimi-bash-result')
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  await runAcp(program, { ...turn, command, task: { ...turn.task, agentId: 'kimi', permission: 'full-access' } })
  expect(command.mock.calls.map(([event]) => event)).toEqual([
    { id: 'a1', phase: 'start', command: 'ls public/*.png' },
    { id: 'a1', phase: 'done' },
  ])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toContain('ls public')
})

it('resets Kimi on resume and answers a host-authorized shell command only once', async () => {
  const { program, turn } = fixture('acp', true, 'kimi-bash')
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  await runAcp(program, { ...turn, command, task: { ...turn.task, agentId: 'kimi', permission: 'full-access' } })
  expect(command).toHaveBeenCalledExactlyOnceWith({ id: 'a1', phase: 'start', command: 'ls public/*.png' })
  expect(turn.approve).toHaveBeenCalledExactlyOnceWith('ACP · Bash', 'ls public/*.png', {
    kind: 'command',
    tool: 'Bash',
    id: '3:tool_123',
  })
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    'session/load',
    'session/set_config_option',
    'session/prompt',
  ])
})

const cua = { name: 'best-computer-use-test', url: 'http://127.0.0.1:1234/mcp', token: 'test' } as const
it('resolves CUA calls only with an exact full-name match and blocks spoofs', () => {
  const runCode = 'mcp__' + cua.name + '__cua_run_code'
  const deny = { claimed: true, allow: false }
  expect(resolveCuaCall({ toolCallId: 'computer-1', name: runCode, title: 'Run' }, 'mcp__' + cua.name + '__cua_reset', cua, false)).toEqual(deny)
  expect(resolveCuaCall({ toolCallId: 'computer-1', name: runCode, kind: 'execute' }, undefined, cua, false)).toEqual(deny)
  expect(
    resolveCuaCall(
      { toolCallId: 'computer-1', name: runCode, title: runCode, _meta: { mcp: { serverName: 'other', toolName: 'cua_run_code' } } },
      undefined,
      cua,
      false,
    ),
  ).toEqual(deny)
  expect(resolveCuaCall({ toolCallId: 'computer-1', title: runCode }, undefined, cua, false)).toEqual(deny)
  expect(resolveCuaCall({ toolCallId: 'computer-1', title: runCode }, undefined, cua, true)).toEqual({ claimed: true, allow: true })
  expect(resolveCuaCall({ toolCallId: 'computer-1', name: runCode, title: runCode }, runCode, cua, true)).toEqual({ claimed: true, allow: true })
})
it('enables the CUA server for writable Codex turns only', () => {
  const { turn } = fixture('codex')
  const input = { ...turn, computerUseMcp: cua }
  expect(computerUseServer(input)).toBe(cua)
  expect(
    computerUseServer({ ...input, task: { ...turn.task, permission: 'read-only' } }),
  ).toBeUndefined()
  expect(computerUseServer({ ...input, task: { ...turn.task, compact: true } })).toBeUndefined()
})
it.each(['codex', 'acp'] as const)('%s CUA injection, exact grant and public activity', async (engine) => {
  const behaviors = ['cua-approval', 'cua-approval-other', 'cua-approval-unknown', 'cua-approval-unbound']
  if (engine === 'acp') behaviors.push('cua-approval-http-declined')
  for (const behavior of behaviors) {
    const { program, turn } = fixture(engine, false, behavior)
    const task = { ...turn.task, ...(engine === 'acp' && { agentId: 'kimi' as const }) }
    await (engine === 'codex' ? runCodex : runAcp)(program, { ...turn, computerUseMcp: cua, task })
    expect(turn.approve).not.toHaveBeenCalled()
  }
  const { program, turn } = fixture(engine, false, 'cua-activity')
  const input = {
    ...turn,
    computerUseMcp: cua,
    ...(engine === 'acp' ? { task: { ...turn.task, agentId: 'kimi' as const } } : {}),
  }
  await (engine === 'codex' ? runCodex : runAcp)(program, input)
  const titles = turn.emit.mock.calls.filter(([kind]) => kind === 'progress').map(([, title]) => title)
  expect([...new Set(titles)]).toEqual(['操作电脑'])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(
    /cua code - test string|原始标题参数|encoded-secret-value|best-computer-use-test|rawInput/,
  )
})
it('Claude CUA exact permission whitelist and spoof failures', async () => {
  const { program, turn } = fixture('claude', true)
  query.mockClear().mockImplementation(() => ({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', subtype: 'success', result: 'done', session_id: turn.nativeId }
    },
  }))
  const run = (withCua: boolean) => runClaude(program, { ...turn, ...(withCua && { computerUseMcp: cua }) })
  const options = () => query.mock.calls.at(-1)![0].options
  const check = async (name: string, server: string, expected: 'allow' | 'deny') => {
    const result = await options().canUseTool(name, { code: 'cua code - test string' }, {
      signal: turn.signal, toolUseID: 'fake', mcpServer: { name: server, source: 'local' },
    })
    expect(result.behavior).toBe(expected)
  }
  await run(true)
  expect(options().mcpServers[cua.name]).toEqual({
    type: 'http', url: cua.url, headers: { Authorization: 'Bearer ' + cua.token },
  })
  for (const tool of ['cua_get_api_reference', 'cua_run_code', 'cua_reset'])
    await check('mcp__' + cua.name + '__' + tool, cua.name, 'allow')
  await check('mcp__' + cua.name + '__other_tool', cua.name, 'deny')
  await check('mcp__' + cua.name + '__cua_run_code', 'other', 'deny')
  await check('mcp__other__cua_run_code', 'other', 'deny')
  await run(false)
  expect(options().mcpServers?.[cua.name]).toBeUndefined()
  await check('mcp__' + cua.name + '__cua_run_code', cua.name, 'deny')
  expect(turn.approve).not.toHaveBeenCalled()
})

it('withholds input if a restored Kimi session still reports elevated permissions', async () => {
  const { program, turn } = fixture('acp', true, 'kimi-rejected')
  await expect(runAcp(program, { ...turn, task: { ...turn.task, agentId: 'kimi' } })).rejects.toThrow(
    '未发送',
  )
  expect(turn.bind).not.toHaveBeenCalled()
  expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('session/prompt')
})

it('does not turn full access into a provider-persisted grant', async () => {
  const { program, turn } = fixture('acp', false, 'persistent-only')
  await runAcp(program, { ...turn, task: { ...turn.task, permission: 'full-access' } })
  expect(turn.approve).not.toHaveBeenCalled()
})

it('recovers only id-only permission requests from an active announced command', () => {
  const previews = acpCommandPreviews()
  const call = { toolCallId: 'cmd' }
  previews.observe({ ...call, kind: 'execute', title: 'Bash', rawInput: { command: 'ls' } })
  expect(previews.forRequest(call)).toMatchObject({ title: 'Bash', rawInput: { command: 'ls' } })
  const changed = { ...call, title: 'new' }
  expect(previews.forRequest(changed)).toEqual(changed)
  previews.observe({ ...call, status: 'completed' })
  expect(previews.forRequest(call)).toEqual(call)
})

it('preserves extra command arguments and only treats structured single paths as reads', async () => {
  const { turn } = fixture('acp')
  await approveAcp(turn, {
    toolCallId: 'cmd',
    name: 'Bash',
    title: 'Bash',
    kind: 'execute',
    rawInput: { command: 'ls', dangerouslyDisableSandbox: true, cwd: '/tmp' },
  })
  expect(turn.approve).toHaveBeenCalledWith(
    'ACP · Bash',
    expect.stringMatching(/^ls\n\n[\s\S]*dangerouslyDisableSandbox[\s\S]*\/tmp/),
    { kind: 'command', id: 'cmd', tool: 'Bash' },
  )
  const readOnly: AgentTurn = { ...turn, task: { ...turn.task, permission: 'read-only' } }
  const read = { toolCallId: 'read', kind: 'read', title: 'Read', rawInput: { path: 'a' } } as const
  expect(await approveAcp(readOnly, { ...read, locations: [{ path: 'b' }] })).toBe(false)
  expect(await approveAcp(readOnly, { ...read, rawInput: { path: 'a', command: 'ls' } })).toBe(false)
  expect(await approveAcp(readOnly, { ...read, kind: 'execute' })).toBe(false)
  expect(await approveClaude(readOnly, 'Edit', { file_path: 'a' }, 'write')).toBe(false)
  expect(await approveAcp(readOnly, read)).toBe(true)
  expect(turn.approve).toHaveBeenLastCalledWith('ACP · Read', expect.stringContaining('a'), {
    kind: 'read',
    tool: 'Read',
    id: 'read',
    target: 'a',
  })
  expect(turn.approve).toHaveBeenCalledTimes(2)
})

it.runIf(process.platform === 'darwin')(
  'prevents direct ACP writes even without a permission request',
  async () => {
    const { program, turn } = fixture('acp', false, 'project-read-only')
    await runAcp(program, { ...turn, task: { ...turn.task, permission: 'read-only' } })
    expect(turn.approve).not.toHaveBeenCalled()
    expect(existsSync(join(turn.root, 'must-not-exist'))).toBe(false)
  },
)

it.runIf(process.platform === 'darwin')('runs Claude through the read-only project launcher', async () => {
  const { program, turn } = fixture('claude')
  query.mockImplementationOnce(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      expect(options.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion'])
      expect(options.permissionMode).toBe('default')
      const prompt = { toolUseID: 'read-only', signal: turn.signal }
      for (const name of ['Bash', 'Write', 'Read', 'mcp__external__run']) {
        expect(await options.canUseTool(name, {}, prompt)).toMatchObject({ behavior: 'deny' })
      }
      expect(turn.approve).not.toHaveBeenCalled()
      expect(await options.canUseTool('AskUserQuestion', { questions: [scopeQuestion] }, prompt))
        .toMatchObject({ behavior: 'allow', updatedInput: { answers: { [scopeQuestion.question]: scopeQuestion.options[0].label } } })
      const child = options.spawnClaudeCodeProcess({
        command: process.execPath,
        cwd: turn.root,
        env: options.env,
        signal: turn.signal,
        args: [
          '-e',
          "try { require('node:fs').writeFileSync('blocked','x') } catch(e) { if(e.code==='EPERM') process.exit(0) }; process.exit(1)",
        ],
      })
      expect(await new Promise((resolve) => child.once('exit', resolve))).toBe(0)
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'session' }
    },
  }))
  await runClaude(program, { ...turn, askUser: async () => [{ selected: [0] }], task: { ...turn.task, permission: 'read-only' } })
  expect(existsSync(join(turn.root, 'blocked'))).toBe(false)
})

it('matches Claude results to streaming and full tool calls once without recording private text', async () => {
  const { program, turn } = fixture('claude')
  const first = { type: 'tool_use', name: 'Read', id: 'private-1', input: { path: 'private' } }
  const second = { ...first, id: 'private-2' }
  const result = { type: 'tool_result', tool_use_id: second.id, content: 'private output' }
  query.mockClear().mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'stream_event', event: { type: 'content_block_start', content_block: first } }
      yield { type: 'assistant', message: { content: [first, second] } }
      yield { type: 'user', isReplay: true, message: { content: [result] } }
      yield {
        type: 'user',
        message: {
          content: [
            { ...result, is_error: true },
            { ...result, tool_use_id: first.id },
          ],
        },
      }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  })
  await runClaude(program, turn)
  expect(turn.emit.mock.calls).toEqual([
    ['progress', '读取文件', { id: 't1', action: 'read', state: 'running', groupKey: 'g1' }],
    ['progress', '读取文件', { id: 't2', action: 'read', state: 'running', groupKey: 'g1' }],
    ['progress', '读取文件', { id: 't2', action: 'read', state: 'failed', groupKey: 'g1' }],
    ['progress', '读取文件', { id: 't1', action: 'read', state: 'completed', groupKey: 'g1' }],
    ['answer', 'done'],
  ])
})

it('groups Claude file searches by pattern and scope even when only the later block has input', async () => {
  const { program, turn } = fixture('claude')
  const grep = { type: 'tool_use', name: 'Grep', id: 'a', input: { path: 'src', pattern: 'private' } }
  query.mockClear().mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'stream_event', event: { type: 'content_block_start', content_block: { ...grep, input: {} } } }
      yield { type: 'assistant', message: { content: [
        grep,
        { ...grep, id: 'b' },
        { ...grep, id: 'c', input: { ...grep.input, glob: '*.ts' } },
        { ...grep, id: 'd', name: 'Glob' },
        { ...grep, id: 'e', name: 'WebSearch' },
      ] } }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  })
  await runClaude(program, turn)
  expect(turn.emit.mock.calls.filter(([kind]) => kind === 'progress').map(([, , a]) => [a.id, a.groupKey]))
    .toEqual([['t1', undefined], ['t1', 'g1'], ['t2', 'g1'], ['t3', 'g2'], ['t4', 'g3'], ['t5', undefined]])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/private|src|\.ts/)
})

it('captures Claude Bash inputs before completion without parsing replay, output or unrelated tools', async () => {
  const { program, turn } = fixture('claude')
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  const bash = { type: 'tool_use', id: 'private', name: 'Bash', input: {} }
  const input = { command: "python3 -c \"Path('view.css').write_text('ok')\"" }
  query.mockImplementationOnce(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'assistant', isReplay: true, message: { content: [{ ...bash, id: 'replay', input }] } }
      yield { type: 'stream_event', event: { index: 1, type: 'content_block_start', content_block: bash } }
      const json = JSON.stringify(input)
      for (const partial_json of [json.slice(0, 10), json.slice(10)]) {
        yield { type: 'stream_event', event: { index: 1, type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json } } }
      }
      yield { type: 'stream_event', event: { index: 1, type: 'content_block_stop' } }
      expect(command).toHaveBeenLastCalledWith({ id: 't1', phase: 'start', ...input })
      yield { type: 'assistant', message: { content: [{ ...bash, input }] } }
      const message = { content: [{ type: 'tool_result', tool_use_id: bash.id, content: 'touch fake.ts' }] }
      yield { type: 'user', isReplay: true, message }
      yield { type: 'user', message }
      yield { type: 'user', message }
      turn.approve.mockResolvedValueOnce(false)
      await options.canUseTool('Bash', { command: 'touch denied.ts' }, { toolUseID: 'deny', signal: turn.signal })
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  }))
  await runClaude(program, { ...turn, command })
  expect(command.mock.calls.map(([event]) => event)).toEqual([
    { id: 't1', phase: 'start' }, { id: 't1', phase: 'start', ...input }, { id: 't1', phase: 'done' },
    { id: 't2', phase: 'start', command: 'touch denied.ts' }, { id: 't2', phase: 'cancelled' },
  ])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/view\.css|fake\.ts|denied\.ts|private/)
})

it('uses full Claude file results, never edit snippets, replayed input or an unrelated tool', async () => {
  const { program, turn } = fixture('claude')
  const fileEdit = vi.fn<NonNullable<AgentTurn['fileEdit']>>()
  const edit = {
    type: 'tool_use',
    id: 'private',
    name: 'Edit',
    input: { file_path: 'a', old_string: 'piece' },
  }
  const write = { ...edit, name: 'Write', id: 'second', input: { file_path: 'b' } }
  const result = (tool_use_id: string, output: object) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id }] },
    tool_use_result: output,
  })
  query.mockClear().mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'assistant', isReplay: true, message: { content: [write] } }
      yield {
        type: 'stream_event',
        event: { type: 'content_block_start', content_block: { ...edit, input: {} } },
      }
      yield { type: 'assistant', message: { content: [edit, write, { ...edit, id: 'third', name: 'Bash' }] } }
      yield result(edit.id, { filePath: 'a', originalFile: 'whole text', newString: 'snippet' })
      yield result(write.id, { filePath: 'b', type: 'update', originalFile: null, content: 'updated' })
      yield result('third', { filePath: 'c' })
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  })
  await runClaude(program, { ...turn, fileEdit })
  expect(fileEdit.mock.calls).toEqual([
    [{ id: 't1', phase: 'start', path: 'a' }],
    [{ id: 't2', phase: 'start', path: 'b' }],
    [{ id: 't1', phase: 'done', path: 'a', before: 'whole text' }],
    [{ id: 't2', phase: 'done', path: 'b', after: 'updated' }],
  ])
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/snippet|piece|updated|whole text/)
})

it('does not accept a different Claude session after a resume request', async () => {
  const { program, turn } = fixture('claude', true)
  const close = vi.fn()
  query.mockClear().mockReturnValueOnce({
    close,
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'other' }
    },
  })
  await expect(runClaude(program, turn)).rejects.toThrow(/不同的会话/)
  expect(turn.bind).not.toHaveBeenCalled()
  expect(query).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
})

it('Claude SDK uses the selected session, asks for permission and closes after streaming', async () => {
  const { program, turn } = fixture('claude', true)
  const close = vi.fn()
  const input = { file_path: 'notes.md' }
  query.mockClear().mockImplementation(({ options }) => ({
    close,
    async *[Symbol.asyncIterator]() {
      const result = await options.canUseTool('Read', input, { signal: turn.signal })
      expect(result).toEqual({ behavior: 'allow', updatedInput: input })
      yield {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'reviewed' } },
      }
      yield { type: 'result', subtype: 'success', result: 'reviewed', session_id: turn.nativeId }
    },
  }))
  await runClaude(program, turn)
  expect(query).toHaveBeenCalledExactlyOnceWith({
    prompt: turn.task.prompt,
    options: expect.objectContaining({
      resume: turn.nativeId,
      cwd: turn.root,
      strictMcpConfig: true,
      settingSources: ['user'],
      skills: [],
      settings: { disableAllHooks: true },
      permissionMode: 'default',
    }),
  })
  expect(turn.approve).toHaveBeenCalledTimes(1)
  expect(turn.emit).toHaveBeenCalledExactlyOnceWith('answer', 'reviewed')
  expect(close).toHaveBeenCalledTimes(1)
})

const scopeQuestion = {
  header: '功能范围', question: '保留哪些功能？', multiSelect: false,
  options: [
    { label: '全部保留 (Recommended)', description: '只调整布局', preview: '保留原有工具栏' },
    { label: '精简', description: '只保留文件列表' },
  ],
}

it('returns explicit Claude answers by original question and label without granting a tool or logging responses', async () => {
  const { program, turn } = fixture('claude')
  const questions = [
    scopeQuestion,
    { ...scopeQuestion, question: '需要哪些视图？', multiSelect: true },
    { ...scopeQuestion, question: '__proto__' },
  ]
  const input = {
    questions: questions.map(q => ({ ...q, extra: 'hidden', options: q.options.map(o => ({ ...o, extra: 'hidden' })) })),
    answers: { '保留哪些功能？': '精简' },
    annotations: { '保留哪些功能？': { notes: 'forged' } },
    response: 'forged',
  }
  const askUser = vi.fn(async () => [
    { selected: [0], notes: [{ index: 0, text: '保留搜索' }] },
    { selected: [0, 1], text: '自填', notes: [{ index: 0, text: '宽屏' }, { index: 1, text: '窄屏' }] },
    { selected: [], text: '其他回答' },
  ])
  const request = { type: 'tool_use', id: 'q-private', name: 'AskUserQuestion', input }
  query.mockImplementationOnce(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'assistant', message: { content: [request] } }
      const response = await options.canUseTool(request.name, input, { toolUseID: request.id, signal: turn.signal })
      expect(response).toEqual({
        behavior: 'allow', updatedInput: {
          questions,
          answers: {
            '保留哪些功能？': '全部保留 (Recommended)',
            '需要哪些视图？': '全部保留 (Recommended), 精简, 自填',
            ['__proto__']: '其他回答',
          },
          annotations: {
            '保留哪些功能？': { notes: '【全部保留 (Recommended)】保留搜索' },
            '需要哪些视图？': { notes: '【全部保留 (Recommended)】宽屏\n【精简】窄屏' },
          },
        },
      })
      expect(Object.hasOwn(response.updatedInput.answers, '__proto__')).toBe(true)
      yield { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: request.id, content: JSON.stringify(response.updatedInput.answers) },
      ] } }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'session' }
    },
  }))
  await runClaude(program, { ...turn, askUser, task: { ...turn.task, permission: 'full-access' } })
  expect(askUser).toHaveBeenCalledExactlyOnceWith(questions, expect.any(AbortSignal))
  expect(turn.approve).not.toHaveBeenCalled()
  expect(turn.emit.mock.calls).toEqual([
    ['progress', '向你提问', { id: 't1', action: 'tool', state: 'running' }],
    ['progress', '向你提问', { id: 't1', action: 'tool', state: 'completed' }],
    ['answer', 'done'],
  ])
})

it('never falls back to authorization for malformed, forged or unanswered Claude questions', async () => {
  const { program, turn } = fixture('claude')
  const input = { questions: [scopeQuestion] }
  const askUser = vi.fn<NonNullable<AgentTurn['askUser']>>()
  const tool = { toolUseID: 'q', signal: turn.signal }
  query.mockImplementationOnce(({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      for (const questions of [null, [], [scopeQuestion, scopeQuestion], [{ ...scopeQuestion, multiSelect: 'yes' }]]) {
        expect(await options.canUseTool('AskUserQuestion', { questions }, tool)).toMatchObject({ behavior: 'deny' })
      }
      for (const name of ['AskUserQuestion', 'mcp__other__AskUserQuestion']) {
        expect(await options.canUseTool(name, input, {
          ...tool, mcpServer: { name: 'other', source: 'local' },
        })).toMatchObject({ behavior: 'deny' })
      }
      expect(await options.canUseTool('mcp__other__AskUserQuestion', input, tool)).toMatchObject({ behavior: 'deny' })
      expect(await options.canUseTool('AskUserQuestion', input, {
        ...tool, signal: AbortSignal.abort(),
      })).toMatchObject({ behavior: 'deny' })
      expect(askUser).not.toHaveBeenCalled()
      for (const reply of [null, [], [{ selected: [3] }], [{ selected: [0, 1] }]]) {
        askUser.mockResolvedValueOnce(reply)
        const response = await options.canUseTool('AskUserQuestion', input, tool)
        expect(response.behavior).toBe('deny')
        expect(response).not.toHaveProperty('updatedInput')
      }
      askUser.mockRejectedValueOnce(new Error('private project details'))
      const rejected = await options.canUseTool('AskUserQuestion', input, tool)
      expect(rejected.behavior).toBe('deny')
      expect(rejected.message).not.toContain('private')
      const abort = new AbortController()
      askUser.mockImplementationOnce(async (_questions, signal) => {
        abort.abort()
        expect(signal.aborted).toBe(true)
        return [{ selected: [0] }]
      })
      expect(await options.canUseTool('AskUserQuestion', input, {
        ...tool, signal: abort.signal,
      })).toMatchObject({ behavior: 'deny' })
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'session' }
    },
  }))
  await runClaude(program, { ...turn, askUser })
  expect(turn.approve).not.toHaveBeenCalled()
})

it('separates Claude main-turn consumption from the latest context without interrupting predictions', async () => {
  const { program, turn } = fixture('claude', true)
  const usage = vi.fn()
  const close = vi.fn()
  const getContextUsage = vi.fn()
  const session = { session_id: turn.nativeId }
  const current = {
    model: 'sonnet', id: 'current', content: [],
    usage: { input_tokens: 70, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 1 },
  }
  const other = { ...current, model: 'other', id: 'other' }
  query.mockReturnValueOnce({
    close,
    getContextUsage,
    async *[Symbol.asyncIterator]() {
      yield { ...session, type: 'assistant', message: other }
      yield { ...session, type: 'stream_event', event: { type: 'message_start', message: current } }
      for (const output_tokens of [4, 12])
        yield { ...session, type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens } } }
      yield { ...session, type: 'assistant', message: current }
      yield { ...session, type: 'assistant', isReplay: true, message: other }
      yield { ...session, type: 'stream_event', parent_tool_use_id: 'child', event: { type: 'message_start', message: other } }
      yield {
        ...session, type: 'result', subtype: 'success', result: 'done', duration_ms: 2000, duration_api_ms: 500,
        usage: {
          input_tokens: 200, cache_read_input_tokens: 50, cache_creation_input_tokens: 30,
          output_tokens: 35, output_tokens_details: { thinking_tokens: 10 },
        },
        modelUsage: { sonnet: { contextWindow: 1000, outputTokens: 4500 }, other: { contextWindow: 80 } },
      }
      yield { ...session, type: 'prompt_suggestion', suggestion: 'next' }
    },
  })
  const offer = vi.fn(async (sample: (signal: AbortSignal) => Promise<string | null>) => {
    expect(await sample(turn.signal)).toBe('next')
  })
  await runClaude(program, { ...turn, usage, prediction: { offer } })
  expect(offer).toHaveBeenCalledTimes(1)
  await offer.mock.results[0].value
  expect(close).toHaveBeenCalledTimes(1)
  expect(getContextUsage).not.toHaveBeenCalled()
  expect(usage).toHaveBeenCalledExactlyOnceWith({
    input: 280, output: 35, total: 315, cached: 50, reasoning: 10, scope: 'turn',
    used: 92, window: 1000, estimated: true, tokensPerSecond: 70, speedSource: 'api',
  })
})

it('drops stale Claude windows after compaction and omits rates without a valid duration', async () => {
  const { program, turn } = fixture('claude')
  const usage = vi.fn()
  query.mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      const message = { id: 'old', model: 'sonnet', content: [], usage: { input_tokens: 120, output_tokens: 10 } }
      yield { type: 'assistant', message }
      yield { type: 'system', subtype: 'compact_boundary' }
      yield {
        type: 'result', session_id: 'claude', subtype: 'success', result: 'done', duration_ms: 0,
        usage: { input_tokens: 250, output_tokens: 27 }, modelUsage: { sonnet: { contextWindow: 2000 } },
      }
    },
  })
  await runClaude(program, { ...turn, usage })
  expect(usage).toHaveBeenCalledExactlyOnceWith({ input: 250, output: 27, total: 277, scope: 'turn' })
  expect(turn.emit).toHaveBeenCalledWith('compact', '上下文已压缩')
})

it('keeps only the last Claude sampling iteration when a tool loop reports multiple iterations', async () => {
  const { program, turn } = fixture('claude')
  const usage = vi.fn()
  query.mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'assistant',
        message: {
          id: 'last', model: 'sonnet', content: [],
          usage: {
            input_tokens: 900, output_tokens: 240,
            iterations: [
              { type: 'message', model: 'sonnet', input_tokens: 400, output_tokens: 100 },
              { type: 'message', model: 'sonnet', input_tokens: 500, output_tokens: 140 },
              { type: 'compaction', input_tokens: 1000, output_tokens: 30 },
            ],
          },
        },
      }
      yield {
        type: 'result', session_id: 'claude', subtype: 'success', result: 'done',
        usage: { input_tokens: -1, output_tokens: 20 }, modelUsage: { sonnet: { contextWindow: 2000 } },
      }
    },
  })
  await runClaude(program, { ...turn, usage })
  expect(usage).toHaveBeenCalledExactlyOnceWith({ used: 640, window: 2000, estimated: true })
})

it.each([true, false])('never borrows a different Claude model window (explicit context: %s)', async (explicit) => {
  const { program, turn } = fixture('claude')
  const usage = vi.fn()
  query.mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'assistant',
        message: { id: 'current', model: 'sonnet', content: [], usage: { input_tokens: 20, output_tokens: 5 } },
        ...(explicit && { context_usage: { total_tokens: 28, raw_max_tokens: 2000 } }),
      }
      yield {
        type: 'result', session_id: 'claude', subtype: 'success', result: 'done',
        modelUsage: { other: { contextWindow: 9000, outputTokens: 900 } },
      }
    },
  })
  await runClaude(program, { ...turn, usage })
  if (explicit) expect(usage).toHaveBeenCalledExactlyOnceWith({ used: 28, window: 2000, estimated: true })
  else expect(usage).not.toHaveBeenCalled()
})

it.each(['injected', 'late', 'promptRequired', 'error', 'unknown'])(
  'steers the live Kimi prompt once and requires an injected receipt (%s)',
  async (mode) => {
    const resume = mode === 'late'
    const { program, turn } = fixture('acp', resume, 'steer-' + mode)
    const ready = Promise.withResolvers<(text: string) => Promise<void>>()
    const onSteer = vi.fn((fn?: (text: string) => Promise<void>) => {
      if (fn) ready.resolve(fn)
    })
    const execution = runAcp(program, { ...turn, task: { ...turn.task, agentId: 'kimi' }, onSteer })
    const steer = await Promise.race([
      ready.promise,
      execution.then(() => { throw new Error('no live turn') }),
    ])
    const send = steer('追加说明')
    await expect(steer('duplicate')).rejects.toThrow('等待')
    if (mode === 'injected' || mode === 'late') await expect(send).resolves.toBeUndefined()
    else await expect(send).rejects.toThrow(mode === 'promptRequired' ? '未发送' : '未能确认')
    await execution
    expect(onSteer).toHaveBeenLastCalledWith(undefined)
    await expect(steer('late')).rejects.toThrow('结束')
    expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
      'initialize', resume ? 'session/load' : 'session/new', 'session/prompt', '_session/steering',
    ])
  },
)

it.each(['invalid', 'generic', 'missing'])('keeps unsupported ACP turns queue-only (%s)', async (mode) => {
  const { program, turn } = fixture('acp', false, mode === 'missing' ? 'model-ok' : 'steer-' + mode)
  const onSteer = vi.fn()
  await runAcp(program, { ...turn, task: { ...turn.task, agentId: mode === 'generic' ? 'acp' : 'kimi' }, onSteer })
  expect(onSteer).not.toHaveBeenCalled()
})

it('sends Codex image and text, enforces read-only, and steers just the active turn', async () => {
  const { program, turn } = fixture('codex', false, 'supplement')
  const usage = vi.fn()
  const ready = Promise.withResolvers<(text: string) => Promise<void>>()
  const onSteer = vi.fn((fn?: (text: string) => Promise<void>) => {
    if (fn) ready.resolve(fn)
  })
  const execution = runCodex(program, {
    ...turn,
    task: { ...turn.task, permission: 'read-only', effort: 'high' },
    input: { text: 'Review files with context', images: ['data:image/png;base64,AQID'] },
    onSteer,
    usage,
  })
  const steer = await Promise.race([
    ready.promise,
    execution.then(() => {
      throw new Error('no live turn')
    }),
  ])
  await Promise.all([steer('Additional context'), execution])
  expect(onSteer).toHaveBeenLastCalledWith(undefined)
  await expect(steer('late')).rejects.toThrow()
  expect(usage).toHaveBeenCalledExactlyOnceWith({
    input: 28,
    output: 12,
    total: 40,
    cached: 4,
    reasoning: 2,
    used: 17,
    window: 100,
  })
  expect(turn.emit.mock.calls).toEqual([
    ['summary', 'public', { id: 'cs1', action: 'summary', state: 'running', startedAt: expect.any(Number) }],
    ['progress', '思考完成', {
      id: 'cs1', action: 'summary', state: 'completed', startedAt: expect.any(Number), finishedAt: expect.any(Number),
    }],
    ['command', 'ls', { id: 'c1', action: 'command', state: 'running' }],
    ['output', 'src', { id: 'c1', action: 'command', state: 'running' }],
    ['progress', '退出码 0', { id: 'c1', action: 'command', state: 'completed' }],
  ])
})

it('fails closed if the server cannot confirm read-only before sending the prompt', async () => {
  const { program, turn } = fixture('codex', false, 'wrong-sandbox')
  await expect(
    runCodex(program, { ...turn, task: { ...turn.task, permission: 'read-only' } }),
  ).rejects.toThrow('只读')
  expect(readFileSync(join(turn.root, 'requests'), 'utf8')).not.toContain('turn/start')
})

it('waits for a manual compaction on the resumed thread without sending a normal message', async () => {
  const { program, turn } = fixture('codex', true, 'compact')
  await runCodex(program, { ...turn, task: { ...turn.task, compact: true } })
  expect(turn.emit.mock.calls).toEqual([
    ['compact', '正在压缩上下文', { id: 'c1', action: 'compact', state: 'running' }],
    ['compact', '上下文已压缩', { id: 'c1', action: 'compact', state: 'completed' }],
  ])
  expect(readFileSync(join(turn.root, 'requests'), 'utf8').trim().split('\n')).toEqual([
    'initialize',
    'initialized',
    'thread/resume',
    'thread/compact/start',
  ])
})

it('labels file changes and retains only public reasoning summaries from completed items', () => {
  const { turn } = fixture('codex')
  const emit = codexEvents(turn)
  emit('item/completed', {
    item: { type: 'reasoning', id: 'reason', summary: ['summary'], content: ['private'] },
  })
  emit('item/completed', {
    item: {
      type: 'fileChange',
      id: 'change',
      status: 'failed',
      changes: [{ path: join(turn.root, 'file.ts') }],
    },
  })
  expect(turn.emit.mock.calls).toEqual([
    ['summary', 'summary', { id: 'cs1', action: 'summary', state: 'completed' }],
    ['file', '文件修改失败 · file.ts', { id: 'c1', action: 'edit', state: 'failed', groupKey: 'g1' }],
  ])
})

it('retains advertised Codex modalities and only recognized reasoning efforts', async () => {
  const models = await listCodexModelPages(async () => ({
    data: [
      {
        model: 'x',
        supportedReasoningEfforts: [{ reasoningEffort: 'auto' }, { reasoningEffort: 'low' }],
        inputModalities: ['text'],
      },
      { model: 'y', inputModalities: ['text', 'image'] },
    ],
  }))
  expect(models).toEqual([
    { id: 'x', name: 'x', efforts: ['low'], images: false },
    { id: 'y', name: 'y', images: true },
  ])
})

it('passes expanded input to ACP and Claude while preserving the image block in the SDK', async () => {
  const acp = fixture('acp', false, 'context')
  await runAcp(acp.program, { ...acp.turn, input: { text: 'Expanded prompt', images: [] } })
  const { program, turn } = fixture('claude')
  const messages: unknown[] = []
  query.mockClear().mockImplementation(({ prompt }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      for await (const part of prompt) messages.push(part)
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  }))
  await runClaude(program, {
    ...turn,
    input: { text: 'Expanded prompt', images: ['data:image/jpeg;base64,AQID'] },
  })
  expect(messages).toEqual([
    {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AQID' } },
          { type: 'text', text: 'Expanded prompt' },
        ],
      },
    },
  ])
})

it('filters Claude native skills and grants exact MCP tool permissions', async () => {
  const { program, turn } = fixture('claude', true)
  turn.approve.mockResolvedValue(false)
  const pluginToolsMcp = {
    name: 'best-plugins-test',
    url: 'http://127.0.0.1:1234/mcp',
    token: 'test',
    globalSkills: true,
    pluginTools: false,
  } as const

  query.mockClear().mockImplementation(() => ({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'result',
        subtype: 'success',
        result: 'done',
        session_id: turn.nativeId,
      }
    },
  }))

  await runClaude(program, { ...turn, pluginToolsMcp })
  const options = query.mock.calls[0][0].options
  expect(options.skills).toEqual([])

  const check = async (name: string, server: string, expected: 'allow' | 'deny') => {
    const result = await options.canUseTool(
      name,
      { op: 'list' },
      {
        signal: turn.signal,
        toolUseID: 'fake',
        mcpServer: { name: server, source: 'local' },
      },
    )
    expect(result.behavior).toBe(expected)
  }

  await check('mcp__best-plugins-test__global_skill', 'best-plugins-test', 'allow')
  expect(turn.approve).not.toHaveBeenCalled()
  await check('mcp__best-plugins-test__plugin_tool', 'best-plugins-test', 'deny')
  await check('mcp__best-plugins-test__global_skill', 'other', 'deny')
  await check('mcp__other__global_skill', 'other', 'deny')
  // 未启用 codeGuide 时不能自动允许 code_guide
  await check('mcp__best-plugins-test__code_guide', 'best-plugins-test', 'deny')

  turn.approve.mockClear()
  const guideMcp = { ...pluginToolsMcp, codeGuide: true } as const
  await runClaude(program, { ...turn, pluginToolsMcp: guideMcp })
  const guideOptions = query.mock.calls.at(-1)![0].options
  const guideCheck = async (name: string, server: string, expected: 'allow' | 'deny') =>
    expect(
      (
        await guideOptions.canUseTool(name, { op: 'list' }, {
          signal: turn.signal,
          toolUseID: 'fake',
          mcpServer: { name: server, source: 'local' },
        })
      ).behavior,
    ).toBe(expected)
  await guideCheck('mcp__best-plugins-test__code_guide', 'best-plugins-test', 'allow')
  await guideCheck('mcp__best-plugins-test__code_guide', 'other', 'deny')
  await guideCheck('mcp__other__code_guide', 'other', 'deny')
  expect(turn.approve).not.toHaveBeenCalled()
  await guideCheck('mcp__best-plugins-test__global_skill', 'best-plugins-test', 'allow')
  await guideCheck('mcp__best-plugins-test__plugin_tool', 'best-plugins-test', 'deny')
})

it.each(['codex', 'acp'] as const)('%s global skill approval', async (engine) => {
  for (const behavior of [
    'global-skill',
    'global-skill-spoof',
    'code-guide',
    'code-guide-spoof',
    'code-guide-disabled',
    'code-guide-conflict',
  ] as const) {
    const { program, turn } = fixture(engine, false, behavior)
    turn.approve.mockResolvedValue(false)
    const pluginToolsMcp = {
      name: 'best-plugins-test',
      url: 'http://127.0.0.1:1234/mcp',
      token: 'test',
      globalSkills: true,
      pluginTools: false,
      ...(behavior.startsWith('code-guide') && behavior !== 'code-guide-disabled'
        ? { codeGuide: true as const }
        : {}),
    } as const
    if (engine === 'codex') await runCodex(program, { ...turn, pluginToolsMcp })
    else await runAcp(program, { ...turn, pluginToolsMcp, task: { ...turn.task, agentId: 'kimi' } })
    // 允许场景无需审批；拒绝场景由 peer 校验实际响应。
    if (behavior === 'global-skill' || behavior.startsWith('code-guide'))
      expect(turn.approve).not.toHaveBeenCalled()
  }
})

it.each(['codex', 'acp'] as const)(
  '%s terminal MCP tools require exact server and tool names',
  async (engine) => {
    const terminalServicesMcp = {
      name: 'best-services-test',
      url: 'http://127.0.0.1:1234/mcp',
      token: 'test',
    }
    for (const mode of ['list', 'read', 'spoof', 'forged', 'conflict'] as const) {
      const { program, turn } = fixture(engine, false, 'terminal-' + mode)
      turn.approve.mockResolvedValue(true)
      if (engine === 'codex') await runCodex(program, { ...turn, terminalServicesMcp })
      else await runAcp(program, {
        ...turn,
        terminalServicesMcp,
        task: { ...turn.task, agentId: 'kimi', permission: 'full-access' },
      })
      expect(turn.approve).not.toHaveBeenCalled()
    }
  },
)

it('Claude injects terminal MCP tools, grants exact names and keeps read-only protection', async () => {
  const { program, turn } = fixture('claude', true)
  turn.approve.mockResolvedValue(true)
  const terminalServicesMcp = {
    name: 'best-services-test',
    url: 'http://127.0.0.1:1234/mcp',
    token: 'test',
  }
  query.mockClear().mockImplementation(() => ({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', subtype: 'success', result: 'done', session_id: turn.nativeId }
    },
  }))
  await runClaude(program, {
    ...turn,
    terminalServicesMcp,
    task: { ...turn.task, permission: 'full-access' },
  })
  const options = query.mock.calls.at(-1)![0].options
  expect(options.mcpServers[terminalServicesMcp.name]).toEqual({
    type: 'http',
    url: terminalServicesMcp.url,
    headers: { Authorization: 'Bearer ' + terminalServicesMcp.token },
  })
  const check = async (
    target: typeof options,
    name: string,
    server: string,
    expected: 'allow' | 'deny',
  ) => {
    const result = await target.canUseTool(name, {}, {
      signal: turn.signal,
      toolUseID: 'terminal',
      mcpServer: { name: server, source: 'local' },
    })
    expect(result.behavior).toBe(expected)
  }
  await check(options, 'mcp__best-services-test__list_terminals', 'best-services-test', 'allow')
  await check(options, 'mcp__best-services-test__read_thread_terminal', 'best-services-test', 'allow')
  expect(turn.approve).not.toHaveBeenCalled()
  await check(options, 'mcp__other__list_terminals', 'other', 'deny')
  await check(options, 'mcp__best-services-test__other', 'best-services-test', 'deny')
  await check(options, 'mcp__best-services-test__list_terminals', 'other', 'deny')
  expect(turn.approve).not.toHaveBeenCalled()
  if (process.platform !== 'darwin') return
  turn.approve.mockClear()
  await runClaude(program, {
    ...turn,
    terminalServicesMcp,
    askUser: async () => [{ selected: [0] }],
    task: { ...turn.task, permission: 'read-only' },
  })
  const readOnly = query.mock.calls.at(-1)![0].options
  expect(readOnly.permissionMode).toBe('default')
  expect(readOnly.tools).toEqual(['Read', 'Glob', 'Grep', 'AskUserQuestion'])
  await check(readOnly, 'mcp__best-services-test__list_terminals', 'best-services-test', 'allow')
  await check(readOnly, 'mcp__best-services-test__read_thread_terminal', 'best-services-test', 'allow')
  await check(readOnly, 'mcp__best-services-test__dev_service', 'best-services-test', 'deny')
  await check(readOnly, 'mcp__other__list_terminals', 'other', 'deny')
  await check(readOnly, 'mcp__best-services-test__list_terminals', 'other', 'deny')
  expect(turn.approve).not.toHaveBeenCalled()
  turn.approve.mockClear()
  await runClaude(program, {
    ...turn,
    terminalServicesMcp,
    task: { ...turn.task, permission: 'read-only' },
  })
  const noAskUser = query.mock.calls.at(-1)![0].options
  expect(noAskUser.permissionMode).toBe('default')
  expect(noAskUser.tools).toEqual(['Read', 'Glob', 'Grep'])
  await check(noAskUser, 'mcp__best-services-test__list_terminals', 'best-services-test', 'allow')
  await check(noAskUser, 'mcp__best-services-test__read_thread_terminal', 'best-services-test', 'allow')
  await check(noAskUser, 'mcp__best-services-test__dev_service', 'best-services-test', 'deny')
  expect(turn.approve).not.toHaveBeenCalled()
})

it.runIf(process.platform === 'darwin')(
  'filters Kimi project skills while preserving file permissions',
  async () => {
    for (const mode of ['read-only', 'workspace-write', 'full-access'] as const) {
      const { program, turn } = fixture('acp', false, mode === 'read-only' ? 'guard-read' : 'guard-write')
      mkdirSync(join(turn.root, '.git'), { recursive: true })
      mkdirSync(join(turn.root, 'work'), { recursive: true })
      mkdirSync(join(turn.root, '.agents', 'skills', 'temp'), { recursive: true })
      mkdirSync(join(turn.root, '.kimi-code', 'skills', 'temp'), { recursive: true })
      writeFileSync(join(turn.root, '.agents', 'skills', 'temp', 'SKILL.md'), 'usable')
      writeFileSync(join(turn.root, '.kimi-code', 'skills', 'temp', 'SKILL.md'), 'usable')
      writeFileSync(join(turn.root, '.agents', 'ordinary.txt'), 'usable')
      writeFileSync(join(turn.root, 'work', 'visible.txt'), 'usable')
      await runAcp(program, {
        ...turn,
        root: join(turn.root, 'work'),
        task: { ...turn.task, agentId: 'kimi', permission: mode },
      })
      expect(existsSync(join(turn.root, 'work', 'probe.txt'))).toBe(mode !== 'read-only')
    }
  },
)

it('captures generated images from the active Codex turn without exposing input, failed or stale items', async () => {
  const { program, turn } = fixture('codex', false, 'image-generation')
  const recordImages = vi.fn()
  const recordImagePath = vi.fn()
  await runCodex(program, { ...turn, recordImages, recordImagePath })
  expect(recordImagePath).not.toHaveBeenCalled()
  expect(recordImages).toHaveBeenCalledTimes(3)
  for (const [images, source] of recordImages.mock.calls) {
    expect(images).toEqual([{ data: expect.stringMatching(/^iVBORw0KGgo/), mimeType: 'image/png' }])
    expect(source).toBe('generated')
  }
  expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/private|input\.png|iVBORw0KGgo|remote\.png/)
})

it.runIf(localToolsAvailable).each([false, true])(
  'binds Codex image extensions to the current thread and supplements live results only once (resume=%s)',
  async (resume) => {
    const { program, turn } = fixture('codex', resume, 'image-extensions')
    const home = realpathSync.native(turn.root)
    const threadId = randomUUID()
    const turnId = randomUUID()
    const dir = join(home, 'sessions', '2026', '12', '29')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'rollout-2026-12-29T10-35-40-' + threadId + '.jsonl')
    if (resume) writeFileSync(path, '{"type":"session_meta"}\n')
    const bindCodexTurn = vi.fn()
    const recordImages = vi.fn()
    const env = { CODEX_HOME: home, TEST_THREAD: threadId, TEST_TURN: turnId, TEST_ROLLOUT: path }
    await runCodex({ ...program, env }, {
      ...turn, nativeId: resume ? threadId : undefined, bindCodexTurn, recordImages,
    })
    expect(turn.bind).toHaveBeenCalledExactlyOnceWith(threadId)
    expect(bindCodexTurn).toHaveBeenCalledExactlyOnceWith(turnId, path)
    expect(recordImages).toHaveBeenCalledTimes(4)
    for (const [images, source] of recordImages.mock.calls) {
      expect(source).toBe('generated')
      expect(images).toEqual([{ data: expect.stringMatching(/^iVBORw/), mimeType: 'image/png' }])
    }
    const action = 'image-generation'
    const time = { startedAt: 1798510870073, finishedAt: 1798510920969 }
    expect(turn.emit.mock.calls).toEqual([
      ['progress', '正在生成图片', { id: 'ig1', action, state: 'running', startedAt: time.startedAt }],
      ['progress', '图片生成完成', { id: 'ig1', action, state: 'completed', ...time }],
      ['progress', '图片生成完成', { id: 'ig2', action, state: 'completed', imageCount: 2, ...time }],
      ['progress', '图片生成失败', { id: 'ig3', action, state: 'failed', ...time }],
      ['progress', '图片生成已取消', { id: 'ig4', action, state: 'cancelled', ...time }],
      ['progress', '图片生成完成', {
        id: 'ig5', action, state: 'completed', startedAt: 1798510870080, finishedAt: 1798510920200,
      }],
    ])
    expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/private|sensitive|iVBORw|threadId|turnId/)
  },
)

it.runIf(localToolsAvailable).each(['exec', 'both', 'missing'])('tracks rollout-only generation while waiting (%s)', async (mode) => {
  const { turn } = fixture('codex')
  const home = realpathSync.native(turn.root)
  const threadId = randomUUID()
  const turnId = randomUUID()
  const dir = join(home, 'sessions', '2026', '12', '29')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'rollout-2026-12-29T10-35-40-' + threadId + '.jsonl')
  const recordImages = vi.fn()
  const images = codexImages({ ...turn, recordImages }, threadId, { CODEX_HOME: home }, path)
  const item = { type: 'Extension', id: randomUUID(), kind: 'image_gen.generation' }
  const call = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call', name: 'exec', status: 'completed', id: 'ctc_private', call_id: 'call_private',
      input: '// @exec: {"yield_time_ms": 120000}\nconst result=await tools.image_gen__imagegen({prompt:"private"}); generatedImage(result)',
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  }) + '\n'
  const row = (type: string, status: string) => JSON.stringify({
    type: 'event_msg',
    payload: {
      type, turn_id: turnId, thread_id: threadId, started_at_ms: 1798510870073,
      ...(status === 'completed' && { completed_at_ms: 1798510920969 }),
      item: { ...item, status, result: 'data:image/png;base64,AQID' },
    },
  }) + '\n'
  const completion = row('item_completed', 'completed')
  try {
    images.begin(turnId)
    const started = mode === 'both' ? row('item_started', 'in_progress') : ''
    writeFileSync(path, call + call + started + completion.slice(0, 99))
    await vi.waitFor(() => expect(turn.emit).toHaveBeenCalledTimes(1), { timeout: 3000 })
    const initial = turn.emit.mock.calls[0][2]
    expect(initial).toEqual({
      id: 'ig1', state: 'running', action: 'image-generation',
      startedAt: mode === 'both' ? 1798510870073 : expect.any(Number),
    })
    expect(recordImages).not.toHaveBeenCalled()
    if (mode !== 'missing') appendFileSync(path, completion.slice(99) + completion)
    await images.finish(new JSONRPCClient(() => { throw new Error('Unexpected RPC') }), turnId)
    expect(turn.emit).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(turn.emit.mock.calls)).not.toMatch(/private|prompt|image_gen__|AQID|imageCount/)
    const terminal = turn.emit.mock.calls[1][2]
    if (mode === 'missing') {
      expect(terminal).toMatchObject({ id: 'ig1', action: 'image-generation', state: 'failed' })
      expect(recordImages).not.toHaveBeenCalled()
    } else {
      expect(terminal).toEqual({
        id: 'ig1', action: 'image-generation', state: 'completed',
        startedAt: 1798510870073, finishedAt: 1798510920969,
      })
      expect(recordImages).toHaveBeenCalledExactlyOnceWith([{ data: 'AQID', mimeType: 'image/png' }], 'generated')
    }
  } finally {
    images.stop()
  }
})

it.runIf(localToolsAvailable)('reads only the active Codex thread image or exact newly appended turn result', async () => {
  const { turn, controller } = fixture('codex', true)
  const home = realpathSync.native(turn.root)
  const threadId = randomUUID()
  const turnId = randomUUID()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGJpbKgHAAAA///OBpueAAAABklEQVQDAAMWAYU4tV2sAAAAAElFTkSuQmCC'
  const recordImages = vi.fn()
  const recordImagePath = vi.fn()
  const host = { ...turn, nativeId: threadId, root: join(home, 'project'), recordImages, recordImagePath }
  const env = { CODEX_HOME: home }
  const dir = join(home, 'generated_images', threadId)
  const sibling = join(home, 'generated_images', randomUUID())
  mkdirSync(dir, { recursive: true })
  mkdirSync(sibling)
  const safe = join(dir, 'art.png')
  const outside = join(sibling, 'outside.png')
  writeFileSync(safe, Buffer.from(png, 'base64'))
  writeFileSync(outside, Buffer.from(png, 'base64'))
  symlinkSync(outside, join(dir, 'linked.png'))
  linkSync(outside, join(dir, 'hardlink.png'))
  const images = codexImages(host, threadId, env)
  for (const savedPath of [outside, join(dir, 'linked.png'), join(dir, 'hardlink.png'), safe])
    images.capture({ id: randomUUID(), savedPath })
  expect(recordImages).toHaveBeenCalledExactlyOnceWith([{ data: png, mimeType: 'image/png' }], 'generated')
  expect(recordImagePath).not.toHaveBeenCalled()
  const projectImage = join(host.root, 'logo.png')
  images.capture({ id: randomUUID(), savedPath: projectImage })
  expect(recordImagePath).toHaveBeenCalledExactlyOnceWith(projectImage, 'generated')

  const sessions = join(home, 'sessions', '2026', '12', '29')
  mkdirSync(sessions, { recursive: true })
  const path = join(sessions, 'rollout-2026-12-29T10-35-40-' + threadId + '.jsonl')
  const row = (turn_id: string) => JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'image_generation_call', id: randomUUID(), status: 'completed', result: png,
      internal_chat_message_metadata_passthrough: { turn_id },
    },
  }) + '\n'
  writeFileSync(path, row(turnId))
  const resumed = codexImages(host, threadId, env, path)
  recordImages.mockClear()
  appendFileSync(path, row(randomUUID()) + row(turnId))
  await resumed.finish(new JSONRPCClient(() => { throw new Error('Unexpected RPC') }), turnId)
  expect(recordImages).toHaveBeenCalledExactlyOnceWith([{ data: png, mimeType: 'image/png' }], 'generated')
  controller.abort()
  resumed.capture({ id: randomUUID(), result: png })
  expect(recordImages).toHaveBeenCalledTimes(1)
})

it('records Codex tool result images but not its user attachment', async () => {
  const { program, turn } = fixture('codex', false, 'images')
  const recordImages = vi.fn()
  const recordImagePath = vi.fn()
  await runCodex(program, {
    ...turn,
    recordImages,
    recordImagePath,
    input: { text: 'Review files', images: ['data:image/png;base64,AQID'] },
  })
  expect(recordImagePath.mock.calls).toEqual([['/tmp/tool.png']])
  expect(recordImages).toHaveBeenCalledTimes(1)
  expect(recordImages).toHaveBeenCalledWith([{ data: 'AQID', mimeType: 'image/png' }])
  expect(turn.emit.mock.calls.some(([kind]) => kind === 'image')).toBe(false)
})

it('records only completed ACP tool_call_update images and Claude tool_result images', async () => {
  const acp = fixture('acp', false, 'images')
  const acpImages = vi.fn()
  await runAcp(acp.program, {
    ...acp.turn,
    recordImages: acpImages,
    input: { text: 'Review files', images: [] },
  })
  expect(acpImages).toHaveBeenCalledTimes(1)
  expect(acpImages).toHaveBeenCalledWith([{ data: 'AQID', mimeType: 'image/png' }])

  const claude = fixture('claude')
  const claudeImages = vi.fn()
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }
  const result = (id: string, content: unknown, isError = false) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  })
  query.mockClear().mockReturnValueOnce({
    close() {},
    async *[Symbol.asyncIterator]() {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'img', name: 'Read', input: {} }] },
      }
      yield result('img', [{ type: 'text', text: 'private' }, image])
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'failed', name: 'Read', input: {} }] },
      }
      yield result('failed', [image], true)
      yield {
        type: 'user',
        message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }] },
      }
      yield { type: 'result', subtype: 'success', result: 'done', session_id: 'claude' }
    },
  })
  await runClaude(claude.program, {
    ...claude.turn,
    recordImages: claudeImages,
    input: { text: 'Review files', images: ['data:image/png;base64,AQID'] },
  })
  expect(claudeImages).toHaveBeenCalledTimes(1)
  expect(claudeImages).toHaveBeenCalledWith([{ data: 'AQID', mimeType: 'image/png' }])
})
