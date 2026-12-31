import type { AgentTurn } from '@best/agent-core'
import { expect, it, vi } from 'vitest'
import { codexCollab } from '../../../../../../src/main/agent/adapters/codex/collab'
import { codexEvents } from '../../../../../../src/main/agent/adapters/codex/events'

function capture() {
  const emit = vi.fn<AgentTurn['emit']>()
  const usage = vi.fn<NonNullable<AgentTurn['usage']>>()
  const fileEdit = vi.fn<NonNullable<AgentTurn['fileEdit']>>()
  const command = vi.fn<NonNullable<AgentTurn['command']>>()
  const turnDiff = vi.fn<NonNullable<AgentTurn['turnDiff']>>()
  const send = codexEvents({
    root: '/project',
    task: {
      id: 'task',
      projectId: 'project',
      conversationId: 'conversation',
      modelId: 'default',
      agentId: 'codex',
      prompt: 'check',
      status: 'running',
      createdAt: 0,
      changes: [],
      events: [],
    },
    history: [],
    signal: new AbortController().signal,
    active() {},
    bind() {},
    approve: async () => false,
    emit,
    usage,
    fileEdit,
    command,
    turnDiff,
  })
  return { send, usage, command, calls: emit.mock.calls, edits: fileEdit.mock.calls, diffs: turnDiff.mock.calls }
}

it('reports only live executable Codex commands and correlates their approval and result by item', () => {
  const { send, command } = capture()
  const type = 'commandExecution'
  const cmd = 'echo ok > file.ts'
  send('item/commandExecution/requestApproval', { itemId: 'first', command: ['/bin/zsh', '-lc', cmd], cwd: '/project' })
  send('item/started', { item: { id: 'first', type, command: cmd } })
  send('item/completed', { item: { id: 'late', type, command: 'touch late', exitCode: 2 } })
  send('item/completed', { item: { id: 'first', type, exitCode: 0, aggregatedOutput: 'touch ignored' } })
  send('item/completed', { item: { id: 'first', type, command: 'ignored' } })
  send('item/completed', { item: { id: 'third', type, status: 'declined' } })
  for (const id of ['read', 'search', 'listFiles']) {
    send('item/started', { item: { id, type, command: 'ignored', commandActions: [{ type: id }] } })
    send('item/completed', { item: { id, type, exitCode: 0 } })
  }
  send('item/started', { item: { id: 'unknown', type } })
  send('item/completed', { item: { id: 'unknown', type, commandActions: [{ type: 'read' }] } })
  expect(command.mock.calls.map(([event]) => event)).toEqual([
    { id: 'first', phase: 'start', command: cmd, cwd: '/project' },
    { id: 'first', phase: 'start', command: cmd },
    { id: 'late', phase: 'failed', command: 'touch late' },
    { id: 'first', phase: 'done' },
    { id: 'third', phase: 'cancelled' },
    { id: 'unknown', phase: 'start' },
    { id: 'unknown', phase: 'cancelled' },
  ])
})

it('uses only bounded Codex shell calls for speculative capture, never an activity or a completed write', () => {
  const { send, command, edits, calls } = capture()
  const item = { type: 'function_call', name: 'exec_command', call_id: 'call', arguments: '{"cmd":"echo ok > a.ts"}' }
  for (const invalid of [{ name: 'mcp__shell' }, { type: 'message' }, { arguments: 'not JSON' }, { call_id: '' }])
    send('rawResponseItem/completed', { item: { ...item, ...invalid } })
  send('rawResponseItem/completed', { item })
  expect(command).toHaveBeenCalledExactlyOnceWith({ id: 'call', phase: 'prepare', command: 'echo ok > a.ts' })
  expect(calls).toEqual([])
  expect(edits).toEqual([])
})

it('keeps a Codex window including zero usage independently of cumulative counters', () => {
  const { send, usage } = capture()
  const notify = (tokenUsage: unknown) => send('thread/tokenUsage/updated', { tokenUsage })
  notify({ last: { totalTokens: 0 }, modelContextWindow: 8000 })
  notify({ last: { totalTokens: 48 }, modelContextWindow: 8000, total: { inputTokens: 40 } })
  notify({ last: { totalTokens: -1 }, modelContextWindow: 8000 })
  notify({ last: { totalTokens: 12 }, modelContextWindow: 0 })
  notify({ last: { totalTokens: 3.5 }, modelContextWindow: 8000 })
  notify({ total: { inputTokens: 500, outputTokens: 20, totalTokens: 520 }, modelContextWindow: 8000 })
  expect(usage.mock.calls).toEqual([
    [{ used: 0, window: 8000 }],
    [{ used: 48, window: 8000 }],
    [{ input: 500, output: 20, total: 520 }],
  ])
})

it('maintains local summary identities and durations across interleaved reasoning items', () => {
  const { send, calls } = capture()
  const time = 1798510870000
  const now = vi.spyOn(Date, 'now').mockReturnValue(time)
  const a = { type: 'reasoning', id: 'private-a' }
  const b = { type: 'reasoning', id: 'private-b' }
  const delta = 'item/reasoning/summaryTextDelta'
  try {
    send('item/started', { item: a, startedAtMs: time - 5 })
    send('item/started', { item: a })
    send(delta, { itemId: a.id, delta: '**甲', summaryIndex: 0 })
    send(delta, { itemId: b.id, delta: '**乙**' })
    send(delta, { itemId: a.id, delta: '**' })
    now.mockReturnValue(time + 100)
    send('item/reasoning/summaryPartAdded', { itemId: a.id, summaryIndex: 1 })
    send('item/reasoning/summaryPartAdded', { itemId: a.id, summaryIndex: 1 })
    send(delta, { itemId: a.id, delta: 'late', summaryIndex: 0 })
    send(delta, { itemId: a.id, delta: '**丙**' })
    now.mockReturnValue(time + 200)
    send('item/completed', { item: { ...b, summary: '**乙**' } })
    send('item/completed', { item: { ...a, summary: ['**甲**', '**丙**'] } })
    send('item/completed', { item: { ...a, summary: ['replay'] } })
    send(delta, { itemId: b.id, delta: 'late' })
  } finally {
    now.mockRestore()
  }
  const first = { id: 'cs1', action: 'summary', state: 'running', startedAt: time - 5 }
  const second = { ...first, id: 'cs2', startedAt: time }
  const third = { ...first, id: 'cs3', startedAt: time + 100 }
  expect(calls).toEqual([
    ['summary', '**甲', first],
    ['summary', '**乙**', second],
    ['summary', '**', first],
    ['progress', '思考完成', { ...first, state: 'completed', finishedAt: time + 100 }],
    ['summary', '**丙**', third],
    ['progress', '思考完成', { ...second, state: 'completed', finishedAt: time + 200 }],
    ['progress', '思考完成', { ...third, state: 'completed', finishedAt: time + 200 }],
  ])
})

it('closes a summary on an index change and fills in only the missing public segments', () => {
  const { send, calls } = capture()
  const itemId = 'private-reasoning'
  const method = 'item/reasoning/summaryTextDelta'
  send(method, { itemId, delta: 'first', summaryIndex: 0 })
  send(method, { itemId, delta: 'third', summaryIndex: 2 })
  for (const summaryIndex of [-1, 0, 1, 1.2, Infinity, '2']) send(method, { itemId, delta: 'late', summaryIndex })
  send('item/completed', {
    item: { type: 'reasoning', id: itemId, summary: ['first', 'second', 'third', null, '', 'fifth'] },
  })
  const complete = { action: 'summary', state: 'completed' }
  expect(calls.map(([kind, text, activity]) => [kind, text, activity?.id])).toEqual([
    ['summary', 'first', 'cs1'], ['progress', '思考完成', 'cs1'],
    ['summary', 'third', 'cs2'], ['progress', '思考完成', 'cs2'],
    ['summary', 'second', 'cs3'], ['summary', 'fifth', 'cs4'],
  ])
  expect(calls.at(-1)?.[2]).toEqual({ ...complete, id: 'cs4' })
})

it('keeps adjacent final-only summaries distinct and never reads private reasoning fields', () => {
  const { send, calls } = capture()
  const forbidden = () => { throw new Error('raw reasoning was accessed') }
  send('item/reasoning/textDelta', { itemId: 'internal', get delta() { return forbidden() } })
  send('item/completed', {
    item: { type: 'reasoning', id: 'internal', summary: ['**甲**', '**乙**'], get content() { return forbidden() } },
  })
  const startedAt = 1798510870000
  const finishedAt = startedAt + 500
  send('item/completed', {
    item: { type: 'reasoning', id: 'private', summary: '**丙**' }, startedAtMs: startedAt, completedAtMs: finishedAt,
  })
  send('item/completed', { item: { type: 'reasoning', id: 'empty', content: ['private'] } })
  const complete = { action: 'summary', state: 'completed' }
  expect(calls).toEqual([
    ['summary', '**甲**', { ...complete, id: 'cs1' }],
    ['summary', '**乙**', { ...complete, id: 'cs2' }],
    ['summary', '**丙**', { ...complete, id: 'cs3', startedAt, finishedAt }],
  ])
})

it('keeps concurrent identical Codex commands distinct and binds each stream and exit code once', () => {
  const { send, calls } = capture()
  const command = { type: 'commandExecution', command: 'rg foo', commandActions: [{ type: 'search' }] }
  for (const id of ['private-a', 'private-b']) send('item/started', { item: { ...command, id } })
  send('item/commandExecution/outputDelta', { itemId: 'private-b', delta: 'b' })
  send('item/commandExecution/outputDelta', { itemId: 'private-a', delta: 'a' })
  for (const id of ['private-b', 'private-a', 'private-b']) {
    send('item/completed', {
      item: { type: command.type, id, aggregatedOutput: 'duplicate', exitCode: id === 'private-b' ? 7 : 0 },
    })
  }
  const a = { id: 'c1', action: 'search', state: 'running' }
  const b = { ...a, id: 'c2' }
  expect(calls).toEqual([
    ['command', 'rg foo', a],
    ['command', 'rg foo', b],
    ['output', 'b', b],
    ['output', 'a', a],
    ['progress', '退出码 7', { ...b, state: 'failed' }],
    ['progress', '退出码 0', { ...a, state: 'completed' }],
  ])
})

it('groups single Codex targets by working directory, query and path without changing call identities', () => {
  const { send, calls } = capture()
  const read = { type: 'read', path: 'catalog.ts' }
  const search = { type: 'search', query: 'private', path: 'src' }
  function run(id: string, cwd: string, ...commandActions: object[]) {
    send('item/started', { item: { type: 'commandExecution', id, command: 'command', cwd, commandActions } })
    send('item/completed', { item: { type: 'commandExecution', id, exitCode: 0 } })
  }
  run('a', '/project/src', read)
  run('b', '/project', { ...read, path: 'src/catalog.ts' })
  run('c', '/project/other', read)
  run('d', '/project', search)
  run('e', '/project', { ...search, path: './src' })
  run('f', '/project', { ...search, path: 'other' })
  run('g', '/project', { ...search, query: 'private2' })
  run('h', '/project', read, { ...read, path: 'b' })
  run('i', '/project', read, search)
  const starts = calls.filter(([kind]) => kind === 'command').map(([, , activity]) => activity)
  expect(starts.map(a => a?.groupKey)).toEqual(['g1', 'g1', 'g2', 'g3', 'g3', 'g4', 'g5', undefined, undefined])
  expect(new Set(starts.map(a => a?.id)).size).toBe(9)
  expect(calls.filter(([kind]) => kind === 'progress').map(([, , a]) => a?.groupKey))
    .toEqual(starts.map(a => a?.groupKey))
  expect(JSON.stringify(calls)).not.toMatch(/private|catalog\.ts/)
})

it('associates file revisions and diff snapshots without retaining private MCP data or queries', () => {
  const { send, calls, edits, diffs } = capture()
  const change = { type: 'fileChange', id: 'private-file', changes: [{ path: 'file.ts' }] }
  send('item/started', { item: change })
  send('item/completed', { item: { ...change, status: 'declined' } })
  for (const diff of ['patch', 'patch', 'replacement']) send('turn/diff/updated', { diff })
  send('item/completed', {
    item: { type: 'mcpToolCall', id: 'private-mcp', tool: 'check', arguments: 'private', error: 'private' },
  })
  send('item/completed', { item: { type: 'webSearch', id: 'private-search', query: 'private' } })
  const diff = { id: 'diff', action: 'diff', state: 'completed' }
  expect(calls).toEqual([
    ['file', '正在修改文件 · file.ts', { id: 'c1', action: 'edit', state: 'running', groupKey: 'g1' }],
    ['file', '文件修改未获授权 · file.ts', { id: 'c1', action: 'edit', state: 'cancelled', groupKey: 'g1' }],
    ['file', '本轮文件差异', diff],
    ['output', 'patch', diff],
    ['file', '本轮文件差异', diff],
    ['output', 'replacement', diff],
    ['progress', 'MCP 工具 · check', { id: 'c2', action: 'tool', state: 'failed' }],
    ['progress', '搜索网页', { id: 'c3', action: 'search', state: 'completed' }],
  ])
  send('turn/diff/updated', { diff: '' })
  expect(diffs).toEqual([['patch'], ['replacement'], ['']])
  expect(edits).toEqual([
    [{ id: 'c1', phase: 'start', path: 'file.ts' }],
    [{ id: 'c1', phase: 'failed', path: 'file.ts' }],
  ])
})

it('reports Codex edits once per target, including full files, moves and refreshed hunks', () => {
  const { send, edits, calls } = capture()
  const item = { type: 'fileChange', id: 'internal' }
  const change = { path: 'a', kind: { type: 'update' } }
  send('item/fileChange/requestApproval', { itemId: item.id, changes: [change] })
  send('item/started', { item: { ...item, changes: [change] } })
  const patch = '@@ -1 +1 @@\n-old\n+new\n'
  send('item/fileChange/patchUpdated', {
    itemId: item.id,
    changes: [
      { ...change, diff: patch },
      { path: 'b', kind: { type: 'add' }, diff: '' },
      { path: 'c', kind: { type: 'delete' }, diff: 'Moved to: text' },
      { path: 'd', kind: { type: 'update', move_path: 'e' }, diff: patch },
    ],
  })
  send('item/completed', { item: { ...item, status: 'completed' } })
  send('item/completed', { item: { ...item, status: 'completed', changes: [change] } })
  expect(calls.map(([, , a]) => a?.groupKey)).toEqual(['g1', undefined])
  expect(edits.filter(([e]) => e.phase === 'start').map(([e]) => e.path)).toEqual(['a', 'b', 'c', 'd', 'e'])
  expect(edits.filter(([e]) => e.phase === 'done')).toEqual([
    [{ path: 'a', patch, phase: 'done', id: 'c1' }],
    [{ path: 'b', before: null, after: '', phase: 'done', id: 'c1' }],
    [{ path: 'c', before: 'Moved to: text', after: null, phase: 'done', id: 'c1' }],
    [{ path: 'd', after: null, phase: 'done', id: 'c1' }],
    [{ path: 'e', phase: 'done', id: 'c1' }],
  ])
})

it('dedupes subAgentActivity reports per item and keys children by agent path', () => {
  const { send, calls } = capture()
  const started = {
    type: 'subAgentActivity',
    id: 'a',
    kind: 'started',
    agentThreadId: 'private-thread',
    agentPath: '/root/blue',
    model: 'test-model',
  }
  send('item/started', { item: started })
  send('item/completed', { item: started })
  const running = calls.filter(([kind, , activity]) => kind === 'progress' && activity?.state === 'running')
  expect(running).toHaveLength(1)
  send('item/completed', {
    item: {
      type: 'subAgentActivity',
      id: 'b',
      kind: 'completed',
      agentThreadId: 'private-thread',
      agentPath: '/root/blue',
    },
  })
  const completed = calls.filter(([kind, , activity]) => kind === 'progress' && activity?.state === 'completed')
  expect(completed).toHaveLength(1)
  const [kind, , finished] = completed[0]
  expect(kind).toBe('progress')
  expect(finished?.subagent).toMatchObject({ key: running[0][2]?.subagent?.key, name: 'blue' })
  expect(JSON.stringify(calls)).not.toContain('private-thread')
})

it('tracks legacy collabAgentToolCall spawns by id and leaks no stranger messages', () => {
  const { send, calls } = capture()
  const spawn = { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent' }
  send('item/started', { item: { ...spawn, prompt: 'fix UI', receiverThreadIds: [] } })
  send('item/completed', {
    item: { ...spawn, prompt: 'fix UI', receiverThreadIds: ['worker'], status: 'completed' },
  })
  const running = calls.filter(([kind, , activity]) => kind === 'progress' && activity?.state === 'running')
  expect(running).toHaveLength(1)
  expect(running[0][2]?.subagent).toMatchObject({ task: 'fix UI' })
  const key = running[0][2]?.subagent?.key
  send('item/started', { item: { ...spawn, id: 'spawn-2', prompt: 'fix API', receiverThreadIds: [] } })
  send('item/completed', {
    item: { ...spawn, id: 'spawn-2', prompt: 'fix API', receiverThreadIds: ['worker2'], status: 'completed' },
  })
  send('item/started', { item: { ...spawn, id: 'wait', tool: 'wait', receiverThreadIds: ['worker', 'worker2'] } })
  send('item/completed', {
    item: {
      ...spawn,
      id: 'wait',
      tool: 'wait',
      receiverThreadIds: ['worker', 'worker2'],
      agentsStates: {
        worker: { status: 'completed', message: 'OK' },
        worker2: { status: 'errored' },
        stranger: { status: 'completed', message: 'private' },
      },
    },
  })
  const updates = calls.filter(([kind, , activity]) => kind === 'progress' && activity?.subagent?.key === key)
  const last = updates[updates.length - 1][2]
  expect(last?.subagent).toMatchObject({ task: 'fix UI', result: 'OK' })
  const failed = calls.filter(([kind, , activity]) => kind === 'progress' && activity?.state === 'failed')
  expect(failed.length).toBeGreaterThan(0)
  expect(failed.every(([, , activity]) => activity?.subagent?.key !== key)).toBe(true)
  expect(JSON.stringify(calls)).not.toContain('private')
})

it('collects child agent messages into the parent result without leaking unrelated turns', () => {
  const emit = vi.fn<AgentTurn['emit']>()
  const turn = {
    root: '/project',
    task: {
      id: 'task',
      projectId: 'project',
      conversationId: 'conversation',
      modelId: 'default',
      agentId: 'codex',
      prompt: 'check',
      status: 'running',
      createdAt: 0,
      changes: [],
      events: [],
    },
    history: [],
    signal: new AbortController().signal,
    active() {},
    bind() {},
    approve: async () => false,
    emit,
  } as unknown as AgentTurn
  const { parent, child } = codexCollab(turn)
  parent('item/started', {
    type: 'subAgentActivity',
    id: 'a',
    kind: 'started',
    agentThreadId: 'thread',
    agentPath: '/root/ui',
  })
  const key = emit.mock.calls[0]?.[2]?.subagent?.key
  child('thread', 't1', 'item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'private-sentinel' } })
  child('thread', 't1', 'turn/started', {})
  child('thread', 't2', 'item/completed', { item: { type: 'agentMessage', id: 'm2', text: 'private-sentinel' } })
  child('thread', 't1', 'item/completed', {
    item: { type: 'agentMessage', id: 'm3', phase: 'commentary', text: 'private-sentinel' },
  })
  child('thread', 't1', 'item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'done' } })
  child('thread', 't1', 'item/completed', {
    item: {
      type: 'commandExecution',
      id: 'cmd1',
      command: 'cat secret',
      aggregatedOutput: 'secret-output',
      exitCode: 0,
    },
  })
  child('thread', 't1', 'turn/completed', { turn: { status: 'completed' } })
  child('other-thread', 't2', 'item/completed', { item: { type: 'agentMessage', text: 'private-sentinel' } })
  child('thread', 't9', 'item/completed', { item: { type: 'agentMessage', text: 'private-sentinel' } })
  const progress = emit.mock.calls.filter(
    ([kind, , activity]) => kind === 'progress' && activity?.subagent?.key === key,
  )
  const last = progress[progress.length - 1][2]
  expect(last?.state).toBe('completed')
  expect(last?.subagent).toMatchObject({ name: 'ui', result: 'done' })
  expect(JSON.stringify(emit.mock.calls)).not.toContain('private-sentinel')
  expect(JSON.stringify(emit.mock.calls)).not.toContain('secret')
  const command = emit.mock.calls.find(([kind, text]) => kind === 'progress' && text.includes('已执行命令'))
  expect(command).toBeTruthy()
  expect(command?.[1]).toContain('已执行命令')
  expect(JSON.stringify(command)).not.toContain('secret-output')
})

it('reports failed receiver-less spawns once and completes registered sub-agent activities', () => {
  const { send, calls } = capture()
  const progress = () => calls.filter(([kind]) => kind === 'progress').map(([, , activity]) => activity)
  const spawn = (id: string, status: string) => {
    send('item/started', { item: { type: 'collabAgentToolCall', id, tool: 'spawnAgent', prompt: 'p' } })
    send('item/completed', { item: { type: 'collabAgentToolCall', id, tool: 'spawnAgent', prompt: 'p', status } })
  }
  spawn('missing', 'failed')
  expect(progress().filter((activity) => activity?.state === 'failed')).toHaveLength(1)
  spawn('ok', 'completed')
  expect(progress().filter((activity) => activity?.state === 'failed')).toHaveLength(1)
  const activity = {
    type: 'subAgentActivity',
    id: 'child-d',
    kind: 'started',
    agentThreadId: 'child-d',
    agentPath: '/root/d',
  }
  send('item/started', { item: activity })
  send('item/completed', { item: activity })
  const running = progress().filter(
    (activity) => activity?.subagent?.name === 'd' && activity?.state === 'running',
  )
  expect(running).toHaveLength(1)
  const key = running[0]?.subagent?.key
  const wait = { type: 'collabAgentToolCall', id: 'wait-d', tool: 'wait', receiverThreadIds: ['child-d'] }
  send('item/started', { item: wait })
  send('item/completed', {
    item: { ...wait, agentsStates: { 'child-d': { status: 'completed', message: 'OK' } } },
  })
  const last = progress()
    .filter((activity) => activity?.subagent?.key === key)
    .at(-1)
  expect(last?.state).toBe('completed')
  expect(last?.subagent).toMatchObject({ name: 'd', result: 'OK' })
})
