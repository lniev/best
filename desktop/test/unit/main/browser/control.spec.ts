import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import type { AgentTurn } from '@best/agent-core'
import type { WebContents } from 'electron'
import { createControl } from '../../../../src/main/browser/control'
import { browserUrl } from '../../../../src/main/browser/policy'
import type { BrowserTabs } from '../../../../src/main/browser/harness/backend'

function harness() {
  const projectId = randomUUID()
  const signal = new AbortController()
  const turn = {
    task: { projectId, permission: 'workspace-write' },
    signal: signal.signal,
    active: vi.fn(),
    emit: vi.fn(),
  } as unknown as AgentTurn
  let attached = false
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach() {
      attached = true
    },
    detach() {
      attached = false
    },
    sendCommand: vi.fn(async (_method: string, ..._args: unknown[]) => ({})),
  })
  let throttled = true
  const scheduling = vi.fn((enabled: boolean) => {
    throttled = enabled
  })
  const wc = Object.assign(new EventEmitter(), {
    getBackgroundThrottling: () => throttled,
    setBackgroundThrottling: scheduling,
    debugger: debug,
    isDestroyed: () => false,
    isDevToolsOpened: () => false,
    session: new EventEmitter(),
  }) as unknown as WebContents
  let active: string | undefined
  const items = new Set<string>()
  const request: BrowserTabs['request'] = vi.fn((intent) => {
    if (intent.op === 'close') items.delete(intent.pageId)
    else {
      items.add(intent.pageId)
      active = intent.pageId
    }
  })
  const control = createControl(
    (id) => (active === id ? wc : undefined),
    () => active,
    () => false,
    () => ({ logs: [], requests: [] }),
    vi.fn(),
    (url) => browserUrl(url, 'https://best.invalid'),
    {
      list: (id) =>
        id !== projectId
          ? []
          : [...items].map((tab) => ({
              id: tab,
              url: 'https://example.org/?a=private',
              title: 'Example',
              visible: tab === active,
            })),
      request,
      status: vi.fn(),
      cancel: vi.fn(),
    },
  )
  Object.assign(wc, { getURL: () => 'https://example.org' })
  return { control, request, turn, debug, signal, scheduling, active: () => active }
}

it('opens without a pre-existing page, validates the destination and keeps tags scoped to a project', async () => {
  const { control, turn, request, active } = harness()
  const host = control.bind(turn)!
  await expect(host.execute({ op: 'open', text: 'https://best.invalid/' })).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  await host.execute({ op: 'open', text: 'https://example.org' })
  const tab = active()!
  expect(await host.execute({ op: 'tabs' })).not.toContain('private')
  const foreign = control.bind({ ...turn, task: { ...turn.task, projectId: randomUUID() } })!
  await expect(foreign.execute({ op: 'switch', tab })).rejects.toThrow()
  await expect(foreign.execute({ op: 'close', tab })).rejects.toThrow()
  const other = control.bind({ ...turn })!
  await expect(other.execute({ op: 'switch', tab })).rejects.toThrow('占用')
  await expect(other.execute({ op: 'close', tab })).rejects.toThrow()
  host.dispose?.()
  await expect(other.execute({ op: 'close', tab })).rejects.toThrow('本轮')
  other.dispose?.()
  foreign.dispose?.()
})

it('stops immediately on takeover and refuses late actions on the same connection', async () => {
  const { control, turn, active, debug } = harness()
  const host = control.bind(turn)!
  await host.execute({ op: 'open', text: 'https://example.org' })
  control.takeover(active()!)
  expect(debug.isAttached()).toBe(false)
  expect(debug.listenerCount('message')).toBe(0)
  await expect(host.execute({ op: 'tabs' })).rejects.toThrow('已停止')
  await expect(host.execute({ op: 'open', text: 'https://example.org' })).rejects.toThrow('已停止')
})

it('does not let read-only turns operate or transfer files', async () => {
  const { control, turn, active, signal, debug } = harness()
  const first = control.bind(turn)!
  await first.execute({ op: 'open', text: 'https://example.org' })
  first.dispose?.()
  const viewer = control.bind({ ...turn, task: { ...turn.task, permission: 'read-only' } })!
  for (const op of [
    'open',
    'close',
    'switch',
    'click',
    'press',
    'fill',
    'select',
    'upload',
    'download',
    'drag',
    'screenshot',
  ] as const)
    await expect(viewer.execute({ op, tab: active(), text: 'one' })).rejects.toThrow('只读')
  expect(debug.isAttached()).toBe(false)
  signal.abort()
  await expect(viewer.execute({ op: 'read' })).rejects.toThrow('已停止')
})

it('restores the original scheduling policy after a failed form interaction', async () => {
  const { control, turn, scheduling } = harness()
  const tool = control.bind(turn)!
  await tool.execute({ op: 'open', text: 'https://example.org' })
  await assertRejected()
  expect(scheduling.mock.calls).toEqual([[false], [true]])
  scheduling(false)
  await assertRejected()
  expect(scheduling.mock.calls).toEqual([[false], [true], [false]])
  tool.dispose?.()
  async function assertRejected() {
    await expect(
      tool.execute({
        op: 'batch',
        steps: [
          { op: 'fill', ref: 'gone', text: 'value' },
          { op: 'click', ref: 'gone' },
        ],
      }),
    ).rejects.toThrow()
  }
})
