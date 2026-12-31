import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk'
import { localTaskSchema, type LocalAgentInfo } from '@best/contracts'
import { readRecord, readString } from '../adapters/codex/orca/item-fields'
import { AgentError } from '../errors'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

type Models = LocalAgentInfo['models']
type Row = Models[number]

// Provider vocabularies differ. Never use an ACP-specific option as a
// Codex override, or pass e.g. "ultra" to a Claude SDK that cannot encode it.
const codexLevels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const claudeLevels: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

export function isCodexEffort(value: unknown): value is string {
  return typeof value === 'string' && codexLevels.has(value)
}

export function isClaudeEffort(value: unknown): value is EffortLevel {
  return claudeLevels.some((level) => level === value)
}

// Orca 1.4.214 codex-structured-service-tier.ts and isFastServiceTier
// (MIT, desktop/third-party/orca-LICENSE.txt). Fast is a label; send the
// advertised ID (e.g. priority). Older CLIs only return the bare tier IDs.
function fastTier(row: Record<string, unknown>) {
  const modern = Array.isArray(row.serviceTiers) ? row.serviceTiers : []
  const legacy = Array.isArray(row.additionalSpeedTiers) ? row.additionalSpeedTiers : []
  for (const value of modern.length ? modern : legacy) {
    const tier = readRecord(value)
    const id = modern.length ? readString(tier, 'id') : value
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id) || id === 'default') continue
    if (id.toLowerCase() === 'fast' || readString(tier, 'name')?.toLowerCase() === 'fast') return id
  }
}

function listed(id: string | null, label: string | null): Row | undefined {
  if (!id || id === 'default' || id.startsWith('-') || !localTaskSchema.shape.modelId.safeParse(id).success)
    return
  const name = label?.trim()
  return { id, name: name && name.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : id }
}

// Adapted from Orca 1.4.214 codex-structured-model-catalog.ts (MIT).
// Never replace the previous catalog with a truncated or cyclic page sequence.
export async function listCodexModelPages(
  request: (params: Record<string, unknown>) => PromiseLike<unknown>,
): Promise<Models> {
  const models = new Map<string, Row>()
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const response = readRecord(
      await request({ limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }),
    )
    if (!Array.isArray(response.data) || response.data.length > 100) break
    for (const value of response.data) {
      const row = readRecord(value)
      if (row.hidden === true) continue
      const model = listed(readString(row, 'model') ?? readString(row, 'id'), readString(row, 'displayName'))
      if (!model || models.has(model.id)) continue
      if (Array.isArray(row.supportedReasoningEfforts)) {
        const values = row.supportedReasoningEfforts
          .map((option) => readRecord(option).reasoningEffort)
          .filter(isCodexEffort)
        model.efforts = [...new Set(values)]
        if (isCodexEffort(row.defaultReasoningEffort) && model.efforts.includes(row.defaultReasoningEffort))
          model.defaultEffort = row.defaultReasoningEffort
      }
      if (row.isDefault === true) model.isDefault = true
      if (Array.isArray(row.serviceTiers) || Array.isArray(row.additionalSpeedTiers)) {
        const tier = fastTier(row)
        model.supportsFast = !!tier
        if (tier) model.fastTier = tier
      }
      if (Array.isArray(row.inputModalities)) model.images = row.inputModalities.includes('image')
      models.set(model.id, model)
    }
    if (response.nextCursor == null) return [...models.values()]
    cursor = readString(response, 'nextCursor') ?? undefined
    if (!cursor?.trim() || cursor.length > 4096 || seen.has(cursor)) break
    seen.add(cursor)
  }
  throw new AgentError('Codex 模型列表不完整，请重新读取')
}

// Orca claude-model-list-probe.ts keeps both aliases and their resolved ids.
export function listedClaudeModels(values: unknown[]): Models {
  const models = new Map<string, Row>()
  const explicit = new Set<string>()
  for (const value of values) {
    const row = readRecord(value)
    if (row.disabled === true) continue
    const id = readString(row, 'value')
    const resolved = readString(row, 'resolvedModel')
    const name = readString(row, 'displayName')
    // Orca claude-structured-model-catalog.ts. The CLI's "default" alias
    // describes its resolved model, including supported effort levels.
    for (const candidate of [resolved !== id && listed(resolved, resolved), listed(id, name)]) {
      if (!candidate) continue
      const model = models.get(candidate.id) ?? candidate
      // A default/alias may have prefilled this ID. Keep its capabilities,
      // but take the first explicit picker's label and position.
      if (candidate.id === id && !explicit.has(id)) {
        explicit.add(id)
        model.name = candidate.name
        models.delete(id)
      }
      if (id === 'default' || row.isDefault === true) model.isDefault = true
      if (row.supportsEffort === false) model.efforts = []
      if (row.supportsEffort === true && Array.isArray(row.supportedEffortLevels))
        model.efforts = [...new Set(row.supportedEffortLevels.filter(isClaudeEffort))]
      if (typeof row.supportsFastMode === 'boolean') model.supportsFast = row.supportsFastMode
      models.set(model.id, model)
    }
  }
  return [...models.values()]
}

// Adapted from Orca main/acp/options/acp-select-choices.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Only a real model select can be used to switch the session. Mode and
// thinking selects have the same shape but must not be changed here.
export function acpModelOption(options?: SessionConfigOption[] | null) {
  const selects = (options ?? []).filter((entry) => entry.type === 'select')
  return (
    selects.find((entry) => entry.category === 'model') ??
    selects.find((entry) => entry.id === 'model' && !entry.category)
  )
}

export function listedAcpModels(option: ReturnType<typeof acpModelOption>): Models {
  if (!option) return []
  const choices = option.options.flatMap((entry) =>
    'options' in entry
      ? entry.options.map((choice) => ({ ...choice, groupName: entry.name }))
      : [{ ...entry, groupName: '' }],
  )
  const counts = new Map<string, number>()
  for (const item of choices) counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
  const byId = new Map<string, Row>()
  for (const item of choices) {
    const label =
      item.groupName && (counts.get(item.name) ?? 0) > 1 ? item.name + ' (' + item.groupName + ')' : item.name
    const model = listed(item.value, label)
    if (model && !byId.has(model.id)) byId.set(model.id, model)
  }
  return [...byId.values()]
}
