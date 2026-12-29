import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  CLOUD_TOOL_LIMITS,
  mcpDecisionSchema,
  mcpInvocationSchema,
  type McpDiscovery,
  type McpInvocation,
  type McpResult,
} from '@best/contracts'
import { createMcpClient, McpClientError, type McpClient, type StdioTransport } from '@best/mcp-client'
import { interruptible } from './enrollment'
import {
  bindTools, claim, fail, freeze, LocalMcpDisabledError, verifySnapshot,
  type LocalEnrollmentMain, type LocalMain, type LocalReview, type LocalTurn,
} from './policy'
import { launch } from './process'

export { LocalMcpDisabledError } from './policy'

export type {
  LocalChoice, LocalEnrollmentMain, LocalLease, LocalMain, LocalProfile, LocalPublication, LocalReview, LocalSetting, LocalTurn,
} from './policy'

export type LocalApprovalHooks = {
  waiting(phase: 'invoke' | 'release', active: boolean): void
  approved(phase: 'invoke' | 'release', signal: AbortSignal): Promise<void>
}

export interface LocalSession {
  invokeWithApproval(turn: LocalTurn, request: McpInvocation, signal: AbortSignal, hooks: LocalApprovalHooks): Promise<McpResult>
  readonly directory: McpDiscovery
  readonly closed: AbortSignal
  invoke(turn: LocalTurn, request: McpInvocation, signal: AbortSignal): Promise<McpResult>
  close(): Promise<void>
}

function fixedError(error: unknown): never {
  if (error instanceof LocalMcpDisabledError) throw error
  if (error instanceof McpClientError) fail(error.reason)
  fail('unavailable')
}

// A safety net in addition to the mandatory, tool-specific release policy.
function containsPath(value: unknown): boolean {
  if (typeof value === 'string') return /[/\\]|(?:^|\s)~(?:$|\s)/.test(value)
  return !!value && typeof value === 'object' && Object.values(value).some(containsPath)
}

export async function startLocalMcp(main: LocalMain, signal: AbortSignal): Promise<LocalSession> {
  if ('enroll' in main) fail()
  return start(main, signal)
}

export async function enrollLocalMcp(main: LocalEnrollmentMain, signal: AbortSignal): Promise<LocalSession> {
  if (typeof main.enroll !== 'function') fail()
  return start(main, signal)
}

async function start(main: LocalMain | LocalEnrollmentMain, signal: AbortSignal): Promise<LocalSession> {
  let transport: StdioTransport | undefined
  let client: McpClient | undefined
  let closing: Promise<void> | undefined
  let expiry: NodeJS.Timeout | undefined
  const lifetime = new AbortController()
  const closed = lifetime.signal
  let revoke: AbortSignal | undefined

  function close() {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        try {
          await client?.close()
        } finally {
          // The protocol client's own deadline is not proof of child exit.
          await transport?.close()
        }
      }).catch(() => fail('unavailable'))
      clearTimeout(expiry)
      revoke?.removeEventListener('abort', stop)
      lifetime.abort()
    }
    return closing
  }

  function stop() {
    void close().catch(() => {})
  }

  try {
    if (signal.aborted) fail('cancelled')
    const lease = claim(main)
    revoke = AbortSignal.any([lease.revoked, signal])
    revoke.addEventListener('abort', stop, { once: true })
    expiry = setTimeout(stop, Math.min(lease.expiresAt - Date.now(), 2_147_483_647))

    function check() {
      if (signal.aborted) fail('cancelled')
      let current
      try {
        current = main.current()
      } catch {
        stop()
        fail('unavailable')
      }
      if (closed.aborted || lease.revoked.aborted || Date.now() >= lease.expiresAt || current !== lease) {
        stop()
        fail('unavailable')
      }
    }

    check()
    const launched = await launch(main, lease, closed, check, stop)
    const { profile, protocolVersion, bind } = launched
    transport = launched.transport
    // close() may have run between the synchronous spawn and this continuation.
    if (closed.aborted) await transport.close()
    check()
    const active = createMcpClient(transport, {
      timeoutMs: CLOUD_TOOL_LIMITS.timeoutMs,
      protocolVersion,
      onInvalidated: stop,
    })
    client = active
    const snapshot = await active.discover(closed).catch(error => {
      if (!lease.revoked.aborted && error instanceof McpClientError &&
        (error.reason === 'unavailable' || error.reason === 'cancelled')) {
        throw new LocalMcpDisabledError('startup-failed')
      }
      throw error
    })
    check()
    verifySnapshot(snapshot, profile)
    const setting = await bind(snapshot)
    const { directory } = setting
    const tools = bindTools(snapshot, setting)
    check()
    const consumed = new Set<string>()
    const budgets = new WeakMap<LocalTurn, { calls: number; bytes: number }>()
    let busy = false

    async function invokeWithApproval(turn: LocalTurn, raw: McpInvocation, parent: AbortSignal, hooks: LocalApprovalHooks): Promise<McpResult> {
      if (busy || typeof hooks?.waiting !== 'function' || typeof hooks.approved !== 'function') fail('unavailable')
      busy = true
      let timer: NodeJS.Timeout | undefined
      const deadline = new AbortController()
      const started = performance.now()
      try {
        check()
        const parsed = mcpInvocationSchema.safeParse(raw)
        if (!parsed.success) fail('invalid')
        const request = freeze(parsed.data)
        const { connection } = directory
        const { callId, toolId } = request
        const tool = tools.get(toolId)
        if (!tool || request.connectionId !== connection.connectionId || request.serviceId !== connection.serviceId ||
          request.revision !== connection.revision || consumed.has(callId) || consumed.size >= 4096 ||
          !Object.isFrozen(turn) || turn.lease !== lease || !turn.destination ||
          turn.assistantId !== request.assistantId || turn.conversationId !== request.conversationId ||
          !Number.isSafeInteger(turn.expiresAt) || !(turn.revoked instanceof AbortSignal)) fail()

        const input = tool.input.safeParse(request.arguments)
        if (!input.success || !isDeepStrictEqual(input.data, request.arguments)) fail('invalid')
        const hard = Math.min(Date.now() + CLOUD_TOOL_LIMITS.timeoutMs + 60_000, lease.expiresAt, turn.expiresAt)
        let due = started + CLOUD_TOOL_LIMITS.timeoutMs
        function arm() {
          clearTimeout(timer)
          const ms = Math.min(hard - Date.now(), due - performance.now())
          if (ms <= 0) fail('timeout')
          timer = setTimeout(() => deadline.abort(), Math.ceil(ms))
        }
        arm()
        const operation = AbortSignal.any([closed, parent, turn.revoked, deadline.signal])

        function authorize() {
          check()
          if (Date.now() >= hard || performance.now() >= due) fail('timeout')
          if (operation.aborted) fail('cancelled')
          if (main.authorize(turn, request) !== true) fail()
        }

        authorize()
        const budget = budgets.get(turn) ?? { calls: 0, bytes: 0 }
        if (budget.calls >= CLOUD_TOOL_LIMITS.calls || budget.bytes >= CLOUD_TOOL_LIMITS.bytes) fail()
        budget.calls++
        budgets.set(turn, budget)
        consumed.add(callId)

        async function approve(result?: McpResult) {
          const expires = Math.min(hard, Date.now() + 30_000)
          const approval = Object.freeze({
            approvalId: randomUUID(), callId, phase: result ? 'release' as const : 'invoke' as const,
            expiresAt: new Date(expires).toISOString(),
          })
          const data: LocalReview = Object.freeze({
            lease, turn, directory, request, approval, ...(result && { result }),
          })
          if (result && (containsPath(result.output) || main.canRelease(data) !== true)) fail()
          let shown = false
          let invalid = false
          let settled = false
          let remaining = 0
          function displayed() {
            if (settled || operation.aborted) return
            if (shown) {
              invalid = true
              return
            }
            authorize()
            remaining = due - performance.now()
            due = performance.now() + Math.min(30_000, expires - Date.now())
            arm()
            shown = true
            hooks.waiting(approval.phase, true)
          }
          const response = await interruptible(operation, () => main.review(data, operation, displayed)).finally(() => {
            settled = true
            if (shown) {
              const late = performance.now() >= due || Date.now() >= expires
              due = performance.now() + remaining
              hooks.waiting(approval.phase, false)
              if (late) fail('timeout')
              arm()
            }
          })
          const decision = mcpDecisionSchema.safeParse(response)
          if (!shown || invalid) fail()
          authorize()
          if (!decision.success || decision.data.approvalId !== approval.approvalId ||
            decision.data.phase !== approval.phase || decision.data.callId !== callId ||
            decision.data.decision !== 'allow' || (result && main.canRelease(data) !== true)) fail()
          await interruptible(operation, () => {
            const ack = hooks.approved(approval.phase, operation)
            if (!ack || typeof ack.then !== 'function') fail('unavailable')
            return ack
          })
          authorize()
          if (Date.now() >= expires) fail('timeout')
          if (result && main.canRelease(data) !== true) fail()
        }

        await approve()
        authorize()
        const result = freeze(await active.call(tool, request, operation))
        authorize()
        budget.bytes += Buffer.byteLength(JSON.stringify(result.output))
        if (budget.bytes > CLOUD_TOOL_LIMITS.bytes) fail()
        await approve(result)
        authorize()
        return result
      } catch (error) {
        if (parent.aborted || turn?.revoked?.aborted) fail('cancelled')
        if (deadline.signal.aborted) fail('timeout')
        if (closed.aborted && !lease.revoked.aborted && !signal.aborted) fail('unavailable')
        fixedError(error)
      } finally {
        clearTimeout(timer)
        busy = false
      }
    }

    return Object.freeze({ directory, closed, invokeWithApproval, invoke: async () => fail('unavailable'), close })
  } catch (error) {
    await close()
    if (signal.aborted) fail('cancelled')
    fixedError(error)
  }
}
