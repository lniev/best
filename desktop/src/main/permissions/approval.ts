import { randomUUID } from 'node:crypto'
import type { LocalCommand, LocalSnapshot, LocalTask } from '@best/contracts'
import { ensure } from '../agent/errors'

export type Confirm = (title: string, detail: string, signal: AbortSignal) => Promise<boolean>
type Decision = Extract<LocalCommand, { op: 'decide' }>['choice']
type View = NonNullable<LocalSnapshot['approval']>
type ApprovalLifecycle = {
  waiting(task: LocalTask, waiting: boolean): void
}
type Entry = {
  task: LocalTask
  view: View
  begin(): void
  finish(choice: Decision, network?: boolean): void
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
    prompt: Omit<View, 'id' | 'taskId'>,
    signal: AbortSignal,
    allowed: () => boolean,
    accept: (choice: Decision, network?: boolean) => boolean,
  ) {
    signal.throwIfAborted()
    ensure(this.pending.length < 64 && prompt.title.length < 512, '待确认的操作过多或标题过长')
    task.status = 'waiting'
    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const cancel = () => entry.finish('deny')
      const entry: Entry = {
        task,
        view: {
          id: randomUUID(),
          taskId: task.id,
          title: visible(prompt.title),
          detail: visible(prompt.detail),
          source: visible(prompt.source),
          remember: prompt.remember && visible(prompt.remember),
          ...(prompt.persist && { persist: visible(prompt.persist) }),
          ...(prompt.allowNetwork === true && { allowNetwork: true }),
        },
        begin: () => {
          // A preceding choice can cover another already-queued call.
          if (allowed()) entry.finish('once')
          else timer = setTimeout(cancel, 5 * 60_000)
        },
        finish: (choice, network) => {
          // Orca 1.4.214 linear/requests/linear-request-concurrency.ts (MIT).
          // Remove exactly this waiter, including on cancellation or timeout.
          const index = this.pending.indexOf(entry)
          if (index < 0) return
          this.pending.splice(index, 1)
          clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
          let ok = false
          try {
            ok = !signal.aborted && choice !== 'deny' && accept(choice, network)
          } catch {
            // Project removal or a stale session cannot complete an approval.
          }
          if (!this.pending.some((row) => row.task === task)) {
            if (task.status === 'waiting') task.status = 'running'
            this.lifecycle?.waiting(task, false)
          }
          resolve(ok)
          if (!index) this.pending[0]?.begin()
          this.changed()
        },
      }
      const firstForTask = !this.pending.some((row) => row.task === task)
      this.pending.push(entry)
      signal.addEventListener('abort', cancel, { once: true })
      if (firstForTask) this.lifecycle?.waiting(task, true)
      if (this.pending.length === 1) entry.begin()
      this.changed()
    })
  }

  decide(id: string, choice: Decision, network?: boolean) {
    const entry = this.pending[0]
    ensure(entry?.view.id === id, '该请求已处理或已失效')
    ensure(choice !== 'session' || entry.view.remember, '此操作不支持会话授权')
    ensure(choice !== 'project' || (Boolean(entry.view.persist) && !network), '此操作不支持项目授权')
    ensure(!network || (choice !== 'deny' && entry.view.allowNetwork === true), '此操作不支持网络授权')
    entry.finish(choice, network)
  }

  clear(task: LocalTask) {
    for (const entry of [...this.pending]) if (entry.task === task) entry.finish('deny')
  }
}
