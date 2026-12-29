import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CloudComputerAction, CloudComputerPoll, CloudComputerReply, CloudProjectFileAction } from '@best/contracts'
import { AgentManager } from '../../../../src/main/tasks/manager'
import { localToolsAvailable } from '../../../../src/main/projects/access'
import {
  CloudComputerClient,
  type CloudBinding,
  type CloudBindingContext,
  type CloudLinkStatus,
} from '../../../../src/main/computer-use/cloud-client'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

const waitFor = async (fn: () => boolean) => {
  const end = Date.now() + 1000
  while (Date.now() < end) {
    if (fn()) return
    await tick()
  }
  throw new Error('waitFor timeout')
}

const envelope = (data: unknown) =>
  new Response(JSON.stringify({ code: 0, message: 'ok', data, requestId: 'req' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

type Call = { op: string; headers: Record<string, string>; body: Record<string, unknown> }

/** In-memory long-polling server that honours request AbortSignal on close. */
function createServer() {
  const calls: Call[] = []
  const queued: CloudComputerPoll[] = []
  const pending: Array<(poll: CloudComputerPoll) => void> = []
  const longPollAborted = vi.fn()
  let holdCancel = false
  let releaseCancel: (() => void) | undefined
  let holdReply = false
  let releaseReply: (() => void) | undefined
  let failReplyOnce = false
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const op = url.pathname.split('/').pop()!
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const signal = init?.signal
    // Like real fetch, a request whose signal is aborted rejects.
    if (signal?.aborted) throw new Error('aborted')
    if (op === 'poll') {
      const queuedPoll = queued.shift()
      calls.push({ op, headers, body })
      if (queuedPoll) return envelope(queuedPoll)
      return envelope(
        await new Promise<CloudComputerPoll>((resolve, reject) => {
          const onAbort = () => {
            const index = pending.indexOf(settle)
            if (index >= 0) pending.splice(index, 1)
            longPollAborted()
            reject(new Error('aborted'))
          }
          const settle = (poll: CloudComputerPoll) => {
            signal?.removeEventListener('abort', onAbort)
            resolve(poll)
          }
          pending.push(settle)
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted) onAbort()
        }),
      )
    }
    calls.push({ op, headers, body })
    if (op === 'reply') {
      if (failReplyOnce) {
        failReplyOnce = false
        return new Response('nope', { status: 500 })
      }
      if (holdReply) {
        holdReply = false
        return await new Promise<Response>((resolve) => {
          releaseReply = () => resolve(envelope({ ok: true }))
        })
      }
    }
    if (op === 'cancel' && holdCancel) {
      return await new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal?.addEventListener(
          'abort',
          () => {
            releaseCancel = undefined
            reject(new Error('aborted'))
          },
          { once: true },
        )
        releaseCancel = () => resolve(envelope({ ok: true }))
      })
    }
    return envelope({ ok: true })
  })
  const releasePoll = (value: CloudComputerPoll) => {
    const next = pending.shift()
    if (next) next(value)
    else queued.push(value)
  }
  const pollRequests = () => calls.filter((c) => c.op === 'poll').length
  const holdsPoll = () => pending.length > 0
  const holdCancelReply = () => {
    holdCancel = true
  }
  const awaitingCancel = () => releaseCancel !== undefined
  const releaseCancelReply = () => {
    const release = releaseCancel
    releaseCancel = undefined
    release?.()
  }
  const holdReplyOnce = () => {
    holdReply = true
  }
  const awaitingReply = () => releaseReply !== undefined
  const releaseReplyNow = () => {
    const release = releaseReply
    releaseReply = undefined
    release?.()
  }
  const failNextReply = () => {
    failReplyOnce = true
  }
  return {
    fetch,
    calls,
    releasePoll,
    pollRequests,
    holdsPoll,
    longPollAborted,
    holdCancelReply,
    awaitingCancel,
    releaseCancelReply,
    holdReplyOnce,
    awaitingReply,
    releaseReplyNow,
    failNextReply,
  }
}

type BindingEntry = {
  ctx: CloudBindingContext
  signal: AbortSignal
  execute: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  resolve: (result: { ok: boolean; text: string }) => void
}

function makeBindings() {
  const bindings: BindingEntry[] = []
  const factory = (ctx: CloudBindingContext): CloudBinding => {
    const entry = {
      ctx,
      signal: ctx.signal,
      execute: vi.fn(
        () =>
          new Promise<{ ok: boolean; text: string }>((resolve) => {
            entry.resolve = resolve
          }),
      ),
      dispose: vi.fn(async () => {}),
      resolve: (() => {}) as BindingEntry['resolve'],
    }
    bindings.push(entry)
    return { execute: entry.execute, dispose: entry.dispose }
  }
  return { bindings, factory }
}

const jobFor = (
  assistantId: string,
  conversationId: string,
  action: CloudComputerAction = { action: 'windows', app: 'Notes' },
) => ({ id: randomUUID(), conversationId, assistantId, action })

const pollOf = (
  activeAssistantId: string | null,
  job: ReturnType<typeof jobFor> | null = null,
): CloudComputerPoll => ({ activeAssistantId, job })

let originalFetch: typeof fetch

beforeEach(() => {
  originalFetch = globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe.runIf(localToolsAvailable)('single-turn project file devices', () => {
  let cleanup: () => Promise<void>
  afterEach(async () => cleanup())

  async function setup() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-project-files-'))
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const manager = new AgentManager({
      userId: 1,
      valid: () => true,
      notify() {},
      engines: [],
      confirm: async () => true,
      choose: async () => root,
      cloud: { api: 'https://best.example', token: () => 'token' },
    })
    cleanup = async () => {
      await manager.stop()
      rmSync(root, { recursive: true, force: true })
    }
    const projectId = (await manager.request({ op: 'pick' })).projects[0].id
    const deviceId = randomUUID()
    const conversationId = randomUUID()
    const assistantId = randomUUID()
    const open = { op: 'open', userId: 1, deviceId, projectId, conversationId } as const
    const start = () => manager.projectFiles(open, () => true)
    const close = () => manager.projectFiles({ op: 'close', deviceId }, () => true)
    const fileJob = (action: CloudProjectFileAction) => ({ id: randomUUID(), assistantId, conversationId, action })
    const send = async (action: CloudProjectFileAction) => {
      const job = fileJob(action)
      server.releasePoll({ activeAssistantId: assistantId, job })
      const reply = () => server.calls.find((c) => c.op === 'reply' && c.body.id === job.id)
      await waitFor(() => !!reply())
      return reply()!.body.result as CloudComputerReply['result']
    }
    return { root, server, manager, open, start, close, assistantId, fileJob, send }
  }

  it('uses the authorized directory, sends only bounded relative file results and stops on revocation', async () => {
    const { root, server, manager, open, start, close, send } = await setup()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/file.txt'), 'first\r\nsecond\r\nthird\r\n')
    writeFileSync(join(root, 'long.txt'), 'x'.repeat(13_000))
    writeFileSync(join(root, 'lines.txt'), 'test\n'.repeat(220))
    writeFileSync(join(root, 'token.json'), 'secret')
    writeFileSync(join(root, '.env'), 'private')
    writeFileSync(join(root, 'binary'), Buffer.from([0, 1]))
    symlinkSync('src/file.txt', join(root, 'link.txt'))
    symlinkSync('src', join(root, 'alias'))
    await expect(manager.projectFiles({ ...open, userId: 2 }, () => true)).rejects.toThrow()
    await expect(manager.projectFiles(open, () => false)).rejects.toThrow()
    expect(server.calls).toEqual([])
    await start()
    expect(server.calls[0].body).toEqual({
      id: open.deviceId, name: '项目文件', kind: 'project', conversationId: open.conversationId,
    })
    expect(server.calls[0].headers['x-best-computer-id']).toBe(open.deviceId)
    const listing = await send({ fileOp: 'search', query: '' })
    expect(listing.text).toContain('src/file.txt')
    expect(listing.text).not.toMatch(/token|\.env|link|alias/)
    const result = await send({ fileOp: 'read', path: 'src/file.txt', startLine: 2, endLine: 2 })
    expect(result).toEqual({ ok: true, text: 'src/file.txt（共 3 行）\n2\tsecond' })
    expect((await send({ fileOp: 'read', path: 'long.txt' })).text.length).toBeLessThanOrEqual(12_000)
    expect((await send({ fileOp: 'read', path: 'lines.txt' })).text).not.toContain('201\t')
    for (const path of ['token.json', 'link.txt', 'alias/file.txt', 'binary', 'missing']) {
      expect((await send({ fileOp: 'read', path })).ok).toBe(false)
    }
    expect(JSON.stringify(server.calls)).not.toContain(root)
    await manager.request({ op: 'revoke', projectId: open.projectId })
    expect(server.longPollAborted).toHaveBeenCalledOnce()
    await expect(start()).rejects.toThrow()
    await close()
    expect(server.calls.filter((c) => c.op === 'disconnect')).toHaveLength(1)
  })

  it.each(['wrong conversation', 'assistant changed', 'turn ended', 'computer command', 'traversal', 'hidden'])(
    'closes without reading or reconnecting on %s', async (reason) => {
      const { server, start, assistantId, fileJob, open } = await setup()
      await start()
      server.releasePoll(pollOf(assistantId))
      await waitFor(() => server.pollRequests() === 2)
      const active = reason === 'assistant changed' ? randomUUID() : assistantId
      const path = reason === 'traversal' ? '../file' : reason === 'hidden' ? '.env' : 'file'
      const job = fileJob({ fileOp: 'read', path })
      server.releasePoll({
        activeAssistantId: reason === 'turn ended' ? null : active,
        job: reason === 'turn ended' ? null
          : reason === 'computer command' ? jobFor(active, open.conversationId)
          : { ...job, assistantId: active, conversationId: reason === 'wrong conversation' ? randomUUID() : open.conversationId },
      })
      await waitFor(() => server.calls.some((c) => c.op === 'disconnect'))
      expect(server.calls.map((c) => c.op)).toEqual(['connect', 'poll', 'poll', 'disconnect'])
    },
  )

  it('cancels a pending open by device id and ignores a late connection response', async () => {
    const { server, start, close } = await setup()
    const delayed = Promise.withResolvers<Response>()
    server.fetch.mockImplementationOnce(() => delayed.promise)
    const opening = expect(start()).rejects.toThrow()
    await close()
    await close()
    delayed.resolve(envelope({ ok: true }))
    await opening
    await tick()
    expect(server.calls.map((c) => c.op)).toEqual(['disconnect'])
  })

  it('expires an idle file channel even if the renderer never closes it', async () => {
    const { server, start } = await setup()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await start()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(server.longPollAborted).toHaveBeenCalledOnce()
      expect(server.calls.map((c) => c.op)).toEqual(['connect', 'poll', 'disconnect'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not reply after the project grant or the renderer identity changes', async () => {
    const { manager, server, open, assistantId, fileJob } = await setup()
    let attached = true
    await manager.projectFiles(open, () => attached)
    attached = false
    server.releasePoll({ activeAssistantId: assistantId, job: fileJob({ fileOp: 'search', query: '' }) })
    await waitFor(() => server.calls.some((c) => c.op === 'disconnect'))
    expect(server.calls.map((c) => c.op)).toEqual(['connect', 'poll', 'disconnect'])
  })

  it('aborts in-flight polls on logout', async () => {
    const { server, manager, start } = await setup()
    await start()
    await manager.stop()
    expect(server.longPollAborted).toHaveBeenCalledOnce()
  })
})

describe('CloudComputerClient', () => {
  it.each([true, false])('rejects project actions before binding a non-project device (browser=%s)', async (browser) => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const bind = vi.fn(makeBindings().factory)
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't', browser }, bind, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistantId = randomUUID()
    server.releasePoll({
      activeAssistantId: assistantId,
      job: { id: randomUUID(), conversationId: randomUUID(), assistantId, action: { fileOp: 'read', path: 'file' } },
    })
    await waitFor(() => server.calls.some((c) => c.op === 'disconnect'))
    expect(bind).not.toHaveBeenCalled()
    await client.close()
  })

  it('connects with auth headers, keeps polling while an action runs and never replays a job', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const statuses: CloudLinkStatus[] = []
    let token = 't1'
    const client = new CloudComputerClient(
      { api: 'https://best.example', token: () => token },
      h.factory,
      (s) => statuses.push(s),
    )
    client.start()
    await waitFor(server.holdsPoll)
    expect(statuses[0]?.phase).toBe('connecting')
    const connect = server.calls[0]
    expect(connect.op).toBe('connect')
    expect(connect.headers.authorization).toBe('Bearer t1')
    const id = connect.headers['x-best-computer-id']
    const key = connect.headers['x-best-computer-key']
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(connect.body.id).toBe(id)
    expect(connect.body.name).toBe(`本机 Mac · ${id!.slice(0, 4)}`)
    expect(JSON.stringify(statuses)).not.toContain(key)

    token = 't2'
    const assistant = randomUUID()
    const conversation = randomUUID()
    // An active assistant without a job does not create a binding.
    server.releasePoll(pollOf(assistant))
    await waitFor(() => server.pollRequests() === 2 && server.holdsPoll())
    expect(h.bindings.length).toBe(0)
    expect(server.calls.filter((c) => c.op === 'poll').at(-1)?.headers.authorization).toBe('Bearer t2')

    const job = jobFor(assistant, conversation)
    server.releasePoll(pollOf(assistant, job))
    await waitFor(() => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    expect(binding.ctx.assistantId).toBe(assistant)
    expect(binding.ctx.conversationId).toBe(conversation)
    expect(binding.execute).toHaveBeenCalledWith(job.action, expect.any(AbortSignal))
    // The next poll re-delivers the running job while execution is pending: no replay.
    server.releasePoll(pollOf(assistant, job))
    await waitFor(() => server.pollRequests() === 4 && server.holdsPoll())
    expect(binding.execute).toHaveBeenCalledTimes(1)
    expect(h.bindings.length).toBe(1)
    binding.resolve({ ok: true, text: 'done' })
    await waitFor(() => server.calls.some((c) => c.op === 'reply'))
    const reply = server.calls.find((c) => c.op === 'reply')
    expect(reply?.body).toMatchObject({ id: job.id, assistantId: assistant, result: { ok: true, text: 'done' } })
    await client.close()
    expect(server.calls.some((c) => c.op === 'disconnect')).toBe(true)
  })

  it('aborts and disposes the binding when activeAssistantId changes and drops stale jobs', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const first = randomUUID()
    const second = randomUUID()
    const conversation = randomUUID()
    const firstJob = jobFor(first, conversation)
    server.releasePoll(pollOf(first, firstJob))
    await waitFor(() => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll())
    const b1 = h.bindings[0]
    // The active assistant moved on: the old binding is aborted and disposed at once.
    server.releasePoll(pollOf(second, jobFor(first, conversation)))
    await waitFor(() => b1.dispose.mock.calls.length === 1 && server.holdsPoll())
    expect(b1.signal.aborted).toBe(true)
    expect(() => b1.ctx.active()).toThrow()
    expect(h.bindings.length).toBe(1)
    expect(b1.execute).toHaveBeenCalledTimes(1)
    // A valid job for the new assistant creates a fresh binding with its own conversation.
    const secondJob = jobFor(second, conversation)
    server.releasePoll(pollOf(second, secondJob))
    await waitFor(() => h.bindings.length === 2 && server.holdsPoll())
    expect(h.bindings[1].ctx.assistantId).toBe(second)
    expect(h.bindings[1].ctx.conversationId).toBe(conversation)
    expect(h.bindings[1].execute).toHaveBeenCalledTimes(1)
    await client.close()
  })

  it('rejects a different conversation and concurrent jobs', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    const conversation = randomUUID()
    // A job whose assistantId does not match activeAssistantId never creates a binding.
    server.releasePoll(pollOf(assistant, jobFor(randomUUID(), conversation)))
    await waitFor(() => server.pollRequests() === 2 && server.holdsPoll())
    expect(h.bindings.length).toBe(0)
    const job = jobFor(assistant, conversation)
    const other = jobFor(assistant, randomUUID())
    server.releasePoll(pollOf(assistant, job))
    await waitFor(() => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    expect(binding.ctx.conversationId).toBe(conversation)
    // A concurrent job with another id is not started.
    server.releasePoll(pollOf(assistant, jobFor(assistant, conversation)))
    await waitFor(() => server.pollRequests() === 4 && server.holdsPoll())
    expect(binding.execute).toHaveBeenCalledTimes(1)
    // A job for another conversation is refused as well.
    server.releasePoll(pollOf(assistant, other))
    await waitFor(() => server.pollRequests() === 5 && server.holdsPoll())
    expect(binding.execute).toHaveBeenCalledTimes(1)
    expect(() => binding.ctx.active()).not.toThrow()
    binding.resolve({ ok: true, text: 'ok' })
    await waitFor(() => server.calls.some((c) => c.op === 'reply'))
    expect(server.calls.find((c) => c.op === 'reply')?.body).toMatchObject({ id: job.id })
    // Even after the reply succeeds and execution is done, another conversation is still refused.
    server.releasePoll(pollOf(assistant, other))
    await waitFor(server.holdsPoll)
    expect(h.bindings.length).toBe(1)
    expect(binding.execute).toHaveBeenCalledTimes(1)
    expect(() => binding.ctx.active()).not.toThrow()
    await client.close()
  })

  it('sends cancel and ends the round on stop', async () => {
    const server = createServer()
    server.holdCancelReply()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    const conversation = randomUUID()
    const job = jobFor(assistant, conversation)
    server.releasePoll(pollOf(assistant, job))
    await waitFor(
      () => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll(),
    )
    const binding = h.bindings[0]
    binding.ctx.stop()
    // The binding is revoked synchronously: active() throws and the signal is aborted.
    expect(binding.signal.aborted).toBe(true)
    expect(() => binding.ctx.active()).toThrow()
    await waitFor(() => server.awaitingCancel())
    expect(binding.dispose).toHaveBeenCalled()
    const cancel = server.calls.find((c) => c.op === 'cancel')
    expect(cancel?.body).toEqual({ assistantId: assistant })
    // While cancel is pending a late job for the same assistant is rejected.
    await waitFor(server.holdsPoll)
    const lateJob = jobFor(assistant, conversation)
    server.releasePoll(pollOf(assistant, lateJob))
    await waitFor(server.holdsPoll)
    expect(h.bindings.length).toBe(1)
    expect(binding.execute).toHaveBeenCalledTimes(1)
    // After cancel completes the same assistant's job is still rejected.
    server.releaseCancelReply()
    await waitFor(server.holdsPoll)
    server.releasePoll(pollOf(assistant, jobFor(assistant, conversation)))
    await waitFor(server.holdsPoll)
    expect(h.bindings.length).toBe(1)
    expect(binding.execute).toHaveBeenCalledTimes(1)
    expect(server.calls.some((c) => c.op === 'reply')).toBe(false)
    // Another conversation can still be served afterwards.
    const nextAssistant = randomUUID()
    const nextJob = jobFor(nextAssistant, randomUUID())
    server.releasePoll(pollOf(nextAssistant, nextJob))
    await waitFor(() => h.bindings.length === 2 && h.bindings[1].execute.mock.calls.length === 1)
    expect(h.bindings[1].ctx.conversationId).toBe(nextJob.conversationId)
    await client.close()
  })

  it('fails on a poll error, cleans up and emits error status', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const statuses: CloudLinkStatus[] = []
    const client = new CloudComputerClient(
      { api: 'https://best.example', token: () => 't' },
      h.factory,
      (s) => statuses.push(s),
    )
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    server.releasePoll(pollOf(assistant, jobFor(assistant, randomUUID())))
    await waitFor(() => h.bindings.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    server.fetch.mockImplementationOnce(async () => new Response('nope', { status: 500 }))
    // Release the current poll so the next poll picks up the mocked 500.
    server.releasePoll(pollOf(assistant))
    await waitFor(() => statuses.at(-1)?.phase === 'error')
    expect(binding.signal.aborted).toBe(true)
    expect(() => binding.ctx.active()).toThrow()
    expect(binding.dispose).toHaveBeenCalled()
    await client.close()
  })

  it('rejects non-https non-loopback api urls', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const statuses: CloudLinkStatus[] = []
    for (const api of ['http://example.com', 'http://10.0.0.5', 'ftp://x', 'https://best.example/api']) {
      const client = new CloudComputerClient({ api, token: () => 't' }, makeBindings().factory, (s) =>
        statuses.push(s),
      )
      client.start()
      await client.close()
    }
    expect(statuses.every((s) => s.phase === 'error' || s.phase === 'off')).toBe(true)
    expect(server.calls).toEqual([])
  })

  it('aborts the binding and disconnects immediately on close', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'http://127.0.0.1:3000', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    server.releasePoll(pollOf(assistant, jobFor(assistant, randomUUID())))
    await waitFor(() => h.bindings.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    const closing = client.close()
    expect(binding.signal.aborted).toBe(true)
    await closing
    expect(server.calls.some((c) => c.op === 'disconnect')).toBe(true)
    expect(Object.keys(server.calls.find((c) => c.op === 'disconnect')!.body)).toEqual([])
    expect(server.longPollAborted).toHaveBeenCalled()
  })

  it('dispatches the next job as soon as reply is accepted and never concurrently', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    const conversation = randomUUID()
    const first = jobFor(assistant, conversation)
    server.releasePoll(pollOf(assistant, first))
    await waitFor(
      () => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll(),
    )
    const binding = h.bindings[0]
    server.holdReplyOnce()
    binding.resolve({ ok: true, text: 'first' })
    await waitFor(() => server.awaitingReply() && server.holdsPoll())
    // The server can hand out the next job before the reply response is delivered.
    const second = jobFor(assistant, conversation, { action: 'observe', app: 'Notes', windowId: 'win-1' })
    server.releasePoll(pollOf(assistant, second))
    await waitFor(server.holdsPoll)
    expect(binding.execute).toHaveBeenCalledTimes(1)
    server.releaseReplyNow()
    await waitFor(() => binding.execute.mock.calls.length === 2)
    const reply = server.calls.find((c) => c.op === 'reply')?.body as unknown as CloudComputerReply
    expect(reply).toMatchObject({ id: first.id })
    expect(binding.execute.mock.calls[1]?.[0]).toEqual(second.action)
    await client.close()
  })

  it('errors once when the reply fails with 500 without re-executing or leaking close', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const statuses: CloudLinkStatus[] = []
    const client = new CloudComputerClient(
      { api: 'https://best.example', token: () => 't' },
      h.factory,
      (s) => statuses.push(s),
    )
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    const job = jobFor(assistant, randomUUID())
    server.releasePoll(pollOf(assistant, job))
    await waitFor(() => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    server.failNextReply()
    binding.resolve({ ok: true, text: 'done' })
    await waitFor(() => statuses.at(-1)?.phase === 'error')
    expect(server.calls.filter((c) => c.op === 'reply')).toHaveLength(1)
    expect(binding.execute).toHaveBeenCalledTimes(1)
    expect(binding.signal.aborted).toBe(true)
    expect(binding.dispose).toHaveBeenCalledTimes(1)
    expect(server.calls.filter((c) => c.op === 'disconnect')).toHaveLength(1)
    const firstClose = client.close()
    expect(client.close()).toBe(firstClose)
    await firstClose
    expect(server.calls.filter((c) => c.op === 'disconnect')).toHaveLength(1)
  })

  it('revokes the old binding on poll(null) and drops a late execute resolve', async () => {
    const server = createServer()
    globalThis.fetch = server.fetch as unknown as typeof fetch
    const h = makeBindings()
    const client = new CloudComputerClient({ api: 'https://best.example', token: () => 't' }, h.factory, () => {})
    client.start()
    await waitFor(server.holdsPoll)
    const assistant = randomUUID()
    const job = jobFor(assistant, randomUUID())
    server.releasePoll(pollOf(assistant, job))
    await waitFor(() => h.bindings.length === 1 && h.bindings[0].execute.mock.calls.length === 1 && server.holdsPoll())
    const binding = h.bindings[0]
    // The round ends while the executor is still running: the old binding is revoked at once.
    server.releasePoll(pollOf(null))
    await waitFor(() => binding.dispose.mock.calls.length === 1 && server.holdsPoll())
    expect(binding.signal.aborted).toBe(true)
    expect(() => binding.ctx.active()).toThrow()
    // A late resolve must not trigger any reply.
    binding.resolve({ ok: true, text: 'late' })
    await tick()
    await waitFor(server.holdsPoll)
    expect(server.calls.some((c) => c.op === 'reply')).toBe(false)
    // The next assistant works normally.
    const nextAssistant = randomUUID()
    const nextJob = jobFor(nextAssistant, randomUUID())
    server.releasePoll(pollOf(nextAssistant, nextJob))
    await waitFor(
      () => h.bindings.length === 2 && h.bindings[1].execute.mock.calls.length === 1 && server.holdsPoll(),
    )
    const second = h.bindings[1]
    expect(second.ctx.assistantId).toBe(nextAssistant)
    expect(second.ctx.conversationId).toBe(nextJob.conversationId)
    // A stale poll with the old assistant and an old job id must not revoke the newer binding.
    server.releasePoll(pollOf(assistant, job))
    await waitFor(server.holdsPoll)
    expect(h.bindings.length).toBe(2)
    expect(second.dispose).not.toHaveBeenCalled()
    expect(second.signal.aborted).toBe(false)
    expect(() => second.ctx.active()).not.toThrow()
    await client.close()
  })
})
