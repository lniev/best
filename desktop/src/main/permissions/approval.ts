import { randomUUID } from 'node:crypto'
import {
  localQuestionAnswersSchema,
  localQuestionsSchema,
  type LocalCommand,
  type LocalQuestion,
  type LocalQuestionAnswer,
  type LocalSnapshot,
  type LocalTask,
} from '@best/contracts'
import { ensure } from '../agent/errors'

export type Confirm = (title: string, detail: string, signal: AbortSignal) => Promise<boolean>
type Decision = Extract<LocalCommand, { op: 'decide' }>['choice']
type View = NonNullable<LocalSnapshot['approval']>
type ApprovalLifecycle = {
  waiting(task: LocalTask, waiting: boolean): void
  failed(task: LocalTask, message: string): void
}
const approvalLifetime = 5 * 60_000
const expired = '审批已超时，本次操作未获授权。'
const questionExpired = '回答已超时，未提交答案。'
const notApplied = '授权未生效，本次操作未获批准。请核对项目和会话状态。'
type Request =
  | {
      kind: 'approval'
      allowed(): boolean
      accept(choice: Decision, network?: boolean): boolean
      resolve(ok: boolean): void
    }
  | { kind: 'questions'; resolve(answers: LocalQuestionAnswer[] | null): void }
type Entry = {
  task: LocalTask
  view: View
  begin(): void
  expire(): void
  finish(reply?: { choice: Decision; network?: boolean } | LocalQuestionAnswer[], failure?: string): void
}

function visible(text: string) {
  return text.replace(/[\p{Bidi_Control}\p{Cc}]/gu, (char) =>
    char === '\n' || char === '\t' ? char : '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

// The host owns the live queue. The renderer can answer only its current
// head, by opaque ID. A project decision re-checks the live grant and never
// merges the script's extra network flag into the project grant.
export class ApprovalQueue {
  private readonly pending: Entry[] = []

  constructor(
    private readonly changed: () => void,
    private readonly lifecycle?: ApprovalLifecycle,
  ) {}

  get view() {
    return this.pending[0]?.view
  }

  ask(
    task: LocalTask,
    prompt: Omit<View, 'id' | 'taskId' | 'expiresAt' | 'questions'>,
    signal: AbortSignal,
    allowed: () => boolean,
    accept: (choice: Decision, network?: boolean) => boolean,
  ) {
    signal.throwIfAborted()
    ensure(this.pending.length < 64 && prompt.title.length < 512, '待确认的操作过多或标题过长')
    const view: View = {
      id: randomUUID(),
      taskId: task.id,
      title: visible(prompt.title),
      detail: visible(prompt.detail),
      source: visible(prompt.source),
      remember: prompt.remember && visible(prompt.remember),
      ...(prompt.persist && { persist: visible(prompt.persist) }),
      ...(prompt.allowNetwork === true && { allowNetwork: true }),
    }
    return new Promise<boolean>((resolve) =>
      this.enqueue(task, view, signal, { kind: 'approval', allowed, accept, resolve }),
    )
  }

  askQuestions(task: LocalTask, questions: LocalQuestion[], source: string, signal: AbortSignal) {
    signal.throwIfAborted()
    ensure(this.pending.length < 64, '待确认的操作过多')
    const parsed = localQuestionsSchema.safeParse(questions)
    ensure(parsed.success, '问题格式无效')
    const view: View = {
      id: randomUUID(),
      taskId: task.id,
      title: '请回答问题',
      detail: '',
      source: visible(source),
      questions: parsed.data,
    }
    return new Promise<LocalQuestionAnswer[] | null>((resolve) =>
      this.enqueue(task, view, signal, { kind: 'questions', resolve }),
    )
  }

  private enqueue(task: LocalTask, view: View, signal: AbortSignal, request: Request) {
    task.status = 'waiting'
    let timer: NodeJS.Timeout | undefined
    const cancel = () => entry.finish()
    const entry: Entry = {
      task,
      view,
      begin: () => {
        if (signal.aborted) return cancel()
        // Only a tool permission can be covered by an earlier grant.
        if (request.kind === 'approval') {
          let covered = false
          try {
            covered = request.allowed()
          } catch {
            return entry.finish(undefined, notApplied)
          }
          if (covered) return entry.finish({ choice: 'once' })
        }
        // Only the visible head gets an expiry, even with several turns waiting.
        view.expiresAt = Date.now() + approvalLifetime
        timer = setTimeout(entry.expire, approvalLifetime)
      },
      expire: () => entry.finish(undefined, request.kind === 'questions' ? questionExpired : expired),
      finish: (reply, failure) => {
        // Orca 1.4.214 linear/requests/linear-request-concurrency.ts (MIT).
        // Remove exactly this waiter, including on cancellation or timeout.
        const index = this.pending.indexOf(entry)
        if (index < 0) return
        this.pending.splice(index, 1)
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        let ok = false
        const decision = !signal.aborted && !Array.isArray(reply) ? reply : undefined
        if (request.kind === 'approval' && decision && decision.choice !== 'deny') {
          try {
            ok = request.accept(decision.choice, decision.network)
          } catch {
            // Project removal or a stale session cannot complete an approval.
          }
          if (!ok) failure = notApplied
        }
        if (!this.pending.some((row) => row.task === task)) {
          if (task.status === 'waiting') task.status = 'running'
          this.lifecycle?.waiting(task, false)
        }
        if (!signal.aborted && failure) this.lifecycle?.failed(task, failure)
        if (request.kind === 'questions') request.resolve(!signal.aborted && Array.isArray(reply) ? reply : null)
        else request.resolve(ok)
        if (!index) this.pending[0]?.begin()
        this.changed()
      },
    }
    const firstForTask = !this.pending.some((row) => row.task === task)
    this.pending.push(entry)
    signal.addEventListener('abort', cancel, { once: true })
    if (firstForTask) this.lifecycle?.waiting(task, true)
    if (this.pending[0] === entry) entry.begin()
    this.changed()
  }

  private current(id: string) {
    const entry = this.pending[0]
    ensure(entry?.view.id === id, '该请求已处理或已失效')
    // A click may reach IPC before a delayed timer after the event loop resumes.
    if (entry.view.expiresAt !== undefined && Date.now() >= entry.view.expiresAt) {
      entry.expire()
      return
    }
    return entry
  }

  decide(id: string, choice: Decision, network?: boolean) {
    const entry = this.current(id)
    if (!entry) return
    ensure(!entry.view.questions, '请在问题卡片中回答')
    ensure(choice !== 'session' || entry.view.remember, '此操作不支持会话授权')
    ensure(choice !== 'project' || (Boolean(entry.view.persist) && !network), '此操作不支持项目授权')
    ensure(!network || (choice !== 'deny' && entry.view.allowNetwork === true), '此操作不支持网络授权')
    entry.finish({ choice, network })
  }

  answerQuestions(id: string, answers: LocalQuestionAnswer[] | null) {
    const entry = this.current(id)
    if (!entry) return
    const questions = entry.view.questions
    ensure(questions, '当前请求不接受问题回答')
    if (answers === null) return entry.finish()
    const parsed = localQuestionAnswersSchema.safeParse(answers)
    ensure(parsed.success && parsed.data.length === questions.length, '请完整回答所有问题')
    for (const [index, { selected, text }] of parsed.data.entries()) {
      const question = questions[index]
      ensure(selected.every(option => option < question.options.length), '选项无效，请重新选择')
      ensure(question.multiSelect || selected.length + Number(!!text) === 1, '单选题只能选择一项')
    }
    entry.finish(parsed.data)
  }

  clear(task: LocalTask) {
    // Remove queued calls first so none can auto-apply while clearing the head.
    for (const entry of this.pending.toReversed()) if (entry.task === task) entry.finish()
  }
}
