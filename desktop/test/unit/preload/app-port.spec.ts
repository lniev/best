import { expect, it, vi, afterEach } from 'vitest'
import type { AppReply, AppProof } from '../../../src/shared/plugin-app'
import { appPort, type Send } from '../../../src/preload/app-port'

const uuid = () => crypto.randomUUID()
const target = {
  userId: 7,
  installationId: uuid(),
  revisionId: uuid(),
  version: 3,
  viewId: 'month',
  packageDigest: 'a'.repeat(64),
}
const at = {
  installationId: target.installationId,
  expectedRevisionId: target.revisionId,
  expectedVersion: target.version,
}
const tool = {
  link: { ref: 'listEvents', linkId: uuid(), revision: 5, toolId: 'mcp.t00000000000040008000000000000001@2' },
  connectionId: uuid(),
  serviceId: uuid(),
  name: 'listEvents',
  service: '团队日历',
  origin: 'https://calendar.example.org',
  hasCredential: true,
}
const data = { at, sidebarView: 'month', tools: [tool] }
const proof: AppProof = { button: [35, 76, 140, 121], via: 'mouse' }
const event = {} as MouseEvent
const expiresAt = '2099-01-01T00:00:00Z'
const input = {
  kind: 'input' as const,
  key: uuid(),
  expiresAt,
  fields: { type: 'object' as const, additionalProperties: false as const },
}
const approval = { kind: 'approval' as const, key: uuid(), expiresAt, tool, args: {} }
function fixture() {
  const controller = new AbortController()
  const owner = new AbortController()
  const commands: Parameters<Send>[0][] = []
  const expired = vi.fn(() => controller.abort())
  const current = () => !controller.signal.aborted
  const { port, reply } = appPort({
    signal: controller.signal,
    target,
    current,
    take: () => proof,
    close: expired,
    expired,
    send: (m) => commands.push(m),
  })
  const ui = { present: vi.fn(), clear: vi.fn(), unmount: vi.fn() }
  function receive(value: AppReply) {
    reply(value, ui)
  }
  async function options() {
    const result = port.sources(owner.signal)
    receive({ kind: 'sources', n: 1, data: structuredClone(data) })
    return result
  }
  async function start() {
    const list = await options()
    const pending = port.input(list, list.tools[0], event)
    receive({ kind: 'clear' })
    receive({ kind: 'done', n: 2, panel: input })
    await pending
    return list
  }
  return { port, receive, options, start, controller, owner, expired, ui, commands }
}
afterEach(() => vi.useRealTimers())
it('uses only a local selection index and private keys, releases a denied source without an extra cancel', async () => {
  const { start, port, receive, ui, commands, owner } = fixture()
  const list = await start()
  expect(commands[1]).toEqual({ action: 'input', proof, source: 1, index: 0 })
  expect(ui.clear).toHaveBeenCalledOnce()
  expect(ui.present).toHaveBeenCalledWith(input)
  expect(() => port.prepare(uuid(), {}, event)).toThrow()
  const p = port.prepare(input.key, {}, event)
  receive({ kind: 'clear' })
  receive({ kind: 'done', n: 3, panel: approval })
  await p
  const d = port.decide(approval.key, 'deny', event)
  expect(() => port.decide(approval.key, 'allow', event)).toThrow()
  receive({ kind: 'clear' })
  receive({ kind: 'done', n: 4, panel: null })
  await d
  owner.abort()
  expect(list.current()).toBe(false)
  expect(commands).toEqual([
    { action: 'sources', proof },
    { action: 'input', proof, source: 1, index: 0 },
    { action: 'prepare', proof, key: input.key, args: {} },
    { action: 'deny', proof, key: approval.key },
  ])
  expect(ui.present).toHaveBeenCalledTimes(2)
})
it('expires the original snapshot without disclosing the next selection or accepting a copy', async () => {
  const { options, port, receive, commands } = fixture()
  const list = await options()
  expect(() => port.input(list, { ...list.tools[0] }, event)).toThrow()
  expect(() => port.input({ ...list }, list.tools[0], event)).toThrow()
  receive({ kind: 'expired', n: 1 })
  expect(list.signal.aborted).toBe(true)
  expect(() => port.input(list, list.tools[0], event)).toThrow()
  expect(commands).toHaveLength(1)
})
it('never accepts a snapshot obtained from a different private port', async () => {
  const a = fixture(),
    b = fixture()
  const [one, two] = await Promise.all([a.options(), b.options()])
  expect(() => b.port.input(one, one.tools[0], event)).toThrow()
  expect(() => b.port.input(two, one.tools[0], event)).toThrow()
  expect(b.commands).toHaveLength(1)
  a.controller.abort()
  b.controller.abort()
})
it('cancels an in-flight read once and discards its late data', async () => {
  const { port, owner, receive, commands } = fixture()
  const pending = port.sources(owner.signal)
  owner.abort()
  await expect(pending).rejects.toThrow()
  const next = port.sources(new AbortController().signal)
  receive({ kind: 'sources', n: 1, data })
  receive({ kind: 'unavailable', n: 3 })
  await expect(next).rejects.toThrow()
  expect(commands).toEqual([
    { action: 'sources', proof },
    { action: 'cancel', source: 1 },
    { action: 'sources', proof },
  ])
})
it('requires an exact source, original installation and expected sequence', async () => {
  for (const patch of [
    { n: 2 },
    { data: { ...data, secret: 1 } },
    { data: { ...data, at: { ...at, installationId: uuid() } } },
    { data: { ...data, sidebarView: 'other' } },
    { data: { ...data, tools: [{ ...tool, token: 'bad' }] } },
  ]) {
    const { port, owner, controller, receive } = fixture()
    const pending = port.sources(owner.signal)
    expect(() => receive({ kind: 'sources', n: 1, data, ...patch })).toThrow()
    controller.abort()
    await expect(pending).rejects.toThrow()
  }
})
it('does not deliver an expired, unknown, misordered or cross-operation panel', async () => {
  for (const patch of [
    { n: 9 },
    { panel: approval },
    { panel: { ...input, expiresAt: '2000-01-01T00:00:00Z' } },
    { panel: { ...input, extra: true } },
    { panel: null },
  ]) {
    const { options, port, receive, controller, ui } = fixture()
    const list = await options()
    const pending = port.input(list, list.tools[0], event)
    expect(() => receive({ kind: 'done', n: 2, panel: input })).toThrow()
    receive({ kind: 'clear' })
    expect(() => receive({ kind: 'done', n: 2, panel: input, ...patch })).toThrow()
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(ui.present).not.toHaveBeenCalled()
  }
})
it('fails closed on a missing response and refuses late messages after revocation', async () => {
  vi.useFakeTimers()
  const { expired, port, receive, owner } = fixture()
  const pending = port.sources(owner.signal)
  vi.advanceTimersByTime(15500)
  await expect(pending).rejects.toThrow()
  expect(expired).toHaveBeenCalledOnce()
  expect(() => receive({ kind: 'sources', n: 1, data })).toThrow()
})
