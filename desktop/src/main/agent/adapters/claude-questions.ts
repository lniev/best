import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { AgentTurn } from '@best/agent-core'
import { localQuestionAnswersSchema, localQuestionsSchema, type LocalQuestionAnswer } from '@best/contracts'
import { readRecord } from './codex/orca/item-fields'

// Keep the exact question text and option labels for Claude's answer map.
// Ignore provider-only fields, especially any pre-filled answers or annotations.
function parseQuestions(input: unknown) {
  const { questions } = readRecord(input)
  if (!Array.isArray(questions) || questions.length > 4) return
  const rows = questions.map(item => {
    const { question, header = '', multiSelect = false, options } = readRecord(item)
    if (!Array.isArray(options) || options.length > 4) return
    return {
      question, header, multiSelect,
      options: options.map(option => {
        const { label, description = '', preview } = readRecord(option)
        return { label, description, ...(preview !== undefined && { preview }) }
      }),
    }
  })
  return localQuestionsSchema.safeParse(rows).data
}

export async function askClaudeQuestions(
  turn: AgentTurn,
  input: unknown,
  request: AbortSignal,
): Promise<PermissionResult> {
  const signal = AbortSignal.any([turn.signal, request])
  const unanswered = { behavior: 'deny', message: '本次提问未收到回答，请勿代替用户选择。' } as const
  if (signal.aborted || !turn.askUser || turn.task.compact) return unanswered
  const questions = parseQuestions(input)
  if (!questions) return { behavior: 'deny', message: '问题格式无效，请重新提问。' }
  let result: LocalQuestionAnswer[] | null
  try {
    result = await turn.askUser(questions, signal)
    if (signal.aborted || !result) return unanswered
    turn.active()
  } catch {
    // A revoked grant or closed turn must not leak the host's error to Claude.
    return unanswered
  }
  const replies = localQuestionAnswersSchema.safeParse(result).data
  if (!replies || replies.length !== questions.length) return unanswered
  const answers: Record<string, string> = Object.create(null)
  const annotations: Record<string, { notes: string }> = Object.create(null)
  for (const [index, { question, options, multiSelect }] of questions.entries()) {
    const { selected, text, notes } = replies[index]
    if (selected.some(id => id >= options.length)) return unanswered
    const labels = selected.map(id => options[id].label)
    if (text) labels.push(text)
    if (!multiSelect && labels.length !== 1) return unanswered
    answers[question] = labels.join(', ')
    // Claude accepts one annotation per question. Keep each note paired with
    // its original option, without changing the labels in the answer map.
    if (notes?.length) {
      annotations[question] = {
        notes: notes.map(note => `【${options[note.index].label}】${note.text}`).join('\n'),
      }
    }
  }
  return {
    behavior: 'allow',
    updatedInput: { questions, answers, ...(Object.keys(annotations).length && { annotations }) },
  }
}
