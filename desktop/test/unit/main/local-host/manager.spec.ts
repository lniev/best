import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { connectDevice, type DesktopDevice, type DeviceControls, type DeviceReview } from '../../../../src/main/device'
import { prepare } from '../../../../src/main/mcp/enrollment'
import { Manager, type Context } from '../../../../src/main/local-host/manager'
import { forward, type Send } from '../../../../src/main/local-host/messages'
import { newSettings } from '../../../../src/main/local-host/vault'
import * as deviceAuth from '../../../../src/main/local-host/exchange'
import { fixture } from './host.fixture'

vi.mock('../../../../src/main/device', () => ({ connectDevice: vi.fn() }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

function setup(multiple = false) {
  const f = fixture(multiple)
  const { window, login, config, lease, stop, directory, toolId } = f
  const settings = { ...newSettings(), deviceId: lease.deviceId, added: ['units'] }
  const store: Context['store'] = { load: async () => structuredClone(settings), save: vi.fn(), erase: vi.fn() }
  const ask = vi.fn<Context['ask']>(async (_title, _detail, _actions, _signal, shown) => { shown?.(); return 0 })
  let valid = true
  const manager = new Manager({ window, config, store, resources: '/synthetic', login: () => login, current: () => valid, ask })
  let controls!: DeviceControls
  const confirmed = vi.fn()
  const enabled = vi.fn()
  const device: DesktopDevice = {
    lease, close: vi.fn(async () => stop.abort()),
    prepare: vi.fn(async () => 'p'.repeat(43)),
    start: vi.fn(async (native, label, enable) => {
      controls = native
      expect(label).toBe('Length')
      const choice = await native.select(lease, stop.signal)
      if (!choice) throw new Error()
      const consent = await native.confirm(lease, choice, structuredClone(f.profile), stop.signal)
      confirmed(consent)
      if (consent !== 'share-declaration-v1') throw new Error()
      const pending = structuredClone(directory)
      for (const tool of pending.tools.list) tool.status = 'disabled'
      const ids = await enable(pending, stop.signal)
      if (!ids.length) throw new Error()
      enabled(ids)
      return { ...directory, tools: { list: directory.tools.list.filter(t => ids.includes(t.id)) } }
    }),
  }
  vi.mocked(connectDevice).mockResolvedValue(device)
  const conversationId = randomUUID()
  const destination = randomUUID()
  const body = JSON.stringify({ clientMessageId: randomUUID(), content: 'convert', mcpSelection: { toolIds: [toolId] } })
  const init = {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { Authorization: 'Bearer ' + login.accessToken, Origin: f.api },
    signal: new AbortController().signal, body: new TextEncoder().encode(body).buffer,
  } satisfies RequestInit
  const url = f.api + '/api/agent/conversations/' + conversationId + '/messages'
  const send = vi.fn<Send>(async (target, request) => {
    if (target === url) return new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    expect(target).toBe(url.slice(0, -9))
    expect(request.credentials).toBe('omit')
    return Response.json({ code: 0, message: 'ok', requestId: 'r', data: {
      id: conversationId, title: 'units', modelId: destination, pinnedAt: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } })
  })
  const run = () => forward(f.api, login, manager, ask, send, url, init, () => valid)
  return { ...f, manager, ask, store, device, body, destination, conversationId, init, confirmed, enabled,
    controls: () => controls, send, run, invalidate: () => { valid = false } }
}

it('requires explicit launch, then binds exact POST, destination and both native decisions until SSE ends', async () => {
  const f = setup()
  const { manager, ask, send, directory, toolId, lease, device, destination, conversationId } = f
  expect(connectDevice).not.toHaveBeenCalled()
  await manager.open()
  expect(ask.mock.calls.map(c => c[0])).toEqual(['本机 MCP 服务', 'Length', '允许本次启动并共享工具目录？', '本次启用此工具？'])
  expect(f.confirmed).toHaveBeenCalledExactlyOnceWith('share-declaration-v1')
  const detail = ask.mock.calls[2][1]
  for (const item of [
    f.config.api, f.config.endpoint, f.login.username, 'Length', '2025-11-25', '/synthetic/converter',
    '仅在本机使用的启动参数', '--stdio', f.profile.sha256, 'convert', f.profile.tools[0].definitionHash,
    '服务别名', '配置摘要', '定义指纹', '来源摘要', '声明版本 1', '输入和输出', '字段名', '范围', '枚举值',
    '不包含文件、路径、启动参数、凭据、实际调用参数或结果', '工具默认关闭',
  ]) expect(detail).toContain(item)
  expect(detail).not.toContain(f.login.accessToken)
  expect(ask.mock.calls[3][1]).toContain('只读声明不能保证没有副作用')
  expect(f.enabled).toHaveBeenCalledExactlyOnceWith([toolId])
  expect(device.prepare).not.toHaveBeenCalled()
  ask.mockClear()
  const response = await f.run()
  expect(ask).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledTimes(2)
  const [, sent] = send.mock.calls[1]
  expect(new Headers(sent.headers).get('x-best-device-proof')).toBe('p'.repeat(43))
  expect(new TextDecoder().decode(sent.body as ArrayBuffer)).toBe(f.body)
  const [message, selected, signal] = vi.mocked(device.prepare).mock.calls[0]
  expect(message.destination).toBe(destination)
  expect(new TextDecoder().decode(message.body)).toBe(f.body)
  expect(selected).toEqual([toolId])
  expect(signal.aborted).toBe(false)
  const native = f.controls()
  const callId = randomUUID()
  const assistantId = randomUUID()
  const review: DeviceReview = {
    lease, directory, localTool: f.profile.tools[0],
    turn: { lease, destination, conversationId, assistantId, expiresAt: lease.expiresAt, revoked: signal },
    request: { connectionId: directory.connection.connectionId, serviceId: directory.connection.serviceId, revision: 2,
      toolId, conversationId, assistantId, callId, arguments: { m: 1.25 } },
    approval: { approvalId: randomUUID(), callId, phase: 'invoke', expiresAt: new Date(lease.expiresAt).toISOString() },
  }
  expect(native.authorize(review.turn, review.request, review.localTool)).toBe(true)
  expect(native.authorize({ ...review.turn, destination: randomUUID() }, review.request, review.localTool)).toBe(false)
  const shown = vi.fn()
  expect((await native.review(review, signal, shown)).decision).toBe('allow')
  const release: DeviceReview = { ...review, approval: { ...review.approval, approvalId: randomUUID(), phase: 'release' },
    result: { callId, output: { cm: 125 } } }
  expect(native.canRelease(release)).toBe(true)
  expect((await native.review(release, signal, shown)).decision).toBe('allow')
  expect(shown).toHaveBeenCalledTimes(2)
  expect(ask).not.toHaveBeenCalled()
  await expect(f.device.start).toHaveBeenCalledOnce()
  expect(f.device.start).toHaveBeenCalledWith(expect.anything(), 'Length', expect.any(Function))
  expect(vi.mocked(device.start).mock.calls[0]).toHaveLength(3)
  expect(await response.text()).toContain('data: 1')
  expect(signal.aborted).toBe(true)
  expect(native.authorize(review.turn, review.request, review.localTool)).toBe(false)
  await manager.open()
  expect(manager.running).toBeUndefined()
  expect(device.close).toHaveBeenCalledOnce()
})

it('keeps both approval phases but denies calls for a revoked lease or a disabled tool without prompting', async () => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  const response = await f.run()
  const [message, selected, signal] = vi.mocked(f.device.prepare).mock.calls[0]
  expect(message.destination).toBe(f.destination)
  expect(selected).toEqual([f.toolId])
  const native = f.controls()
  const callId = randomUUID()
  const assistantId = randomUUID()
  const review: DeviceReview = {
    lease: f.lease, directory: f.directory, localTool: f.profile.tools[0],
    turn: { lease: f.lease, destination: f.destination, conversationId: f.conversationId, assistantId,
      expiresAt: f.lease.expiresAt, revoked: signal },
    request: { connectionId: f.directory.connection.connectionId, serviceId: f.directory.connection.serviceId, revision: 2,
      toolId: f.toolId, conversationId: f.conversationId, assistantId, callId, arguments: { m: 1.25 } },
    approval: { approvalId: randomUUID(), callId, phase: 'invoke', expiresAt: new Date(f.lease.expiresAt).toISOString() },
  }
  const released: DeviceReview = { ...review, approval: { ...review.approval, approvalId: randomUUID(), phase: 'release' },
    result: { callId, output: { cm: 125 } } }
  const disabled = { ...f.directory, tools: { list: f.directory.tools.list.map(t => ({ ...t, status: 'disabled' as const })) } }
  const disabledReview: DeviceReview = { ...review, directory: disabled }
  const disabledRelease: DeviceReview = { ...released, directory: disabled }
  expect(native.authorize(review.turn, review.request, review.localTool)).toBe(true)
  expect(native.canRelease(released)).toBe(true)
  expect(native.canRelease(disabledRelease)).toBe(false)
  const shown = vi.fn()
  await expect(native.review(disabledReview, signal, shown)).rejects.toThrow()
  await expect(native.review(disabledRelease, signal, shown)).rejects.toThrow('unavailable')
  expect(shown).not.toHaveBeenCalled()
  f.stop.abort()
  expect(native.authorize(review.turn, review.request, review.localTool)).toBe(false)
  expect(native.canRelease(released)).toBe(false)
  await expect(native.review(disabledReview, signal, shown)).rejects.toThrow()
  await expect(native.review(disabledRelease, signal, shown)).rejects.toThrow('unavailable')
  expect(f.ask).not.toHaveBeenCalled()
  expect(shown).not.toHaveBeenCalled()
  await response.body?.cancel().catch(() => undefined)
  await f.manager.close()
})

it.each(['different bearer', 'remote', 'ambiguous JSON', 'cancelled', 'lost focus', 'lease revoked', 'disabled tool'])
  ('does not attach a proof for %s', async reason => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  if (reason === 'different bearer') f.init.headers.Authorization = 'Bearer other'
  if (reason === 'remote') f.init.body = new TextEncoder().encode(f.body.replace(f.toolId, 'mcp.t' + randomUUID().replaceAll('-', '') + '@1')).buffer
  if (reason === 'ambiguous JSON') f.init.body = new TextEncoder().encode('{"content":"x",' + f.body.slice(1)).buffer
  if (reason === 'cancelled') f.init.signal = AbortSignal.abort()
  if (reason === 'lost focus') f.invalidate()
  if (reason === 'lease revoked') f.stop.abort()
  if (reason === 'disabled tool') for (const tool of f.manager.running!.directory.tools.list) tool.status = 'disabled'
  await f.run().catch(() => undefined)
  expect(f.ask).not.toHaveBeenCalled()
  expect(f.device.prepare).not.toHaveBeenCalled()
  for (const [, init] of f.send.mock.calls) expect(new Headers(init.headers).has('x-best-device-proof')).toBe(false)
  await f.manager.close()
})

it.each(['stream cancelled', 'lease revoked', 'stopped'])('immediately withdraws the pending proof when %s', async reason => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  const response = await f.run()
  expect(f.ask).not.toHaveBeenCalled()
  const signal = vi.mocked(f.device.prepare).mock.calls[0][2]
  if (reason === 'stream cancelled') await response.body?.cancel()
  else if (reason === 'lease revoked') f.stop.abort()
  else await f.manager.close()
  expect(f.ask).not.toHaveBeenCalled()
  expect(signal.aborted).toBe(true)
  expect(f.manager.scope).toBeUndefined()
  await f.manager.close()
  expect(f.device.close).toHaveBeenCalledOnce()
})

it('rejects startup without consent and removes the unstarted lease', async () => {
  const f = setup()
  f.ask.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(-1)
  await expect(f.manager.open()).rejects.toThrow()
  expect(f.confirmed).toHaveBeenCalledExactlyOnceWith(false)
  expect(f.enabled).not.toHaveBeenCalled()
  expect(f.manager.running).toBeUndefined()
  expect(f.device.close).toHaveBeenCalledOnce()
  expect(f.device.prepare).not.toHaveBeenCalled()
})

it.each(['lost focus', 'lease revoked', 'boolean instead of button'])('refuses late startup approval on %s', async mode => {
  const f = setup()
  f.ask.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockImplementationOnce(async () => {
    if (mode === 'lost focus') f.invalidate()
    if (mode === 'lease revoked') f.stop.abort()
    return mode === 'boolean instead of button' ? true as unknown as number : 0
  })
  await expect(f.manager.open()).rejects.toThrow()
  expect(f.confirmed).toHaveBeenCalledExactlyOnceWith(false)
  expect(f.enabled).not.toHaveBeenCalled()
  expect(f.device.prepare).not.toHaveBeenCalled()
  expect(f.device.close).toHaveBeenCalledOnce()
})

it('rejects mismatched profiles, choices, leases and cancellation before opening a native prompt', async () => {
  const f = setup()
  await f.manager.open()
  const { select, confirm } = f.controls()
  const signal = f.stop.signal
  const choice = (await select(f.lease, signal))!
  f.ask.mockClear()
  expect(await confirm({ ...f.lease }, choice, f.profile, signal)).toBe(false)
  expect(await confirm(f.lease, { ...choice, wireNames: ['other'] }, f.profile, signal)).toBe(false)
  expect(await confirm(f.lease, choice, { ...f.profile, argv: [] }, signal)).toBe(false)
  expect(await confirm(f.lease, choice, f.profile, AbortSignal.abort())).toBe(false)
  expect(f.ask).not.toHaveBeenCalled()
  await f.manager.close()
})

it('uses X3 enrollment consent and rejects the old boolean before enrollment', async () => {
  const f = setup()
  await f.manager.open()
  const native = f.controls()
  const enroll = vi.fn()
  const main = { ...native, current: () => f.lease, authorize: () => false, review: vi.fn(), enroll }
  const open = () => prepare(main, f.lease, f.stop.signal, () => f.stop.signal.throwIfAborted())
  await expect(open()).resolves.toMatchObject({ profile: f.profile })
  Object.assign(main, { confirm: async () => true })
  await expect(open()).rejects.toThrow()
  expect(enroll).not.toHaveBeenCalled()
  await f.manager.close()
})

it('shares once, then skips one tool and enables only the other without starting a call', async () => {
  const f = setup(true)
  f.ask.mockImplementation(async (title, body) => title === '本次启用此工具？' && body.includes(f.toolId) ? 1 : 0)
  await f.manager.open()
  const prompts = f.ask.mock.calls
  expect(prompts.map(c => c[0])).toEqual([
    '本机 MCP 服务', 'Length', '允许本次启动并共享工具目录？', '本次启用此工具？', '本次启用此工具？',
  ])
  const second = f.directory.tools.list[1]
  for (const pin of f.profile.tools) {
    expect(prompts[2][1]).toContain(pin.wireName)
    expect(prompts[2][1]).toContain(pin.definitionHash)
  }
  expect(f.enabled).toHaveBeenCalledExactlyOnceWith([second.id])
  expect(f.manager.running?.directory.tools.list).toEqual([second])
  expect(f.device.prepare).not.toHaveBeenCalled()
  expect(f.send).not.toHaveBeenCalled()
  await f.manager.close()
})

it.each(['cancel', 'lost focus', 'revoked'])('discards all pending choices on %s during the last tool', async mode => {
  const f = setup(true)
  f.ask.mockImplementation(async (title, body) => {
    if (title === '本次启用此工具？' && body.includes(f.directory.tools.list[1].id)) {
      if (mode === 'cancel') return -1
      if (mode === 'lost focus') f.invalidate()
      if (mode === 'revoked') f.stop.abort()
    }
    return 0
  })
  await expect(f.manager.open()).rejects.toThrow()
  expect(f.enabled).not.toHaveBeenCalled()
  expect(f.manager.running).toBeUndefined()
  expect(f.device.close).toHaveBeenCalledOnce()
  expect(f.device.prepare).not.toHaveBeenCalled()
})

it('uses only current, server-read skill dependencies and preserves the original POST', async () => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  const skillId = randomUUID()
  const body = JSON.stringify({ clientMessageId: randomUUID(), content: 'units', skillId, skillVersion: 3 })
  f.init.body = new TextEncoder().encode(body).buffer
  f.send.mockImplementationOnce(async url => {
    expect(url).toBe(f.api + '/api/agent/skills/' + skillId)
    return Response.json({ code: 0, message: 'ok', requestId: 's', data: {
      id: skillId, name: 'Units', slug: 'units', description: '', instructions: 'Convert units',
      version: 3, enabled: true, autoTrigger: false, requires: [f.toolId], optional: [],
    } })
  })
  await (await f.run()).text()
  const [message, selected] = vi.mocked(f.device.prepare).mock.calls[0]
  expect(new TextDecoder().decode(message.body)).toBe(body)
  expect(selected).toEqual([f.toolId])
  expect(f.ask).not.toHaveBeenCalled()
  await f.manager.close()
})

it('shows and signs this turn’s model when switching in the same conversation',async()=>{
  const f=setup()
  await f.manager.open()
  f.ask.mockClear()
  const selected=randomUUID()
  f.init.body=new TextEncoder().encode(JSON.stringify({...JSON.parse(f.body),modelId:selected})).buffer
  const response=await f.run()
  expect(f.ask).not.toHaveBeenCalled()
  expect(f.device.prepare).toHaveBeenCalledOnce()
  expect(vi.mocked(f.device.prepare).mock.calls[0][0].destination).toBe(selected)
  await response.text()
})

it('retries an enabled tool with device proof and never rewrites the two-field body', async () => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  const body = JSON.stringify({ clientMessageId: randomUUID(), retryOf: randomUUID() })
  f.init.body = new TextEncoder().encode(body).buffer
  await (await f.run()).text()
  expect(f.ask).not.toHaveBeenCalled()
  expect(f.device.prepare).toHaveBeenCalledOnce()
  const [message, selected] = vi.mocked(f.device.prepare).mock.calls[0]
  expect(message.destination).toBe(f.destination)
  expect(selected).toEqual([f.toolId])
  expect(new TextDecoder().decode(message.body)).toBe(body)
  expect(f.send).toHaveBeenCalledTimes(2)
  const [, sent] = f.send.mock.calls[1]
  expect(new Headers(sent.headers).get('x-best-device-proof')).toBe('p'.repeat(43))
  expect(new TextDecoder().decode(sent.body as ArrayBuffer)).toBe(body)
  expect(f.manager.scope).toBeUndefined()
  await f.manager.close()
})

it.each(['cancelled', 'unavailable'])('does not attach proof on %s retry', async mode => {
  const f = setup()
  await f.manager.open()
  f.ask.mockClear()
  const body = JSON.stringify({ clientMessageId: randomUUID(), retryOf: randomUUID() })
  f.init.body = new TextEncoder().encode(body).buffer
  if (mode === 'cancelled') f.init.signal = AbortSignal.abort()
  else vi.mocked(f.device.prepare).mockRejectedValueOnce(new Error('unavailable'))
  const original = f.init.body
  const url = f.api + '/api/agent/conversations/' + f.conversationId + '/messages'
  await f.run().catch(() => undefined)
  expect(f.ask).not.toHaveBeenCalled()
  if (mode === 'cancelled') expect(f.device.prepare).not.toHaveBeenCalled()
  else expect(f.device.prepare).toHaveBeenCalledOnce()
  expect(f.send.mock.calls.filter(([target]) => target === url)).toHaveLength(0)
  for (const [, init] of f.send.mock.calls) expect(new Headers(init.headers).has('x-best-device-proof')).toBe(false)
  expect(f.init.body).toBe(original)
  expect(f.manager.scope).toBeUndefined()
  await f.manager.close()
})

it('generates a protected key and pairs only after two native approvals, without starting a service', async () => {
  const f = setup()
  f.store.load = async () => undefined
  f.ask.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(-1)
  vi.mocked(connectDevice).mockImplementationOnce(async main => {
    expect(main.deviceId).toBeNull()
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256').update(Buffer.from(main.publicKey, 'base64')).digest('hex')
    expect(await main.confirmPair(hash, main.signal)).toBe(true)
    expect(f.ask.mock.calls[2][1]).toContain(hash)
    return f.device
  })
  await f.manager.open()
  expect(f.store.save).toHaveBeenCalledTimes(2)
  expect(vi.mocked(f.store.save).mock.calls[1][0].deviceId).toBe(f.lease.deviceId)
  expect(f.device.start).not.toHaveBeenCalled()
  expect(f.device.close).toHaveBeenCalledOnce()
  await f.manager.close()
})

it.each([true, false])('stops first and erases only on confirmed revocation (%s)', async success => {
  const f = setup()
  await f.manager.open()
  const revoke = vi.spyOn(deviceAuth, 'exchange').mockImplementationOnce(async (_config, _login, data, action) => {
    expect(f.device.close).toHaveBeenCalledOnce()
    expect(data.revoking).toBe(true)
    expect(action).toBe('revoke')
    if (!success) throw new Error('offline')
    return undefined
  })
  f.ask.mockResolvedValueOnce(1).mockResolvedValueOnce(0)
  if (success) await f.manager.open()
  else await expect(f.manager.open()).rejects.toThrow()
  expect(revoke).toHaveBeenCalledOnce()
  expect(f.manager.running).toBeUndefined()
  expect(f.store.save).toHaveBeenCalledOnce()
  expect(f.store.erase).toHaveBeenCalledTimes(success ? 1 : 0)
  await f.manager.close()
})
