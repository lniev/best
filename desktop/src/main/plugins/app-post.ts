import {
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  pluginParamsSchema,
  pluginResourcesSchema,
  preparePluginAppReadSchema,
  readPluginResourcesSchema,
} from '@best/contracts'
import type { AppPost, AppTarget } from '@best/workspace/plugin-app-host'
import { check } from '../device/channel'
import type { Send } from '../local-host/messages'

const auth = '/api/auth/plugin-app/'
const root = '/api/agent/plugins/'
const id = pluginParamsSchema.shape.installationId
const channel = readPluginResourcesSchema.extend(pluginParamsSchema.shape)
const targetSchema = pluginResourcesSchema.omit({ files: true })

type Phase = 'new' | 'resources' | 'activate' | 'input' | 'prepare' | 'decide' | 'waiting' | 'closed'

function exact(value: unknown, ...keys: string[]): asserts value is Record<string, unknown> {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  )
}

// App12 owns the reader, the verified display and the single-use gestures.
// Pin the requests it makes to one stream and one outstanding intent.
export function appPost(target: AppTarget, send: Send, source: () => string[]) {
  const { installationId, revisionId, viewId, version } = target
  const app = root + 'v2/' + installationId + '/read/app/'
  const used = new Set<string>()
  let phase: Phase = 'new'
  let stream: AbortSignal | undefined
  let failed = false
  let prepared: string | undefined
  let pending: { request: string; intent: string; confirmed: boolean; next: Phase; completed: number } | undefined

  function once(value: unknown) {
    const key = id.parse(value)
    check(!used.has(key))
    used.add(key)
    return key
  }

  function admit(path: string, init: AppPost): Phase {
    exact(
      init,
      'method',
      'body',
      'headers',
      'credentials',
      'cache',
      'redirect',
      'referrerPolicy',
      'signal',
      'keepalive',
    )
    const { headers, credentials, signal, keepalive } = init
    check(
      phase !== 'closed' &&
        init.method === 'POST' &&
        init.redirect === 'error' &&
        init.cache === 'no-store' &&
        init.referrerPolicy === 'no-referrer' &&
        signal instanceof AbortSignal &&
        !signal.aborted &&
        typeof keepalive === 'boolean' &&
        typeof init.body === 'string' &&
        Buffer.byteLength(init.body) <= 102400,
    )
    const body: unknown = JSON.parse(init.body)
    check(JSON.stringify(body) === init.body && headers['Content-Type'] === 'application/json')
    if (path === auth + 'channel' || path === auth + 'control') {
      exact(headers, 'Content-Type')
      check(credentials === 'include')
    } else check(credentials === 'omit')
    if (keepalive) {
      exact(body, 'kind', 'closeKey')
      check(path === auth + 'control' && body.kind === 'close' && stream?.aborted && signal !== stream)
      once(body.closeKey)
      return 'closed'
    }
    check(!failed)
    if (path === auth + 'channel') {
      const input = channel.parse(body)
      check(
        phase === 'new' &&
          input.installationId === installationId &&
          input.expectedVersion === version &&
          input.revisionId === revisionId &&
          input.viewId === viewId,
      )
      stream = signal
      return 'resources'
    }
    check(stream === signal)
    if (path === root + installationId + '/resources') {
      exact(headers, 'Content-Type', 'X-Best-App-Step')
      const input = readPluginResourcesSchema.parse(body)
      check(
        phase === 'resources' &&
          input.expectedVersion === version &&
          input.revisionId === revisionId &&
          input.viewId === viewId,
      )
      once(headers['X-Best-App-Step'])
      return 'activate'
    }
    if (path === auth + 'control') {
      if (phase === 'activate') {
        exact(body, 'kind', 'challenge', 'target')
        check(body.kind === 'activate' && JSON.stringify(targetSchema.parse(body.target)) === JSON.stringify(target))
        once(body.challenge)
        return 'input'
      }
      exact(body, 'kind', 'challenge', 'request', 'intent')
      check(
        phase === 'waiting' &&
          pending &&
          !pending.confirmed &&
          body.kind === 'action' &&
          body.request === pending.request &&
          JSON.stringify(body.intent) === pending.intent,
      )
      once(body.challenge)
      source()
      pending.confirmed = true
      return 'waiting'
    }

    exact(headers, 'Content-Type', 'X-Best-App-Step', 'X-Best-App-Request')
    check((phase === 'input' || phase === 'prepare' || phase === 'decide') && path === app + phase)
    const links = source()
    if (phase === 'input') {
      const input = describePluginAppReadSchema.parse(body)
      check(
        input.expectedVersion === version &&
          input.expectedRevisionId === revisionId &&
          input.viewId === viewId &&
          links.includes(JSON.stringify(input.link)),
      )
    } else if (phase === 'prepare') {
      prepared = preparePluginAppReadSchema.parse(body).requestId
    } else {
      check(decidePluginAppReadSchema.parse(body).requestId === prepared)
      prepared = undefined
    }
    once(headers['X-Best-App-Step'])
    pending = {
      request: once(headers['X-Best-App-Request']),
      intent: JSON.stringify({ kind: phase, installationId, body }),
      confirmed: false,
      completed: 0,
      next: phase === 'input' ? 'prepare' : phase === 'prepare' ? 'decide' : 'input',
    }
    return 'waiting'
  }

  return {
    ready: () => phase === 'input' && !failed && !stream?.aborted,
    async post(path: string, init: AppPost) {
      try {
        const next = admit(path, init)
        phase = next === 'closed' ? 'closed' : 'waiting'
        const response = await send(path, init)
        if (next === 'closed') return response
        if (failed || stream?.aborted || (response.ok && next === 'waiting' && !pending?.confirmed)) {
          void response.body?.cancel().catch(() => {})
          throw new Error()
        }
        if (response.status !== 200) failed = true
        else if (next !== 'waiting') phase = next
        else if (pending && ++pending.completed === 2) {
          phase = pending.next
          pending = undefined
        }
        return response
      } catch {
        failed = true
        pending = undefined
        throw new DOMException('应用请求已失效', 'AbortError')
      }
    },
  }
}
