import { Readable, Writable } from 'node:stream'
import { createHash } from 'node:crypto'
import {
  client, ndJsonStream, type InitializeResponse, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import type { AgentTurn } from '@best/agent-core'
import { assertProgramCurrent, launch, type Program } from './process'
import { ensure } from '../errors'
import { KimiMeter } from './kimi-meter'

// A session owns the ACP transport. Per-turn permissions, MCP endpoints and
// output callbacks never become part of the process cache.
// Adapted from Orca's acp-structured-session-adapter and acp-session-ending (MIT).
export type AcpHandlers = {
  permission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  update(params: SessionNotification): void
}

export type AcpTurn = AgentTurn & {
  acpSessions?: AcpSessions
  /** Aggregate count only. Thought content stays inside the adapter. */
  generatedUnits?(units: number): void
  wakeAcp?(run: (owner: AcpTurn) => Promise<void>): boolean
  promptSettled?: Promise<void>
}

export class AcpTransport {
  private readonly process
  readonly connection
  readonly background = new Set<string>()
  readonly meter = new KimiMeter()
  handlers?: AcpHandlers
  init?: InitializeResponse
  nativeId?: string
  readonly owners = new Map<string, NonNullable<AcpTurn['wakeAcp']>>()
  private closing?: Promise<void>

  constructor(program: Program, root: string, readOnly: boolean, hidden: string[], largeImages: boolean) {
    const proc = this.process = launch(program, root, [], readOnly, hidden)
    this.connection = client({ name: 'Everon' })
      .onRequest('session/request_permission', async ({ params }) =>
        this.handlers?.permission(params) ?? { outcome: { outcome: 'cancelled' as const } })
      .onNotification('session/update', ({ params }) => this.handlers?.update(params))
      .connect(ndJsonStream(
        Writable.toWeb(proc.child.stdin),
        Readable.toWeb(proc.child.stdout) as ReadableStream<Uint8Array>,
        { maxMessageBytes: largeImages ? 16 * 1024 * 1024 : 4194304 },
      ))
  }

  get dead() {
    return !!this.closing || this.connection.signal.aborted || this.process.child.exitCode !== null ||
      this.process.child.signalCode !== null
  }

  close() {
    if (!this.closing) {
      this.handlers = undefined
      this.owners.clear()
      this.background.clear()
      this.connection.close()
      this.closing = this.process.close()
    }
    return this.closing
  }
}

type Scope = Pick<AgentTurn['task'], 'projectId' | 'conversationId' | 'agentId'>
type Slot = Scope & {
  pipe: AcpTransport
  signature: string
  idle?: NodeJS.Timeout
  leased: boolean
  invalid?: boolean
}

// Owned by a single AgentManager (one authenticated login), never global.
export class AcpSessions {
  private readonly slots = new Map<string, Slot>()
  private closed = false
  private readonly closing = new Set<Promise<void>>()

  private retire(key: string, slot: Slot) {
    if (this.slots.get(key) !== slot) return
    this.slots.delete(key)
    clearTimeout(slot.idle)
    const close = slot.pipe.close()
    this.closing.add(close)
    void close.finally(() => this.closing.delete(close))
  }

  evict(match: (session: Scope) => boolean) {
    for (const [key, slot] of this.slots) if (match(slot)) this.retire(key, slot)
  }

  invalidate(match: (session: Scope) => boolean) {
    for (const [key, slot] of this.slots) {
      if (!match(slot)) continue
      if (slot.leased) slot.invalid = true
      else this.retire(key, slot)
    }
  }

  async stop() {
    this.closed = true
    this.evict(() => true)
    await Promise.allSettled(this.closing)
  }

  async acquire(turn: AcpTurn, program: Program, hidden: string[], largeImages: boolean) {
    turn.active()
    assertProgramCurrent(program)
    const { projectId, conversationId, agentId, permission } = turn.task
    const key = JSON.stringify([projectId, conversationId, agentId])
    const signature = createHash('sha256').update(JSON.stringify([
      turn.root, program.file, program.identity, program.args, program.env, program.path, permission, hidden, largeImages,
    ])).digest('hex')
    for (;;) {
      const previous = this.slots.get(key)
      if (!previous) break
      ensure(!previous.leased, '当前会话仍在执行，请等待结束')
      if (previous.signature === signature && !previous.pipe.dead && turn.nativeId &&
        previous.pipe.nativeId === turn.nativeId) break
      this.retire(key, previous)
      await previous.pipe.close()
      turn.active()
    }
    turn.active()
    ensure(!this.closed, '会话已结束')
    const slot: Slot = this.slots.get(key) ?? {
      projectId, conversationId, agentId, signature, leased: false,
      pipe: new AcpTransport(program, turn.root, permission === 'read-only', hidden, largeImages),
    }
    ensure(!slot.leased, '当前会话仍在执行，请等待结束')
    if (!this.slots.has(key)) {
      this.slots.set(key, slot)
      slot.pipe.connection.signal.addEventListener('abort', () => this.retire(key, slot), { once: true })
    }
    clearTimeout(slot.idle)
    slot.leased = true
    slot.pipe.handlers = undefined
    const release = async (keep: boolean, idle?: AcpHandlers) => {
      if (this.slots.get(key) !== slot) return
      slot.leased = false
      if (!keep || slot.invalid || slot.pipe.dead || !slot.pipe.nativeId) {
        this.retire(key, slot)
        await slot.pipe.close()
        return
      }
      slot.pipe.handlers = idle
      // Expire only idle connections. Never evict another active conversation.
      slot.idle = setTimeout(() => this.retire(key, slot), slot.pipe.background.size ? 30 * 60_000 : 5 * 60_000)
      slot.idle.unref()
      this.slots.delete(key)
      this.slots.set(key, slot)
      const idleSlots = [...this.slots].filter(([, s]) => !s.leased && !s.pipe.background.size)
      for (const [k, s] of idleSlots.slice(0, -4)) this.retire(k, s)
    }
    return {
      pipe: slot.pipe,
      release,
      wake: () => {
        if (this.closed || slot.leased || this.slots.get(key) !== slot || slot.pipe.dead) return false
        clearTimeout(slot.idle)
        slot.leased = true
        return true
      },
    }
  }
}
