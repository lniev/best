import { describe, expect, it } from 'vitest'
import { delegate, delegateInfo, delegateResult, publicDelegateText } from '../../../../../src/main/agent/adapters/delegate'

describe('delegate', () => {
  it('matches subagent tools exactly and isolates keys', () => {
    const t = 'task-secret',
      id = 'tool-secret'
    const names = ['Task', 'Agent', 'CreateSubagent']
    for (const n of names) expect(delegate(t, id, n)).toMatchObject({ name: n, stage: 'spawn' })
    for (const n of ['mcp__team__Task', 'Agent 阅读文件', 'TaskList', '', undefined])
      expect(delegate(t, id, n)).toBeUndefined()
    const keys = [
      delegate(t, id, 'Task')!.key,
      delegate(t, id, 'Agent')!.key,
      delegate(t, 'other', 'Task')!.key,
      delegate('other', id, 'Task')!.key,
    ]
    expect(keys[0]).toBe(keys[1])
    expect(new Set(keys).size).toBe(3)
    for (const k of keys) {
      expect(k).not.toContain(t)
      expect(k).not.toContain(id)
    }
  })

  it('extracts sanitized summary fields only for explicit Agent/Task tools', () => {
    const input = {
      description: '查\u0007\u202e找模块\n',
      subagent_type: '\u200fExplore',
      model: 'haiku',
      prompt: 'SECRET_PROMPT',
      rawOutput: 'SECRET_OUTPUT',
    }
    expect(delegateInfo('kimi', 'Agent', input)).toEqual({
      task: '查找模块',
      name: 'Explore',
      model: 'haiku',
    })
    expect(delegateInfo('claude', 'Task', input)).toEqual({
      task: '查找模块',
      name: 'Explore',
      model: 'haiku',
    })
    expect(delegateInfo('claude', 'Agent', input)).toMatchObject({ task: '查找模块' })
    for (const [agent, name] of [
      ['kimi', 'TaskList'],
      ['kimi', 'mcp__x__Agent'],
      ['claude', 'CreateSubagent'],
      ['claude', 'mcp__x__Task'],
    ] as const) {
      expect(delegateInfo(agent, name, input)).toBeUndefined()
    }
    expect(delegateInfo('kimi', 'Agent', { description: '  ', model: 1, prompt: 'x' })).toBeUndefined()
    expect(delegateInfo('kimi', 'Agent', undefined)).toBeUndefined()
    expect(delegateInfo('kimi', 'Agent', { description: 'x'.repeat(2100) })!.task).toHaveLength(2000)
    expect(delegateInfo('claude', 'Task', { subagent_type: 'y'.repeat(120) })!.name).toHaveLength(100)
    expect(delegateInfo('claude', 'Task', { model: 'z'.repeat(140) })!.model).toHaveLength(128)
  })

  it('keeps only sanitized final text without protected identity lines', () => {
    expect(delegateResult('结果第一行\r\nagentId: SECRET\n正常 内容 \u202e\nSessionId=SECRET\nresume: x')).toBe(
      '结果第一行\n正常 内容',
    )
    expect(delegateResult({ output: 'out', extra: 'SECRET' })).toBe('out')
    expect(delegateResult({ text: 'text' })).toBe('text')
    expect(delegateResult({ extra: 'SECRET' })).toBeUndefined()
    expect(delegateResult('   \n\u202e')).toBeUndefined()
    expect(delegateResult(undefined)).toBeUndefined()
    expect(delegateResult('a'.repeat(7000))).toHaveLength(6000)
  })

  it('extracts only result/output/text from JSON-serialized wrapper strings', () => {
    expect(delegateResult(JSON.stringify({ result: 'line1\nagentId: SECRET\nline2', extra: 'SECRET' }))).toBe('line1\nline2')
    expect(delegateResult(' [ {"output":"out"} ] ')).toBeUndefined()
    expect(delegateResult('{"extra":"SECRET"}')).toBeUndefined()
    expect(delegateResult('{broken')).toBeUndefined()
    expect(delegateResult('[1,2]')).toBeUndefined()
    expect(delegateResult('{"result":{"nested":"SECRET"}}')).toBeUndefined()
  })

  it('keeps supported Kimi Task/Agent descriptions and rejects unknown tools', () => {
    const input = { description: '查\u0007找模块\n', prompt: 'SECRET_PROMPT' }
    expect(delegateInfo('kimi', 'Agent', input)).toEqual({ task: '查找模块' })
    expect(delegateInfo('kimi', 'Task', input)).toEqual({ task: '查找模块' })
    expect(delegateInfo('kimi', 'Read', input)).toBeUndefined()
  })

  it('keeps only the final reply after a Kimi [summary] line', () => {
    const raw = [
      'actual_subagent_type: explore',
      'status: completed',
      'stop_reason: completed',
      '[summary]',
      '结果第一行',
      'agent_id: SECRET',
      '结果第二行',
    ].join('\n')
    expect(publicDelegateText(raw)).toBe('结果第一行\nagent_id: SECRET\n结果第二行')
    expect(delegateResult(raw)).toBe('结果第一行\n结果第二行')
    expect(delegateResult({ summary: 'SECRET', result: raw })).toBe('结果第一行\n结果第二行')
    expect(delegateResult(JSON.stringify({ result: raw }))).toBe('结果第一行\n结果第二行')
    expect(delegateResult('prefix\n[summary]\nagentId: SECRET\nreply')).toBe('reply')
    expect(publicDelegateText('结果 summary 行')).toBe('结果 summary 行')
    expect(publicDelegateText('[summary]\n回复')).toBe('回复')
  })
})
