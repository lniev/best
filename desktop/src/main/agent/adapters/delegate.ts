import { createHash } from 'node:crypto'
import type { AgentActivity } from '@best/agent-core'

type Meta = NonNullable<AgentActivity['subagent']>
type Info = Pick<Meta, 'task' | 'name' | 'model'>

const NAMES = new Set(['Task', 'Agent', 'CreateSubagent', 'SpawnAgent', 'AgentTask', 'Subagent'])
const TEXT_MAX = 6000
// Control characters (Cc) and Unicode bidi controls.
const UNSAFE = /[\p{Cc}\p{Bidi_Control}]/gu
// A line that mentions a protected identity is dropped entirely, not edited.
const PROTECTED = /agent[\s_-]*id|session[\s_-]*id|\bresume\b/i
const SUMMARY = /^\[summary\]$/

function clean(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(UNSAFE, '').trim()
  return text ? text.slice(0, max) : undefined
}

// Shared extraction for structured official Kimi / Claude Agent and Task tool
// inputs. Only description, subagent_type and model are read; prompt and other
// fields are ignored. Kimi supports only the Agent tool; Claude supports
// Agent and Task.
export function delegateInfo(
  agent: 'kimi' | 'claude',
  name: string | undefined,
  input: unknown,
): Info | undefined {
  const supported = (agent === 'kimi' || agent === 'claude') && (name === 'Agent' || name === 'Task')
  if (!name || !supported) return undefined
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const info: Info = {}
  const task = clean(record.description, 2000)
  const subagent = clean(record.subagent_type, 100)
  const model = clean(record.model, 128)
  if (task) info.task = task
  if (subagent) info.name = subagent
  if (model) info.model = model
  return Object.keys(info).length ? info : undefined
}

// Final reply text from a Kimi ACP tool output wrapper: when an independent
// [summary] line is present, only the content after that line is the reply, so
// the protocol header lines above it are not shown in the UI.
export function publicDelegateText(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex((line) => SUMMARY.test(line.trim()))
  return at < 0 ? text : lines.slice(at + 1).join('\n')
}

// Final text result, only ever as display text. A JSON wrapper (object or an
// already JSON-serialized string) contributes only an explicit result / output /
// text string, never the whole object; arrays, unknown objects or malformed
// JSON yield undefined. Lines that could carry a protected agent/session/resume
// identifier are removed. Newlines are preserved.
export function delegateResult(input: unknown): string | undefined {
  let text: unknown = input
  const extract = (value: unknown): string | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    for (const key of ['result', 'output', 'text'] as const) {
      if (typeof record[key] === 'string') return record[key]
    }
    return undefined
  }
  if (typeof text === 'string' && (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(text)
      text = extract(parsed)
    } catch {
      return undefined
    }
  } else if (typeof text !== 'string') {
    text = extract(text)
  }
  if (typeof text !== 'string') return undefined
  const display = publicDelegateText(text)
  if (display === undefined) return undefined
  const kept = display
    .split('\n')
    .filter((line) => !PROTECTED.test(line))
    .map((line) => line.replace(UNSAFE, (c) => (c === '\t' ? c : '')).trim())
    .filter(Boolean)
    .join('\n')
  return kept.slice(0, TEXT_MAX) || undefined
}

export function delegate(taskId: string, id: string, name: string | undefined): AgentActivity['subagent'] {
  if (!name || !NAMES.has(name)) return undefined
  const hash = createHash('sha256')
    .update(taskId + ':' + id)
    .digest('hex')
    .slice(0, 20)
  return { key: 'tool-' + hash, name, stage: 'spawn' }
}
