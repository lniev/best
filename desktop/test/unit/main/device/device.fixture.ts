import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { LocalEnrollmentMain, LocalSession, LocalTurn } from '../../../../src/main/mcp'
import type { DeviceMain } from '../../../../src/main/device'
import { digest } from '../../../../src/main/device/channel'
import { publication } from '../mcp/discovery.fixture'
import { profileHash } from '../../../../src/main/mcp/enrollment'
import { vi } from 'vitest'

export function nativeDevice() {
  const window = Object.freeze({ userId: 7, sessionId: randomUUID(), windowId: 9, frameId: 0 })
  const life = new AbortController()
  const keys = generateKeyPairSync('ed25519')
  const der = keys.publicKey.export({ format: 'der', type: 'spki' })
  const main: DeviceMain = {
    endpoint: 'tls://localhost:9443',
    serverPin: '1'.repeat(64),
    publicKey: der.toString('base64'),
    deviceId: null,
    window,
    current: () => window,
    signal: life.signal,
    ticket: vi.fn(async () => 't'.repeat(43)),
    confirmPair: vi.fn(async () => true),
    sign: vi.fn(async (bytes) => sign(null, bytes, keys.privateKey)),
  }
  return { main, life, keyHash: digest(der) }
}

// Synthetic local boundary. Production always calls L's enrollLocalMcp.
export function nativeFixture() {
  const pin = {
    wireName: 'convert',
    definitionHash: publication.definitionHash,
  }
  const profile = { id: 'unit', binary: 'fixture', sha256: 'e'.repeat(64), argv: [], tools: [pin] }
  const protocolVersion = '2025-11-25'
  const closed = new AbortController()
  const invoke = vi.fn<LocalSession['invoke']>(async (_turn, request) => ({
    callId: request.callId,
    output: { cm: 125 },
  }))
  const controls: Omit<LocalEnrollmentMain, 'current' | 'enroll'> = {
    profiles: [profile],
    resources: 'fixture',
    select: async (lease) => ({
      userId: lease.userId,
      deviceId: lease.deviceId,
      profileId: profile.id,
      protocolVersion,
      wireNames: ['convert'],
    }),
    confirm: async () => 'share-declaration-v1' as const,
    authorize: () => true,
    review: async () => {
      throw new Error('not a native UI')
    },
    canRelease: () => false,
  }
  const enroll = async (main: LocalEnrollmentMain, signal: AbortSignal): Promise<LocalSession> => {
    const lease = main.current()!
    const choice = await main.select(lease, signal)
    if (!choice || (await main.confirm(lease, choice, profile, signal)) !== 'share-declaration-v1')
      throw new Error()
    const setting = await main.enroll(
      lease,
      {
        profileHash: profileHash(profile, protocolVersion),
        protocolVersion,
        tools: [publication],
        unsupported: [],
      },
      signal,
    )
    if (!setting) throw new Error()
    return {
      directory: setting.directory,
      closed: closed.signal,
      close: async () => closed.abort(),
      invoke: async () => {
        throw new Error()
      },
      invokeWithApproval: async (turn: LocalTurn, request, parent, hooks) => {
        if (!main.authorize(turn, request)) throw new Error()
        hooks.waiting('invoke', true)
        hooks.waiting('invoke', false)
        await hooks.approved('invoke', parent)
        const output = await invoke(turn, request, parent)
        hooks.waiting('release', true)
        hooks.waiting('release', false)
        await hooks.approved('release', parent)
        return output
      },
    }
  }
  return { controls, enroll, invoke, closed }
}
