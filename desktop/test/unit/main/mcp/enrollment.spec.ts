import { randomUUID } from 'node:crypto'
import { publishTool, restoreTool, type ToolSnapshot } from '@best/mcp-client'
import { expect, it, vi } from 'vitest'
import { prepare } from '../../../../src/main/mcp/enrollment'
import type { LocalEnrollmentMain, LocalLease } from '../../../../src/main/mcp'
import { discovery, publication } from './discovery.fixture'

function setup() {
  const life = new AbortController()
  const lease: LocalLease = Object.freeze({
    userId: 1,
    sessionId: randomUUID(),
    windowId: 1,
    frameId: 0,
    deviceId: randomUUID(),
    leaseId: randomUUID(),
    generation: 1,
    expiresAt: Date.now() + 60_000,
    revoked: life.signal,
  })
  const tool = discovery(),
    other = discovery('number', 'other')
  const snapshot: ToolSnapshot = { protocolVersion: '2025-11-25', tools: [other, tool], unsupported: [] }
  const enroll = vi.fn<LocalEnrollmentMain['enroll']>(async () => null)
  const main: LocalEnrollmentMain = {
    profiles: [
      {
        id: 'unit',
        binary: 'fixture',
        sha256: 'a'.repeat(64),
        argv: [],
        tools: [tool, other].map(({ wireName, definitionHash }) => ({ wireName, definitionHash })),
      },
    ],
    resources: 'fixture',
    current: () => lease,
    select: async () => ({
      userId: lease.userId,
      deviceId: lease.deviceId,
      profileId: 'unit',
      protocolVersion: snapshot.protocolVersion,
      wireNames: ['convert'],
    }),
    confirm: async () => 'share-declaration-v1' as const,
    enroll,
    authorize: () => false,
    canRelease: () => false,
    review: async () => {
      throw new Error()
    },
  }
  const open = () => prepare(main, lease, life.signal, () => life.signal.throwIfAborted())
  return { main, open, snapshot, tool, other, enroll, life }
}
it('projects just the selected original handle after versioned native consent', async () => {
  const { open, snapshot, enroll, life } = setup()
  const { bind } = await open()
  expect(enroll).not.toHaveBeenCalled()
  // Stop at the enrollment callback without creating a local execution binding.
  await expect(bind(snapshot)).rejects.toThrow()
  expect(enroll).toHaveBeenCalledOnce()
  const data = enroll.mock.calls[0][1]
  expect(data.tools).toEqual([publication])
  expect(Object.keys(data.tools[0]).sort()).toEqual(['declaration', 'definitionHash', 'wireName'])
  expect(Object.isFrozen(data.tools[0].declaration.inputSchema)).toBe(true)
  expect(enroll.mock.calls[0][2]).toBe(life.signal)
})
it.each(['offline', 'copy', 'changed', 'protocol', 'revoked', 'old-consent'])(
  'does not publish %s',
  async (mode) => {
    const { main, open, snapshot, tool, other, enroll, life } = setup()
    if (mode === 'old-consent') Object.assign(main, { confirm: async () => true })
    const attempt = async () => {
      const { bind } = await open()
      if (mode === 'revoked') life.abort()
      const candidate =
        mode === 'offline'
          ? restoreTool(publishTool(tool))!
          : mode === 'copy'
            ? { ...tool }
            : mode === 'changed'
              ? discovery('string')
              : tool
      return bind({
        ...snapshot,
        tools: [other, candidate],
        protocolVersion: mode === 'protocol' ? '2026-07-28' : snapshot.protocolVersion,
      })
    }
    await expect(attempt()).rejects.toThrow()
    expect(enroll).not.toHaveBeenCalled()
  },
)
