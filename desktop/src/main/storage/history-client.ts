// Adapted from Orca primary-state-write-worker.ts and streamed-text-checkpoint-gate.ts (c) 2026 Lovecast Inc., MIT, desktop/third-party/orca-LICENSE.txt.
import { join } from 'node:path'
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads'
import { AgentError, HistoryBusyError } from '../agent/errors'
import type { Ack, Control, Reply, Request, Row } from './history-protocol'
import type { Persistence, StoredState } from './persistence'

const FAILED = '本机历史存储已停止访问，请重新打开 Everon'
const TIMEOUT = '本机历史同步超时，已停止访问，请重新打开 Everon'
const OPEN_FAILED = '本机历史存储不可用，请检查目录权限、版本与其他运行实例'
const IMAGE_SAVE_FAILED = '本机历史图片保存失败，请重试'
const SYNC_TIMEOUT_MS = 10_000

export function openHistoryClient(
  root: string,
  api: string,
  userId: number,
  workerPath = join(__dirname, 'history-worker.js'),
  sessionsHome?: string,
): Persistence {
  let worker: Worker
  try {
    worker = new Worker(workerPath)
  } catch {
    throw new AgentError(FAILED)
  }
  let closed = false
  let failed = false
  let seq = 0
  let inFlight: number | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let onFailure: (() => void) | undefined
  let cached: StoredState | undefined
  const pending = new Map<string, Row>()

  function fail() {
    if (failed) return
    failed = true
    inFlight = undefined
    clearTimeout(watchdog)
    watchdog = undefined
    pending.clear()
    const callback = onFailure
    onFailure = undefined
    try {
      callback?.()
    } catch {
      /* ignore */
    }
    try {
      worker.terminate().catch(() => {})
    } catch {
      /* already gone */
    }
  }

  function ensureOpen() {
    if (failed || closed) throw new AgentError(FAILED)
  }

  function send(tasks: readonly Row[]) {
    inFlight = ++seq
    clearTimeout(watchdog)
    watchdog = setTimeout(fail, SYNC_TIMEOUT_MS)
    watchdog.unref()
    try {
      worker.postMessage({ type: 'stream', id: inFlight, tasks } satisfies Request)
    } catch {
      fail()
    }
  }

  function sync(command: Control): Extract<Reply, { ok: true }> {
    ensureOpen()
    clearTimeout(watchdog)
    watchdog = undefined
    inFlight = undefined
    // 只有主 save 会以完整状态覆盖 pending；load/close/图片操作都会 flush pending，避免流式数据丢失。
    const rows = command.op === 'save' ? undefined : [...pending.values()]
    pending.clear()
    const channel = new MessageChannel()
    const status = new Int32Array(new SharedArrayBuffer(4))
    let reply: Reply | undefined
    try {
      worker.postMessage(
        { type: 'control', command, pending: rows, port: channel.port1, status } satisfies Request,
        [channel.port1],
      )
      Atomics.wait(status, 0, 0, SYNC_TIMEOUT_MS)
      reply =
        Atomics.load(status, 0) === 1
          ? (receiveMessageOnPort(channel.port2)?.message as Reply | undefined)
          : undefined
    } catch {
      /* fail closed below */
    } finally {
      channel.port1.close()
      channel.port2.close()
    }
    if (reply?.ok !== true) {
      fail()
      if (reply === undefined) throw new AgentError(TIMEOUT)
      if (command.op === 'open' && reply?.ok === false && reply.openError === 'busy') throw new HistoryBusyError()
      if (command.op === 'open') throw new AgentError(OPEN_FAILED)
      throw new AgentError(FAILED)
    }
    return reply
  }

  worker.on('message', (ack: Ack) => {
    // 忽略旧 ack：只接受当前 inFlight 的回复，避免过期消息驱动 pending 重发。
    if (inFlight === undefined || ack.id !== inFlight) return
    clearTimeout(watchdog)
    watchdog = undefined
    inFlight = undefined
    if (!ack.ok) return fail()
    if (!pending.size) return
    const tasks = [...pending.values()]
    pending.clear()
    send(tasks)
  })
  worker.on('error', () => {
    if (!closed) fail()
  })
  worker.on('exit', () => {
    if (!closed) fail()
  })
  worker.unref()

  function saveStreaming(tasks: readonly Row[], callback: () => void): void {
    ensureOpen()
    cached = undefined
    onFailure ??= callback
    if (inFlight === undefined) return send(tasks)
    for (const task of tasks) pending.set(task.id, structuredClone(task))
  }

  const opened = sync({ op: 'open', root, api, userId, sessionsHome })
  cached = opened.state

  return {
    directory: opened.directory,
    load() {
      ensureOpen()
      if (cached !== undefined) {
        const state = cached
        cached = undefined
        return state
      }
      const reply = sync({ op: 'load' })
      if (reply.state === undefined) throw new AgentError(FAILED)
      return reply.state
    },
    save(state, previews) {
      ensureOpen()
      cached = undefined
      sync({ op: 'save', state, previews })
    },
    readPreview(taskId, index) {
      return sync({ op: 'readPreview', taskId, index }).html
    },
    saveExecutionImage(taskId, id, original, thumbnail) {
      ensureOpen()
      const reply = sync({ op: 'saveExecutionImage', taskId, id, original, thumbnail })
      if (reply.imageError !== undefined) throw new AgentError(IMAGE_SAVE_FAILED)
    },
    readExecutionImage(taskId, id, variant) {
      ensureOpen()
      const reply = sync({ op: 'readExecutionImage', taskId, id, variant })
      if (reply.imageError !== undefined) return undefined
      return reply.image
    },
    saveStreaming,
    close() {
      if (closed) return
      try {
        if (!failed) sync({ op: 'close' })
      } catch {
        /* sync already marked the store failed and notified the manager. */
      } finally {
        closed = true
        cached = undefined
        onFailure = undefined
        pending.clear()
      }
    },
  }
}
