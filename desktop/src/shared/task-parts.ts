import type { LocalStreamChange, LocalTask, MessagePart, PartMessage } from '@best/contracts'
import { MessageReducer } from '@best/message-core'
import { outputImages } from './image-outputs'
import { isSearchTitle } from './tool-label'
import { splitVisualizations } from './visualizations'

type Event = LocalTask['events'][number]
type Tool = Extract<MessagePart, { type: 'tool' }>

function toolState(event: Event, status: LocalTask['status']): Tool['status'] {
  const state = event.activity?.state ?? 'completed'
  if (state !== 'pending' && state !== 'running') return state
  if (status === 'waiting' || status === 'running') return state
  if (status === 'cancelled') return 'cancelled'
  if (status === 'failed') return 'failed'
  return 'interrupted'
}

function fileName(path: string) {
  return (path.split(/[\\/]/).at(-1)?.trim() || '文件').slice(0, 1024)
}

function displayEvents(task: LocalTask) {
  const events = task.events.filter(event => !event.activity?.subagent)
  if (!events.some(event => event.recoveredBefore)) return events
  const inserted = new Map<number, Event[]>()
  for (const event of events) {
    const seq = event.recoveredBefore
    if (seq === undefined || task.events[seq - 1]?.kind !== 'steer') continue
    const group = inserted.get(seq) ?? []
    group.push(event)
    inserted.set(seq, group)
  }
  return events.flatMap(event => event.recoveredBefore ? [] : [...(inserted.get(event.seq) ?? []), event])
}

/**
 * Events remain the incremental source for the local task runner. A native
 * round may contain *multiple* user messages: a steer is not assistant text.
 * Derive identity from the first event, never the current text or its length.
 */
export function projectTaskMessages(task: LocalTask, onPreview?: (path: string) => void): PartMessage[] {
  const prefix = task.id + ':'
  const first: PartMessage = {
    id: prefix + 'user',
    role: 'user',
    parts: [{ type: 'markdown', id: prefix + 'prompt', text: task.prompt }],
  }
  for (const [n, context] of (task.context ?? []).entries()) {
    first.parts.push({ type: 'file', id: prefix + 'input:' + n, name: fileName(context.label) })
  }
  const messages: PartMessage[] = [first]
  const tools = new Map<string, Tool>()
  const images = new Set<string>()
  let index = 0
  let markers = 0
  let assistant: PartMessage | undefined
  const append = (part: MessagePart) => {
    if (!assistant) {
      assistant = { role: 'assistant', id: prefix + 'assistant:' + (part.sourceSeq ?? 'result'), parts: [] }
      messages.push(assistant)
    }
    assistant.parts.push(part)
  }
  const events = displayEvents(task)
  const generated = new Set(events.flatMap(event =>
    event.text === '已生成图片' ? event.executionImageIds ?? [] : []))
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!
    const { kind, activity, seq, text } = event
    const id = prefix + seq
    const source = { sourceSeq: seq, id }
    if (kind === 'steer') {
      messages.push({ role: 'user', id: id + ':user', parts: [{ ...source, type: 'markdown', text }] })
      assistant = undefined
      continue
    }
    if (kind === 'answer') {
      let raw = text
      while (events[i + 1]?.kind === 'answer') raw += events[++i]!.text
      const streaming = i === events.length - 1 && (task.status === 'running' || task.status === 'waiting')
      for (const [n, part] of splitVisualizations(raw, streaming).entries()) {
        const key = { sourceSeq: seq, id: id + ':' + n }
        if (part.kind === 'text') {
          const last = assistant?.parts.at(-1)
          if (last?.type === 'markdown' && last.sourceSeq === seq) last.text += part.text
          else append({ ...key, type: 'markdown', text: part.text })
        } else if (++markers > 24) {
          if (markers === 25) append({ ...key, type: 'notice', text: '本轮仅保留前 24 个交互预览' })
        } else if (part.path) {
          onPreview?.(part.path)
          append({
            ...key, type: 'visualization', name: fileName(part.path),
            artifactId: prefix + 'html:' + index, index: index++,
          })
        } else append({ ...key, type: 'notice', text: '交互预览格式无效', level: 'error' })
      }
      continue
    }
    if (kind === 'error') {
      append({ ...source, type: 'notice', text, level: 'error' })
      continue
    }
    if (event.executionImageIds?.length) {
      for (const artifactId of event.executionImageIds) {
        if (images.has(artifactId) || (generated.has(artifactId) && text !== '已生成图片')) continue
        images.add(artifactId)
        append({ ...source, id: id + ':' + artifactId, type: 'image', artifactId, generated: text === '已生成图片' })
      }
      continue
    }
    if (kind === 'summary') {
      append({ ...source, type: 'reasoning', text })
      continue
    }
    // A summary completion updates its timing, not the visible answer or tool list.
    if (activity?.action === 'summary') continue
    if (activity?.action === 'dispatch' || activity?.action === 'model-wait') continue
    if (activity?.action === 'diff' && task.changes.length) continue
    const previous = activity && tools.get(activity.id)
    const action = activity?.action === 'read' && kind === 'progress' && isSearchTitle(text)
      ? 'search' : activity?.action ?? kind
    if (previous) {
      previous.status = toolState(event, task.status)
      if (action === 'background') previous.title = text
      // ACP can reveal the operation only after its pending event. Keep the
      // first part ID and position, even if the classification gets refined.
      if (kind !== 'output' && !(previous.action === 'search' && action === 'read'))
        previous.action = action
      continue
    }
    const tool: Tool = {
      ...source, type: 'tool', title: text.trim().slice(0, 4096) || '执行工具',
      status: toolState(event, task.status), action,
      ...(activity && { toolCallId: activity.id }),
    }
    if (activity) tools.set(activity.id, tool)
    append(tool)
  }
  for (const [n, path] of outputImages(task).entries()) {
    append({ type: 'file', id: prefix + 'output:' + n, name: fileName(path), generated: true })
  }
  if (task.changes.length) append({
    type: 'file_changes', id: prefix + 'changes', changeSetId: task.id,
    files: [...new Set(task.changes.map(row => row.path))].slice(0, 128),
  })
  return task.backgroundOf ? messages.slice(1) : messages
}

export function taskMessages(task: LocalTask): PartMessage[] {
  return task.partsVersion === 1 && task.partMessages ? task.partMessages : projectTaskMessages(task)
}

// A long answer spans multiple bounded journal events. Its Markdown part
// keeps the first seq, whereas the transport offset restarts at every split.
function partOffset(task: LocalTask, event: Event, from: number, first?: number) {
  if (first === event.seq) return from
  if (!first || first > event.seq || event.kind !== 'answer') return
  let offset = from
  for (let i = first - 1; i < event.seq - 1; i++) {
    const prior = task.events[i]
    if (prior?.kind !== 'answer' || prior.recoveredBefore || prior.activity?.subagent) return
    offset += prior.text.length
  }
  return offset
}

// Call after validating and applying the event to task.events. Any hidden
// preview marker or other structural boundary requires a fresh projection.
export function appendTaskPart(task: LocalTask, change: LocalStreamChange): PartMessage[] {
  if (!('event' in change)) return taskMessages(task)
  const messages = task.partMessages
  const last = messages?.at(-1)
  const tail = last?.parts.at(-1)
  const { event, from } = change
  if (messages && last?.role === 'assistant' && from > 0 &&
    ((event.kind === 'answer' && tail?.type === 'markdown') ||
      (event.kind === 'summary' && tail?.type === 'reasoning')) &&
    !event.text.includes('\uE200') && tail.text.length === partOffset(task, event, from, tail.sourceSeq)) {
    const reducer = new MessageReducer([tail])
    reducer.apply({ type: 'part.delta', id: tail.id, from: tail.text.length, text: event.text })
    return [...messages.slice(0, -1), { ...last, parts: [...last.parts.slice(0, -1), ...reducer.snapshot()] }]
  }
  return projectTaskMessages(task)
}

/** A generated image alone is a valid answer. Inspected images and tool logs are not. */
export function hasTaskAnswer(task: LocalTask) {
  // Existing branch cutoffs must remain valid even for malformed legacy markup.
  if (!task.partsVersion && task.events.some(e => e.kind === 'answer' && e.text.trim())) return true
  return taskMessages(task).some(message => message.role === 'assistant' && message.parts.some(part =>
    (part.type === 'markdown' && !!part.text.trim()) ||
    part.type === 'visualization' ||
    ((part.type === 'image' || part.type === 'file') && part.generated),
  ))
}
