import { z } from 'zod'
import { looksSensitive, type LocalTask } from '@best/contracts'
import { partContextText } from '@best/message-core'
import { taskMessages } from '../../shared/task-parts'

const point = z.string().max(240)
const points = z.array(point).max(4)
// An immutable, private contribution per completed turn. Folding only the
// caller's authorized prefix keeps a child frozen even after its parent grows.
export const turnMemorySchema = z.strictObject({
  version: z.literal(1),
  projectId: z.uuid(),
  conversationId: z.uuid(),
  taskId: z.uuid(),
  goal: point,
  requirements: points,
  supplements: points,
  decisions: points,
  outstanding: points,
  outcome: point,
})
export type TurnMemory = z.infer<typeof turnMemorySchema>

export function visibleContext(text: string) {
  if (looksSensitive(text)) return ''
  return text
    .replace(/(?:file:\/\/|~\/|\/(?:Users|private|home|var|tmp|Volumes|root|opt)\/|(?<![A-Za-z])[A-Za-z]:[\\/])[^\s"'<>，。；）)]+/gu, '[本机路径]')
    .replace(/data:[^,\s]+;base64,[A-Za-z0-9+/=]+/gi, '[内嵌数据]')
    .replace(/\uE200[^\uE201]*\uE201?/g, '')
}

/** The context channel is narrower than the display/search channel. Never
 * include inspector evidence, approval text, attachment names, URLs of local
 * files, tool arguments/output, code guides or reasoning. */
export function conversationText(task: LocalTask) {
  const messages: { role: 'user' | 'assistant'; content: string }[] = []
  for (const message of taskMessages(task)) {
    let content = ''
    let generated = false
    for (const part of message.parts) {
      if (part.type === 'markdown') content += partContextText(part)
      else if (part.type === 'visualization' ||
        ((part.type === 'file' || part.type === 'image') && part.generated)) generated = true
    }
    content = visibleContext(content)
    if (generated && !content.trim()) content = '[已生成产物]'
    messages.push({ role: message.role, content })
  }
  return messages
}

export function exchange(task: LocalTask) {
  const messages = conversationText(task)
  const prompt = messages[0]?.role === 'user' ? messages[0].content : ''
  const supplements = messages.slice(1).flatMap(m => m.role === 'user' && m.content.trim() ? [m.content] : [])
  const answer = messages.filter(m => m.role === 'assistant').map(m => m.content).join('').trim()
  return { prompt, supplements, answer }
}

function excerpt(text: string) {
  return text.trim().slice(0, 240).replace(/[\uD800-\uDBFF]$/, '')
}

function sentences(text: string) {
  return text.replace(/```[^]*?(?:```|$)/g, '').split(/[。！？\n]+/u).map(excerpt).filter(Boolean)
}

function selected(values: string[], pattern: RegExp) {
  return values.filter(value => pattern.test(value)).slice(-4)
}

function extract(task: LocalTask): TurnMemory | undefined {
  if (task.status !== 'completed' || task.compact || task.agentId === 'best-local') return
  const { prompt, supplements, answer } = exchange(task)
  if ((!prompt && !task.backgroundOf) || !answer) return
  const requests = [prompt, ...supplements].flatMap(sentences)
  const replies = sentences(answer)
  return {
    version: 1, projectId: task.projectId, conversationId: task.conversationId, taskId: task.id,
    goal: excerpt(prompt),
    requirements: selected(requests, /必须|需要|务必|只(?:用|要|允许|做|读)|禁止|不要|不允许|不得|保留|兼容|\b(?:must|never|only|require)\b/i),
    supplements: supplements.slice(-4).map(excerpt),
    decisions: selected(replies, /决定|采用|选择|改用|改成|改为|确定|选用|\b(?:decided|chose|switched to)\b/i),
    outstanding: selected(replies, /尚未|未完成|待(?:确认|处理|解决|验证)|仍需|还需|阻塞|\b(?:pending|blocked|todo)\b/i),
    outcome: replies.at(-1) ?? '',
  }
}

export class TurnMemories {
  private readonly items = new Map<string, TurnMemory>()

  constructor(saved: readonly TurnMemory[] = []) {
    for (const item of saved) this.items.set(item.taskId, item)
  }

  record(task: LocalTask) {
    const item = this.items.get(task.id)
    if (item) return item.projectId === task.projectId && item.conversationId === task.conversationId ? item : undefined
    const next = extract(task)
    if (next) this.items.set(task.id, next)
    return next
  }

  remove(taskId: string) {
    this.items.delete(taskId)
  }

  relocate(task: LocalTask, projectId: string) {
    const item = this.items.get(task.id)
    if (item && item.projectId === task.projectId && item.conversationId === task.conversationId)
      this.items.set(task.id, { ...item, projectId })
  }

  saved() {
    return [...this.items.values()]
  }

  // The caller supplies an ordered project/conversation/branch cutoff. Never
  // read across it, or copy internal identifiers into an Agent prompt.
  summarize(history: readonly LocalTask[]) {
    const memory = {
      goal: '', requirements: [] as string[], supplements: [] as string[],
      decisions: [] as string[], outstanding: [] as string[], outcomes: [] as string[],
    }
    const merge = (list: string[], values: string[]) => {
      for (const value of values) {
        if (!value) continue
        const prior = list.indexOf(value)
        if (prior !== -1) list.splice(prior, 1)
        list.push(value)
        if (list.length > 3) list.shift()
      }
    }
    for (const task of history) {
      const item = this.record(task)
      if (!item) continue
      memory.goal ||= item.goal
      merge(memory.requirements, item.requirements)
      merge(memory.supplements, item.supplements)
      merge(memory.decisions, item.decisions)
      merge(memory.outstanding, item.outstanding)
      merge(memory.outcomes, [item.outcome])
    }
    if (!memory.goal) return
    // Budget JSON including escapes. Prefer explicit requests over model prose.
    for (const list of [memory.outcomes, memory.decisions, memory.outstanding, memory.requirements, memory.supplements]) {
      while (list.length && JSON.stringify(memory).length > 2400) list.shift()
    }
    return memory
  }
}
