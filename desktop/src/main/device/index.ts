import { LocalHandshake } from './approval'
import {
  mcpCancelSchema,
  mcpDiscoverySchema,
  mcpFailureSchema,
  mcpInvocationSchema,
  mcpRemoteCreateSchema,
  mcpResultSchema,
  mcpSelectionSchema,
  type McpDiscovery,
  type McpInvocation,
  type McpProtocolVersion,
} from '@best/contracts'
import { describeTool, McpClientError, toolPublicationSchema, type ToolPublication } from '@best/mcp-client'
import { profileHash } from '../mcp/enrollment'
import {
  enrollLocalMcp,
  type LocalEnrollmentMain,
  type LocalLease,
  type LocalSession,
  type LocalTurn,
  type LocalReview,
  type LocalProfile,
} from '../mcp'
import { check, digest, open, token, uuid, type DeviceMain, type DeviceWindow } from './channel'

export type { DeviceMain, DeviceWindow }
export type DeviceMessage = Readonly<{
  conversationId: string
  clientMessageId: string
  body: Uint8Array
  destination: string
}>
type Pin = LocalProfile['tools'][number]
export type DeviceReview = LocalReview & Readonly<{ localTool: Pin }>
export type DeviceControls = Omit<
  LocalEnrollmentMain,
  'current' | 'enroll' | 'review' | 'canRelease' | 'authorize'
> & {
  review(
    data: DeviceReview,
    signal: AbortSignal,
    shown: () => void,
  ): ReturnType<LocalEnrollmentMain['review']>
  canRelease(data: DeviceReview): boolean
  authorize(turn: LocalTurn, request: McpInvocation, localTool: Pin): boolean
}
type Enable = (directory: McpDiscovery, signal: AbortSignal) => Promise<readonly string[]>
export type DesktopDevice = {
  readonly lease: LocalLease
  start(native: DeviceControls, label: string, enable: Enable): Promise<McpDiscovery>
  prepare(message: DeviceMessage, toolIds: readonly string[], signal: AbortSignal): Promise<string>
  close(): Promise<void>
}

type Attempt = {
  proof: string
  conversationId: string
  destination: string
  tools: Set<string>
  lifetime: AbortController
  parent: AbortSignal
  cancel: () => void
  bindBy: number
  turn?: LocalTurn
  active?: {
    controller: AbortController
    request: McpInvocation
    expiresAt: number
    handshake: LocalHandshake
  }
}
function validateDirectory(raw: unknown, label: string) {
  const data = mcpDiscoverySchema.parse(raw)
  check(
    data.connection.transport === 'stdio' &&
      !data.connection.hasCredential &&
      data.connection.label === label &&
      data.tools.list.length,
  )
  return data
}

function matchPublication(directory: McpDiscovery, tools: readonly ToolPublication[]) {
  const remaining = new Map(tools.map((item) => [item.wireName, item]))
  const proposed = new Map<string, Pin>()
  check(remaining.size === tools.length)
  for (const tool of directory.tools.list) {
    const item = remaining.get(tool.name)
    check(item && describeTool(item).description === tool.description)
    remaining.delete(tool.name)
    proposed.set(tool.id, { wireName: item.wireName, definitionHash: item.definitionHash })
  }
  check(!remaining.size)
  return proposed
}

export async function connectDevice(main: DeviceMain): Promise<DesktopDevice> {
  const life = new AbortController()
  try {
    const { channel, lease, current } = await open(main, life)
    let session: LocalSession | undefined
    let starting: Promise<LocalSession> | undefined
    let attempt: Attempt | undefined
    let reserving = false
    const consumed = new Set<string>()
    const messages = new Set<string>()
    const stop = () => life.abort()
    const expiry = setTimeout(stop, Math.max(0, lease.expiresAt - Date.now()))
    function live() {
      try {
        if (current() && !session?.closed.aborted && Date.now() < lease.expiresAt) return true
      } catch {
        /* lost native context */
      }
      stop()
      return false
    }
    function finish(active: Attempt, notify: boolean) {
      if (attempt !== active) return
      attempt = undefined
      active.parent.removeEventListener('abort', active.cancel)
      active.lifetime.abort()
      active.active?.controller.abort()
      if (notify && !life.signal.aborted) {
        try {
          channel.send('finish', active.proof)
        } catch {
          stop()
        }
      }
    }
    async function close() {
      stop()
      if (starting) await starting.catch(() => undefined)
      await session?.close()
    }
    life.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(expiry)
        if (attempt) finish(attempt, false)
        void session?.close().catch(() => {})
      },
      { once: true },
    )

    async function start(native: DeviceControls, label: string, enable: Enable) {
      check(live() && !starting)
      let consent:
        { profileId: string; hash: string; protocol: McpProtocolVersion; pins: readonly Pin[] } | undefined
      const pins = new Map<string, Pin>()
      function reviewContext(data: LocalReview): DeviceReview {
        const localTool = pins.get(data.request.toolId)
        check(localTool && live() && data.lease === lease && data.turn === attempt?.turn)
        return Object.freeze({ ...data, localTool })
      }
      const controls: LocalEnrollmentMain = {
        ...native,
        current: () => (live() ? lease : null),
        confirm: async (owner, choice, profile, signal) => {
          check(owner === lease && live() && mcpRemoteCreateSchema.shape.label.safeParse(label).success)
          check(
            !consent &&
              !signal.aborted &&
              choice.userId === lease.userId &&
              choice.deviceId === lease.deviceId &&
              profile.id === choice.profileId,
          )
          const selectedPins = profile.tools.filter((pin) => choice.wireNames.includes(pin.wireName))
          check(selectedPins.length > 0 && selectedPins.length === choice.wireNames.length)
          if (
            (await native.confirm(owner, choice, profile, signal)) !== 'share-declaration-v1' ||
            signal.aborted ||
            !live()
          )
            return false
          consent = {
            profileId: profile.id,
            hash: profileHash(profile, choice.protocolVersion),
            protocol: choice.protocolVersion,
            pins: selectedPins,
          }
          return 'share-declaration-v1' as const
        },
        enroll: async (owner, publication, signal) => {
          check(consent && owner === lease && live() && !signal.aborted)
          const { profileId, hash, protocol, pins: selected } = consent
          consent = undefined
          check(
            publication.profileHash === hash &&
              publication.protocolVersion === protocol &&
              !publication.unsupported.length &&
              publication.tools.length === selected.length,
          )
          const tools = publication.tools.map((raw, index) => {
            const item = toolPublicationSchema.parse(raw)
            check(
              item.wireName === selected[index].wireName &&
                item.definitionHash === selected[index].definitionHash,
            )
            return item
          })
          // Rebuild the frame from verified fields, never spread host configuration.
          check(live() && !signal.aborted)
          const published = await channel.request('published', 'publish', label, {
            protocolVersion: protocol,
            profileHash: hash,
            tools,
            unsupported: [],
          })
          const directory = validateDirectory(published[0], label)
          check(
            live() &&
              !signal.aborted &&
              published.length === 1 &&
              directory.protocolVersion === publication.protocolVersion &&
              directory.tools.list.every((t) => t.status === 'disabled'),
          )
          const proposed = matchPublication(directory, tools)
          const ids = [...(await enable(structuredClone(directory), signal))]
          check(
            live() &&
              !signal.aborted &&
              ids.length &&
              new Set(ids).size === ids.length &&
              ids.every((id) => directory.tools.list.some((t) => t.id === id)),
          )
          const ready = await channel.request('ready', 'enable', ids)
          const final = validateDirectory(ready[0], label)
          const bindings: unknown = ready[1]
          check(
            live() &&
              !signal.aborted &&
              ready.length === 2 &&
              final.connection.connectionId === directory.connection.connectionId &&
              final.connection.serviceId === directory.connection.serviceId &&
              final.connection.revision === directory.connection.revision + ids.length &&
              final.protocolVersion === directory.protocolVersion &&
              final.tools.list.length === ids.length &&
              final.tools.list.every(
                (t) =>
                  ids.includes(t.id) &&
                  t.status === 'available' &&
                  directory.tools.list.some(
                    (old) => old.id === t.id && old.name === t.name && old.description === t.description,
                  ),
              ) &&
              Array.isArray(bindings) &&
              bindings.length === ids.length,
          )
          const approved = bindings.map((item) => {
            check(
              item &&
                typeof item === 'object' &&
                Object.keys(item).length === 2 &&
                ids.includes(item.toolId) &&
                !pins.has(item.toolId),
            )
            const pin = proposed.get(item.toolId)
            check(pin && pin.wireName === item.wireName)
            pins.set(
              item.toolId,
              Object.freeze({ wireName: pin.wireName, definitionHash: pin.definitionHash }),
            )
            return { toolId: String(item.toolId), wireName: String(item.wireName) }
          })
          return {
            profileId,
            userId: lease.userId,
            deviceId: lease.deviceId,
            directory: final,
            bindings: approved,
          }
        },
        // Native UI and release policy must see the actual local pin even
        // if the remote catalog supplies ambiguous aliases.
        review: (data, signal, shown) => native.review(reviewContext(data), signal, shown),
        canRelease: (data) => native.canRelease(reviewContext(data)),
        authorize: (turn, request) => {
          const active = attempt?.active
          const localTool = pins.get(request.toolId)
          return (
            !!localTool &&
            !!active &&
            Date.now() < active.expiresAt &&
            active.handshake.current() &&
            !active.controller.signal.aborted &&
            attempt?.turn === turn &&
            live() &&
            active.request.callId === request.callId &&
            attempt.tools.has(request.toolId) &&
            native.authorize(turn, request, localTool) === true
          )
        },
      }
      try {
        starting = enrollLocalMcp(controls, life.signal)
        session = await starting
        check(typeof session.invokeWithApproval === 'function')
        session.closed.addEventListener('abort', stop, { once: true })
        if (!live()) {
          await session.close()
          throw new Error('unavailable')
        }
        return structuredClone(session.directory)
      } catch (error) {
        stop()
        if (error instanceof McpClientError) throw error
        throw new Error('unavailable')
      }
    }

    async function prepare(message: DeviceMessage, toolIds: readonly string[], parent: AbortSignal) {
      const { conversationId, clientMessageId, body, destination } = message
      check(
        live() &&
          session &&
          !reserving &&
          !attempt &&
          !parent.aborted &&
          !messages.has(clientMessageId) &&
          messages.size < 4096 &&
          uuid(conversationId) &&
          uuid(clientMessageId) &&
          body.byteLength > 0 &&
          body.byteLength <= 131072 &&
          typeof destination === 'string' &&
          destination.length > 0 &&
          destination.length <= 256 &&
          !/\p{C}/u.test(destination),
      )
      const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
      check(
        decoded &&
          typeof decoded === 'object' &&
          'clientMessageId' in decoded &&
          decoded.clientMessageId === clientMessageId,
      )
      const selection = mcpSelectionSchema.parse({ toolIds })
      check(selection.toolIds.every((key) => session?.directory.tools.list.some((t) => t.id === key)))
      reserving = true
      messages.add(clientMessageId)
      parent.addEventListener('abort', stop, { once: true })
      try {
        const reply = await channel.request('prepared', 'prepare', [
          conversationId,
          clientMessageId,
          digest(body),
          destination,
          selection,
        ])
        const proof = reply[0]
        check(live() && !parent.aborted && reply.length === 1 && token(proof))
        const next: Attempt = {
          proof,
          bindBy: Date.now() + 15_000,
          conversationId,
          destination,
          tools: new Set(selection.toolIds),
          lifetime: new AbortController(),
          parent,
          cancel: () => finish(next, true),
        }
        attempt = next
        parent.addEventListener('abort', next.cancel, { once: true })
        return proof
      } catch {
        stop()
        throw new Error('unavailable')
      } finally {
        parent.removeEventListener('abort', stop)
        reserving = false
      }
    }

    async function invoke(active: Attempt, raw: unknown, deadline: unknown, challenge: unknown) {
      const request = mcpInvocationSchema.parse(raw)
      const { callId } = request
      check(
        session &&
          active.turn &&
          !active.active &&
          active.tools.has(request.toolId) &&
          !consumed.has(callId) &&
          consumed.size < 4096 &&
          request.assistantId === active.turn.assistantId &&
          request.conversationId === active.conversationId &&
          request.connectionId === session.directory.connection.connectionId &&
          request.serviceId === session.directory.connection.serviceId &&
          request.revision === session.directory.connection.revision,
      )
      consumed.add(callId)
      check(uuid(challenge) && typeof deadline === 'number' && Number.isSafeInteger(deadline))
      const expiresAt = Math.min(deadline, Date.now() + 70_000, lease.expiresAt)
      if (expiresAt <= Date.now()) {
        channel.send('reply', active.proof, [challenge, { callId, reason: 'timeout' }])
        return
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), expiresAt - Date.now())
      const handshake = new LocalHandshake(callId, challenge, (message) => {
        if (controller.signal.aborted || active !== attempt || !live()) return
        channel.send('stage', active.proof, message)
      })
      active.active = { controller, request, expiresAt, handshake }
      try {
        let result
        try {
          result = mcpResultSchema.parse(
            await session.invokeWithApproval(active.turn, request, controller.signal, handshake),
          )
          check(result.callId === callId)
        } catch (error) {
          result = mcpFailureSchema.parse({
            callId,
            reason: error instanceof McpClientError ? error.reason : 'unavailable',
          })
        }
        if (active === attempt && !controller.signal.aborted && live())
          channel.send('reply', active.proof, [
            handshake.reply('output' in result),
            Date.now() < expiresAt ? result : { callId, reason: 'timeout' },
          ])
      } finally {
        clearTimeout(timer)
        active.active = undefined
      }
    }

    channel.onEvent = (kind, args) => {
      check(live())
      const [proof, data] = args
      check(token(proof))
      const active = attempt
      if (!active || active.proof !== proof) return // late frame from a closed turn
      if (kind === 'end' && args.length === 1) {
        finish(active, false)
        return
      }
      check(args.length === (kind === 'invoke' ? 4 : 2))
      if (kind === 'bind') {
        check(!active.turn && Date.now() < active.bindBy && uuid(data))
        active.turn = Object.freeze({
          lease,
          conversationId: active.conversationId,
          assistantId: data,
          destination: active.destination,
          expiresAt: lease.expiresAt,
          revoked: active.lifetime.signal,
        })
      } else if (kind === 'confirmed') {
        check(active.active && !active.active.controller.signal.aborted)
        active.active.handshake.confirm(data)
      } else if (kind === 'cancel') {
        const { callId } = mcpCancelSchema.parse(data)
        if (active.active?.request.callId === callId) active.active.controller.abort()
      } else if (kind === 'invoke') {
        void invoke(active, data, args[2], args[3]).catch(stop)
      } else stop()
    }
    check(live())
    return Object.freeze({ lease, start, prepare, close })
  } catch {
    life.abort()
    throw new Error('unavailable')
  }
}
