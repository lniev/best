import type { AgentTurn } from '@best/agent-core'
import { expect, it, vi } from 'vitest'
import { codexEvents } from '../../../../../../src/main/agent/adapters/codex/events'

function capture() {
  const emit = vi.fn<AgentTurn['emit']>()
  const usage = vi.fn<NonNullable<AgentTurn['usage']>>()
  const fileEdit = vi.fn<NonNullable<AgentTurn['fileEdit']>>()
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
    turnDiff,
  })
  return { send, usage, calls: emit.mock.calls, edits: fileEdit.mock.calls, diffs: turnDiff.mock.calls }
}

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
    ['file', '正在修改文件 · file.ts', { id: 'c1', action: 'edit', state: 'running' }],
    ['file', '文件修改未获授权 · file.ts', { id: 'c1', action: 'edit', state: 'cancelled' }],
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
  const { send, edits } = capture()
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
  expect(edits.filter(([e]) => e.phase === 'start').map(([e]) => e.path)).toEqual(['a', 'b', 'c', 'd', 'e'])
  expect(edits.filter(([e]) => e.phase === 'done')).toEqual([
    [{ path: 'a', patch, phase: 'done', id: 'c1' }],
    [{ path: 'b', before: null, after: '', phase: 'done', id: 'c1' }],
    [{ path: 'c', before: 'Moved to: text', after: null, phase: 'done', id: 'c1' }],
    [{ path: 'd', after: null, phase: 'done', id: 'c1' }],
    [{ path: 'e', phase: 'done', id: 'c1' }],
  ])
})
