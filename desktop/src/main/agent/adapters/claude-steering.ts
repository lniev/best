// Adapted from Orca's claude-agent-sdk-user-message-queue.ts,
// claude-structured-dispatch.ts and claude-result-journaling.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). One input stream per SDK query.
import { randomUUID } from 'node:crypto'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AgentTurn } from '@best/agent-core'
import { AgentError, ensure } from '../errors'

type Receipt = {
  accepted: boolean
  handedOff: boolean
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const uncertain = '未能确认 Claude Code 补充指令是否送达，请核对会话。不会自动重试。'
const ended = '本轮已经结束，补充指令未发送。'

// Newer CLI versions send these before the SDK's typed user replay.
// A queued frame acknowledges admission, not completion or model consumption.
type Lifecycle = {
  type: 'command_lifecycle'
  state: string
  command_uuid: string
  session_id?: string
  parent_tool_use_id?: string | null
}

export function claudeSteering(turn: AgentTurn, toolRunning: () => boolean) {
  const queued: SDKUserMessage[] = []
  const pending = new Map<string, Receipt>()
  let wake: (() => void) | undefined
  let session: string | undefined
  let closed = false
  let compacting = false
  let handoffUntil = 0

  async function* input(first: string | AsyncIterable<SDKUserMessage>): AsyncGenerator<SDKUserMessage> {
    const uuid = randomUUID()
    if (typeof first === 'string') {
      yield { type: 'user', uuid, message: { role: 'user', content: first }, parent_tool_use_id: null }
    } else {
      for await (const message of first) yield { ...message, uuid }
    }
    // Ending this iterator also closes the CLI's stdin. Keep it open between sends.
    while (!closed) {
      const next = queued.shift()
      if (!next) {
        await new Promise<void>(resolve => { wake = resolve })
        continue
      }
      const receipt = next.uuid && pending.get(next.uuid)
      if (!receipt) continue
      receipt.handedOff = true
      yield next
    }
  }

  function steer(text: string) {
    turn.active()
    ensure(session && !closed && !turn.signal.aborted, ended)
    const uuid = randomUUID()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const timer = setTimeout(() => {
      const receipt = pending.get(uuid)
      if (!receipt || receipt.accepted) return
      pending.delete(uuid)
      reject(new AgentError(receipt.handedOff ? uncertain : 'Claude Code 尚未读取补充指令，本次未发送。'))
    }, 15000)
    timer.unref()
    // "now" interrupts the active generation. Let an in-flight tool or
    // compaction finish safely; "next" joins the next model step of this turn.
    const priority = toolRunning() || compacting || pending.size ? 'next' : 'now'
    pending.set(uuid, { accepted: false, handedOff: false, resolve, reject, timer })
    queued.push({
      type: 'user', uuid, session_id: session, priority, parent_tool_use_id: null,
      message: { role: 'user', content: text },
    })
    wake?.()
    wake = undefined
    return promise
  }

  function accept(id: string, consumed: boolean) {
    const receipt = pending.get(id)
    if (!receipt?.handedOff) return
    clearTimeout(receipt.timer)
    receipt.accepted = true
    receipt.resolve()
    if (consumed) {
      pending.delete(id)
      handoffUntil = 0
    }
  }

  function refuse(id: string) {
    const receipt = pending.get(id)
    if (!receipt) return
    pending.delete(id)
    clearTimeout(receipt.timer)
    const error = new AgentError(receipt.handedOff ? 'Claude Code 未执行补充指令，请核对会话。' : ended)
    if (!receipt.accepted) receipt.reject(error)
    else turn.emit('error', error.message)
    if (handoffUntil && !pending.size) throw error
  }

  function observe(frame: SDKMessage | Lifecycle) {
    if (closed || ('parent_tool_use_id' in frame && frame.parent_tool_use_id)) return
    if (frame.type === 'system' && frame.subtype === 'init' && !session && frame.session_id) {
      session = frame.session_id
      turn.onSteer?.(steer)
    }
    if (!session || frame.session_id !== session) return
    if (frame.type === 'system' && frame.subtype === 'status') compacting = frame.status === 'compacting'
    if (frame.type === 'system' && frame.subtype === 'compact_boundary') compacting = false
    if (frame.type === 'command_lifecycle') {
      const id = frame.command_uuid
      const receipt = pending.get(id)
      if (!receipt?.handedOff) return
      if (frame.state === 'queued' || frame.state === 'started') accept(id, false)
      if (['cancelled', 'discarded', 'refused'].includes(frame.state)) refuse(id)
    }
    if (frame.type === 'user' && 'isReplay' in frame && frame.isReplay && frame.uuid) accept(frame.uuid, true)
  }

  // A result can close only the step interrupted by "now". Never consume
  // somebody else's result as proof, and never mask a provider failure.
  function continues(frame: Extract<SDKMessage, { type: 'result' }>) {
    if (!session || frame.session_id !== session) return false
    const cut = frame.terminal_reason === 'aborted_streaming' || frame.terminal_reason === 'aborted_tools'
    if (!cut && (frame.is_error || frame.subtype !== 'success')) return false
    // Never let a frame that has not yet reached the SDK open a new turn.
    for (const [id, receipt] of pending) if (!receipt.handedOff) refuse(id)
    const ids = frame.user_message_uuids?.length
      ? frame.user_message_uuids
      : frame.user_message_uuid ? [frame.user_message_uuid] : []
    for (const id of ids) {
      if (cut) refuse(id)
      else accept(id, true)
    }
    if (!pending.size) {
      ensure(!cut, 'Claude Code 当前步骤已中断，请检查会话。')
      return false
    }
    // A final answer and an incoming steer can cross in transit. Allow
    // the CLI to echo the supplement before releasing this native session.
    handoffUntil ||= Date.now() + 15000
    return true
  }

  async function read(iterator: AsyncIterator<SDKMessage>) {
    if (!handoffUntil) return iterator.next()
    let timeout: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new AgentError(uncertain)), Math.max(0, handoffUntil - Date.now()))
        }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }

  function close() {
    if (closed) return
    closed = true
    turn.signal.removeEventListener('abort', close)
    if (session) turn.onSteer?.(undefined)
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      if (!entry.accepted) entry.reject(new AgentError(entry.handedOff ? uncertain : ended))
    }
    pending.clear()
    queued.length = 0
    wake?.()
  }
  turn.signal.addEventListener('abort', close, { once: true })
  return { input, observe, continues, read, close }
}
