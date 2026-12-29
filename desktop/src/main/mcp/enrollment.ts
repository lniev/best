import { createHash } from 'node:crypto'
import { mcpProtocolVersionSchema } from '@best/contracts'
import { McpClientError, publishTool, type ToolSnapshot } from '@best/mcp-client'
import {
  fail, freeze, resolveProfile, resolveSetting,
  type LocalEnrollmentMain, type LocalLease, type LocalMain, type LocalProfile,
} from './policy'

// Native prompt implementations must dismiss on abort. Even if a prompt
// ignores dismissal, its late answer can never authorize a launch or call.
export async function interruptible<T>(signal: AbortSignal, show: () => Promise<T>) {
  if (signal.aborted) fail('cancelled')
  let cancel!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new McpClientError('cancelled'))
  })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([cancelled, show()])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function prepare(
  main: LocalMain | LocalEnrollmentMain, lease: LocalLease, signal: AbortSignal, check: () => void,
) {
  const profiles = structuredClone(main.profiles)
  if (!('enroll' in main)) {
    const selected = await interruptible(signal, () => main.select(lease, signal))
    check()
    const { setting, profile } = resolveSetting(lease, profiles, selected)
    if (await interruptible(signal, () => main.confirm(lease, setting, profile, signal)) !== true) fail()
    return { profile, protocolVersion: setting.directory.protocolVersion, bind: async () => setting }
  }

  if (typeof main.enroll !== 'function') fail()
  const selected = await interruptible(signal, () => main.select(lease, signal))
  check()
  if (!selected || selected.userId !== lease.userId || selected.deviceId !== lease.deviceId ||
    Object.keys(selected).some(key => !['userId', 'deviceId', 'profileId', 'protocolVersion', 'wireNames'].includes(key)) ||
    !mcpProtocolVersionSchema.safeParse(selected.protocolVersion).success ||
    !Array.isArray(selected.wireNames) || !selected.wireNames.length || selected.wireNames.length > 256) fail()

  const profile = resolveProfile(profiles, selected.profileId)
  const choice = freeze(structuredClone(selected))
  const { protocolVersion, wireNames } = choice
  const tools = profile.tools.filter(tool => wireNames.includes(tool.wireName))
  if (tools.length !== wireNames.length) fail()
  if (await interruptible(signal, () => main.confirm(lease, choice, profile, signal)) !== 'share-declaration-v1') fail()

  // Only called after the live client has verified the complete pinned manifest.
  const bind = async (snapshot: ToolSnapshot) => {
    check()
    if (snapshot.protocolVersion !== protocolVersion) fail()
    const actual = new Map(snapshot.tools.map(tool => [tool.wireName, tool]))
    const publication = freeze({
      protocolVersion, profileHash: profileHash(profile, protocolVersion), unsupported: [],
      tools: tools.map(pin => {
        // Keep the original discovery handle. A copy or a restored definition
        // cannot be used to attest to a running local process.
        const tool = actual.get(pin.wireName)
        if (!tool || tool.definitionHash !== pin.definitionHash) fail()
        return publishTool(tool)
      }),
    })
    check()
    const registered = await interruptible(signal, () => main.enroll(lease, publication, signal))
    check()
    const { setting } = resolveSetting(lease, [profile], registered)
    if (setting.profileId !== choice.profileId || setting.directory.protocolVersion !== protocolVersion ||
      setting.bindings.some(item => !wireNames.includes(item.wireName))) fail()
    return setting
  }
  return { profile, protocolVersion, bind }
}

export function profileHash(profile: LocalProfile, version: string) {
  const manifest = profile.tools.map(tool => [tool.wireName, tool.definitionHash])
  const bytes = JSON.stringify(['best-local-v1', profile.id, profile.binary, profile.sha256, profile.argv, version, manifest])
  return createHash('sha256').update(bytes).digest('hex')
}
