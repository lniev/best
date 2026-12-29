import {
  mcpDiscoverySchema,
  type McpProtocolVersion,
  type McpApproval,
  type McpDecision,
  type McpDiscovery,
  type McpFailure,
  type McpInvocation,
  type McpResult,
} from '@best/contracts'
import { McpClientError, type DiscoveredTool, type ToolPublication, type ToolSnapshot } from '@best/mcp-client'

export type LocalLease = Readonly<{
  userId: number
  sessionId: string
  deviceId: string
  windowId: number
  frameId: number
  leaseId: string
  generation: number
  expiresAt: number
  revoked: AbortSignal
}>

// This list belongs to the signed Main bundle, never to local settings or a peer.
export type LocalProfile = Readonly<{
  id: string
  binary: string
  sha256: string
  argv: readonly string[]
  tools: readonly Readonly<{ wireName: string; definitionHash: string }>[]
}>

export type LocalSetting = Readonly<{
  profileId: string
  userId: number
  deviceId: string
  directory: McpDiscovery
  bindings: readonly Readonly<{ toolId: string; wireName: string }>[]
}>

export type LocalTurn = Readonly<{
  lease: LocalLease
  conversationId: string
  assistantId: string
  destination: string
  expiresAt: number
  revoked: AbortSignal
}>

export type LocalReview = Readonly<{
  lease: LocalLease
  turn: LocalTurn
  approval: McpApproval
  directory: McpDiscovery
  request: McpInvocation
  result?: McpResult
}>

export type LocalMain = {
  resources: string
  profiles: readonly LocalProfile[]
  current(): LocalLease | null
  select(lease: LocalLease, signal: AbortSignal): Promise<LocalSetting | null>
  confirm(lease: LocalLease, setting: LocalSetting, profile: LocalProfile, signal: AbortSignal): Promise<boolean>
  authorize(turn: LocalTurn, request: McpInvocation): boolean
  review(data: LocalReview, signal: AbortSignal, shown: () => void): Promise<McpDecision>
  canRelease(data: LocalReview): boolean
}

export type LocalChoice = Pick<LocalSetting, 'userId' | 'deviceId' | 'profileId'> & Readonly<{
  protocolVersion: McpProtocolVersion
  wireNames: readonly string[]
}>

export type LocalPublication = Readonly<{
  profileHash: string
  protocolVersion: McpProtocolVersion
  tools: readonly ToolPublication[]
  unsupported: readonly string[]
}>

export type LocalEnrollmentMain = Omit<LocalMain, 'select' | 'confirm'> & {
  select(lease: LocalLease, signal: AbortSignal): Promise<LocalChoice | null>
  confirm(lease: LocalLease, choice: LocalChoice, profile: LocalProfile, signal: AbortSignal): Promise<'share-declaration-v1' | false>
  enroll(lease: LocalLease, publication: LocalPublication, signal: AbortSignal): Promise<LocalSetting | null>
}

// Only for native settings. The authenticated device channel gets the
// standard failure reason and never sees local platform diagnostics.
export class LocalMcpDisabledError extends McpClientError {
  constructor(readonly disabled: 'unsupported-platform' | 'binary-not-trusted' | 'missing-controls' | 'startup-failed') {
    super('unavailable')
  }
}

export function fail(reason: McpFailure['reason'] = 'denied'): never {
  throw new McpClientError(reason)
}

// Only validated, acyclic plain data. Never freeze host objects or AbortSignals.
export function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

const used = new WeakSet<LocalLease>()

export function claim(main: LocalMain | LocalEnrollmentMain) {
  if (![main.current, main.select, main.confirm, main.authorize, main.review, main.canRelease]
    .every(value => typeof value === 'function') || !main.profiles?.length) {
    throw new LocalMcpDisabledError('missing-controls')
  }
  const lease = main.current()
  if (!lease || !Object.isFrozen(lease) || used.has(lease) ||
    !(lease.revoked instanceof AbortSignal) || lease.revoked.aborted ||
    !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= Date.now() ||
    ![lease.userId, lease.windowId, lease.generation].every(id => Number.isSafeInteger(id) && id > 0) ||
    !Number.isSafeInteger(lease.frameId) || lease.frameId < 0 ||
    ![lease.sessionId, lease.deviceId, lease.leaseId].every(id => typeof id === 'string' && id.trim())) fail()
  used.add(lease)
  return lease
}

const digest = /^[0-9a-f]{64}$/
const token = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/

export function resolveSetting(lease: LocalLease, profiles: readonly LocalProfile[], selected: LocalSetting | null) {
  if (!selected || selected.userId !== lease.userId || selected.deviceId !== lease.deviceId ||
    Object.keys(selected).some(key => !['userId', 'deviceId', 'profileId', 'bindings', 'directory'].includes(key))) fail()
  const parsed = mcpDiscoverySchema.safeParse(selected.directory)
  if (!parsed.success || parsed.data.connection.transport !== 'stdio' ||
    parsed.data.connection.hasCredential || !parsed.data.tools.list.length ||
    parsed.data.tools.list.some(tool => tool.status !== 'available' || /[/\\]/.test(tool.description))) fail()

  const profile = resolveProfile(profiles, selected.profileId)
  const allowed = new Set(profile.tools.map(tool => tool.wireName))
  const ids = new Set(parsed.data.tools.list.map(tool => tool.id))
  if (!Array.isArray(selected.bindings) || selected.bindings.length !== ids.size) fail()
  const bindings = selected.bindings.map(({ toolId, wireName }) => {
    if (!ids.delete(toolId) || !allowed.delete(wireName)) fail()
    return { toolId, wireName }
  })
  const setting = freeze({ ...selected, directory: parsed.data, bindings })
  return { setting, profile }
}

export function resolveProfile(profiles: readonly LocalProfile[], id: string) {
  const matches = profiles.filter(profile => profile.id === id)
  if (matches.length !== 1) fail()
  const profile = matches[0]
  if (typeof profile.id !== 'string' || !token.test(profile.id) ||
    typeof profile.binary !== 'string' || !token.test(profile.binary) ||
    typeof profile.sha256 !== 'string' || !digest.test(profile.sha256) ||
    !Array.isArray(profile.argv) || profile.argv.length > 32 ||
    !profile.argv.every(arg => typeof arg === 'string' && /^(?:--?)?[a-zA-Z0-9][a-zA-Z0-9._=-]{0,127}$/.test(arg)) ||
    !Array.isArray(profile.tools) || !profile.tools.length || profile.tools.length > 256 ||
    profile.tools.some(tool => typeof tool.wireName !== 'string' || typeof tool.definitionHash !== 'string' ||
      !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.wireName) || !digest.test(tool.definitionHash))) fail()

  if (new Set(profile.tools.map(tool => tool.wireName)).size !== profile.tools.length) fail()
  return freeze(profile)
}

export function verifySnapshot(snapshot: ToolSnapshot, profile: LocalProfile) {
  if (snapshot.unsupported.length || snapshot.tools.length !== profile.tools.length ||
    new Set(snapshot.tools.map(tool => tool.wireName)).size !== snapshot.tools.length ||
    snapshot.tools.some(tool => !profile.tools.some(pin =>
      pin.wireName === tool.wireName && pin.definitionHash === tool.definitionHash))) fail()
}

export function bindTools(snapshot: ToolSnapshot, setting: LocalSetting) {
  if (snapshot.protocolVersion !== setting.directory.protocolVersion) fail()
  const approved = new Map<string, DiscoveredTool>()
  for (const { toolId, wireName } of setting.bindings) {
    const actual = snapshot.tools.find(tool => tool.wireName === wireName)
    if (!actual) fail()
    approved.set(toolId, actual)
  }
  return approved
}
