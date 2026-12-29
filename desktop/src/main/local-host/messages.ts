import {
  conversationSchema, sendMessageSchema, skillSchema, successResponseSchema, type SendMessageDto,
} from '@best/contracts'
import { check, token, uuid } from '../device/channel'
import type { Login } from './exchange'
import type { Manager } from './manager'
import type { Ask } from './prompt'

export type Send = (url: string, init: RequestInit) => Promise<Response>

async function finishStream(response: Response, end: () => void) {
  if (!response.ok || !response.body || !/^text\/event-stream(;|$)/i.test(response.headers.get('content-type') ?? '')) {
    end()
    return response
  }
  const reader = response.body.getReader()
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          end()
          controller.close()
        } else controller.enqueue(chunk.value)
      } catch (error) {
        end()
        controller.error(error)
      }
    },
    cancel() {
      end()
      return reader.cancel()
    },
  }), { status: response.status, headers: response.headers })
}

export function parseMessage(api: string, url: string, init: RequestInit) {
  const route = /^\/api\/agent\/conversations\/([^/]+)\/messages$/.exec(new URL(url).pathname)
  if (!route || !uuid(route[1]) || url !== api + route[0] || init.method !== 'POST' ||
    init.redirect !== 'error' || init.credentials !== 'omit' || !init.signal ||
    !(init.body instanceof ArrayBuffer) || init.body.byteLength > 131072) return
  try {
    const body = new Uint8Array(init.body)
    const raw = new TextDecoder('utf8', { fatal: true }).decode(body)
    const input = sendMessageSchema.parse(JSON.parse(raw))
    // Match the application's JSON.stringify wire format. Ambiguous duplicate
    // keys and noncanonical encodings can never receive a device proof.
    if (JSON.stringify(JSON.parse(raw)) !== raw || !uuid(input.clientMessageId)) return
    return { conversationId: route[1], body, input }
  } catch { return }
}

export async function forward(
  api: string, login: Login, manager: Manager, _ask: Ask, send: Send,
  url: string, init: RequestInit, valid: () => boolean,
) {
  const active = manager.running
  const parsed = parseMessage(api, url, init)
  const headers = new Headers(init.headers)
  if (!active || !parsed || headers.get('authorization') !== 'Bearer ' + login.accessToken ||
    headers.get('origin') !== api || headers.has('x-best-device-proof')) return send(url, init)
  const { conversationId, body, input } = parsed
  const { device, directory } = active
  const { clientMessageId } = input
  const lifetime = new AbortController()
  const parent = AbortSignal.any([manager.signal, device.lease.revoked, init.signal!])
  const signal = AbortSignal.any([parent, lifetime.signal])
  async function read(path: string) {
    const response = await send(api + '/api/agent/' + path, {
      method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { Origin: api, Authorization: 'Bearer ' + login.accessToken },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    check(response.status === 200 && !response.redirected)
    return response.json()
  }
  const ids = new Set<string>(direct(input))
  // Only a version-matched, owner-visible skill supplies dependency candidates.
  // B1 checks actual activation, original selection and permission independently.
  if ('skillId' in input) {
    check(uuid(input.skillId))
    const skill = successResponseSchema(skillSchema).parse(await read('skills/' + input.skillId)).data
    check(skill.id === input.skillId && skill.version === input.skillVersion && skill.enabled)
    for (const id of [...skill.requires ?? [], ...skill.optional ?? []]) ids.add(id)
  }
  const retry = 'retryOf' in input
  const tools = directory.tools.list.filter(t => t.status === 'available' && (retry || ids.has(t.id)))
  if (!tools.length) return send(url, init)
  const toolIds = tools.map(t => t.id)
  check(!manager.scope && valid() && !signal.aborted && toolIds.length <= 16)
  const conversation = successResponseSchema(conversationSchema).parse(await read('conversations/' + conversationId)).data
  check(conversation.id === conversationId && uuid(conversation.modelId))
  // Scope the proof to this turn's explicit model, even when
  // the prior conversation record still points at a different destination.
  const destination = ('modelId' in input && input.modelId) || conversation.modelId
  check(uuid(destination))
  // 已启用的本机 MCP 工具在本轮被选中后自动调用，结果自动回传给原选择的模型。
  const available = () => !signal.aborted && valid() && manager.running === active && Date.now() < login.expiresAt
  check(available() && !manager.scope)
  const scope = { conversationId, destination, toolIds, signal }
  manager.scope = scope
  const end = () => {
    if (manager.scope === scope) manager.scope = undefined
    lifetime.abort()
    parent.removeEventListener('abort', end)
  }
  parent.addEventListener('abort', end, { once: true })
  try {
    const proof = await device.prepare({ conversationId, clientMessageId, body, destination }, toolIds, signal)
    check(available() && token(proof))
    headers.set('X-Best-Device-Proof', proof)
    const response = await send(url, { ...init, headers, signal: parent })
    return await finishStream(response, end)
  } catch {
    end()
    return Response.error()
  }
}

function direct(input: SendMessageDto) {
  return 'content' in input ? input.mcpSelection?.toolIds ?? [] : []
}
