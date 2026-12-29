import { mcpProtocolVersionSchema, mcpRemoteCreateSchema, type McpProtocolVersion } from '@best/contracts'
import { address, check } from '../device/channel'
import { freeze, resolveProfile, type LocalProfile } from '../mcp/policy'

export type Service = Readonly<{
  profile: LocalProfile
  label: string
  protocolVersion: McpProtocolVersion
  outputs: Record<string, Record<string, 'number' | 'utc' | 'boolean'>>
}>
export type Deployment = Readonly<{
  api: string
  endpoint: string
  serverPin: string
  services: readonly Service[]
}>

// Only read the build-time manifest embedded in a verified Main bundle.
// Never read commands, switches or allowed output fields from per-user state.
export function deployment(raw: string, api: string): Deployment {
  const data: Deployment = JSON.parse(raw)
  check(api.startsWith('https://') && data.api === api && new URL(api).origin === api)
  address(data.endpoint)
  check(typeof data.serverPin === 'string' && /^[a-f0-9]{64}$/.test(data.serverPin))
  check(Array.isArray(data.services) && data.services.length && data.services.length <= 32)
  const profiles = data.services.map((s: Service) => s.profile)
  const labels = new Set<string>()
  for (const service of data.services as readonly Service[]) {
    const { profile, label, protocolVersion, outputs } = service
    resolveProfile(profiles, profile.id)
    check(!labels.has(label) && mcpRemoteCreateSchema.shape.label.safeParse(label).success)
    labels.add(label)
    mcpProtocolVersionSchema.parse(protocolVersion)
    check(profile.tools.length <= 16 && Object.keys(outputs).length === profile.tools.length)
    for (const { wireName } of profile.tools) {
      check(Object.hasOwn(outputs, wireName))
      const fields = Object.entries(outputs[wireName])
      check(fields.length && fields.length <= 16 && fields.every(([key, type]) =>
        /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key) && ['number', 'utc', 'boolean'].includes(type)))
    }
  }
  return freeze(data)
}

export function mayRelease(service: Service, wire: string, output: Record<string, unknown>) {
  if (!Object.hasOwn(service.outputs, wire)) return false
  const fields = Object.entries(service.outputs[wire])
  return fields.length > 0 && Object.keys(output).length === fields.length &&
    fields.every(([key, type]) => {
      if (!Object.hasOwn(output, key)) return false
      const value = output[key]
      if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
      if (type === 'boolean') return typeof value === 'boolean'
      return type === 'utc' && typeof value === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
    })
}
