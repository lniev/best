import { randomUUID } from 'node:crypto'
import {
  pluginReadOptionsSchema,
  pluginResourcesSchema,
  successResponseSchema,
  type PluginReadDeclaration,
} from '@best/contracts'
import type { AppHostOptions, AppSources, AppTarget } from '@best/workspace/plugin-app-host'
import { check } from '../device/channel'
import type { Login } from '../local-host/exchange'
import { appPost } from './app-post'

export type DesktopAppAccess = Readonly<
  Pick<AppHostOptions, 'target' | 'signal' | 'login' | 'current' | 'post'> & {
    sources(signal: AbortSignal): Promise<AppSources>
  }
>

const schema = pluginResourcesSchema.omit({ files: true })
const envelope = successResponseSchema(pluginReadOptionsSchema).strict()

export function createAppAccess(
  api: string,
  backend: Pick<Electron.Session, 'fetch'>,
  original: Login,
  credential: AbortController,
  target: AppTarget,
  declaration: PluginReadDeclaration,
  signal: AbortSignal,
  current: () => boolean,
  readable: () => boolean,
) {
  const { userId, expiresAt } = original
  const identity = Object.freeze({ userId, expiresAt, sessionId: randomUUID() })
  const login = () => (!credential.signal.aborted && Date.now() < expiresAt ? identity : null)
  const { installationId, version: expectedVersion, revisionId: expectedRevisionId } = target
  const body = { expectedVersion, expectedRevisionId }
  let reader: AbortController | undefined
  let snapshot: AppSources | undefined

  function invalidate() {
    const old = reader
    reader = snapshot = undefined
    old?.abort()
  }

  async function send(path: string, init: RequestInit) {
    const live = () => login() && !init.signal?.aborted && (init.keepalive || current())
    check(init.signal && live())
    const headers = new Headers(init.headers)
    headers.set('Origin', api)
    headers.set('Authorization', 'Bearer ' + original.accessToken)
    const url = api + path
    const response = await backend.fetch(url, {
      method: 'POST',
      body: init.body,
      headers,
      credentials: init.credentials,
      keepalive: init.keepalive,
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([init.signal, init.keepalive ? credential.signal : signal]),
    })
    if (response.status === 401) credential.abort()
    if (!live() || response.redirected || (response.url && response.url !== url)) {
      void response.body?.cancel().catch(() => {})
      throw new Error()
    }
    return response
  }

  const channel = appPost(target, send, () => {
    check(snapshot && snapshot.current())
    return snapshot.tools.map((tool) => JSON.stringify(tool.link))
  })

  // An ordinary options read may disprove a selection, never create one.
  async function observe(response: Response) {
    const original = snapshot
    if (!original?.current()) return
    try {
      const next = await readOptions(response.clone())
      const same =
        original.tools.length === next.tools.length &&
        original.tools.every((tool) => next.tools.some((value) => JSON.stringify(value) === JSON.stringify(tool)))
      if (snapshot === original && !same) invalidate()
    } catch {
      if (snapshot === original) invalidate()
    }
  }

  async function sources(owner: AbortSignal): Promise<AppSources> {
    check(channel.ready() && current() && readable() && !owner.aborted)
    invalidate()
    const start = Date.now()
    const request = new AbortController()
    reader = request
    const life = AbortSignal.any([owner, signal, request.signal, AbortSignal.timeout(15000)])
    const valid = () => {
      const age = Date.now() - start
      return !life.aborted && age >= 0 && age < 15000 && current() && readable() && request === reader
    }
    try {
      const response = await send('/api/agent/plugins/v2/' + installationId + '/read/options', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        signal: life,
      })
      const data = await readOptions(response)
      check(valid() && channel.ready())
      snapshot = Object.freeze({ ...data, signal: life, current: valid })
      return snapshot
    } catch {
      request.abort()
      throw new DOMException('工具来源已失效', 'AbortError')
    }
  }

  async function readOptions(response: Response) {
    if (
      response.status !== 200 ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '') ||
      !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '') ||
      response.headers.has('set-cookie')
    ) {
      void response.body?.cancel().catch(() => {})
      throw new Error()
    }
    const { requestId, data } = envelope.parse(await response.json())
    const { at, sidebarView, links, candidates } = data
    check(
      requestId === response.headers.get('x-request-id') &&
        at.installationId === installationId &&
        at.expectedRevisionId === expectedRevisionId &&
        at.expectedVersion === expectedVersion &&
        sidebarView === target.viewId &&
        JSON.stringify(data.declaration) === JSON.stringify(declaration),
    )
    const tools = links.map((link) => {
      const candidate = candidates.find((c) => c.tools.list.some((tool) => tool.id === link.toolId))
      check(candidate)
      const { connection, origin } = candidate
      const tool = candidate.tools.list.find((item) => item.id === link.toolId)
      check(tool)
      return Object.freeze({
        link: Object.freeze(link),
        connectionId: connection.connectionId,
        serviceId: connection.serviceId,
        service: connection.label,
        name: tool.name,
        origin,
        hasCredential: connection.hasCredential,
      })
    })
    return { at: Object.freeze(at), sidebarView, tools: Object.freeze(tools) }
  }

  const access: DesktopAppAccess = Object.freeze({
    target,
    signal,
    login,
    current: (value: AppTarget) => current() && JSON.stringify(schema.safeParse(value).data) === JSON.stringify(target),
    post: channel.post,
    sources,
  })
  return { access, invalidate, observe }
}
