import type { NewSessionResponse, SessionConfigOption } from '@agentclientprotocol/sdk'
import type { AgentTurn } from '@best/agent-core'
import { agentEffortSchema, type LocalAgentInfo } from '@best/contracts'
import { AgentError, ensure } from '../errors'
import { acpModelOption, listedAcpModels } from '../inventory/models'

type Config = NewSessionResponse['configOptions']
type Model = LocalAgentInfo['models'][number]
type Setter = (id: string, value: string | boolean) => Promise<Config>

// Orca 1.4.214 main/acp/options/acp-select-choices.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// A peer can list both a thinking switch and an effort scale. Use the longer scale.
function choices(option: SessionConfigOption) {
  return option.type === 'boolean'
    ? [
        { value: 'off', name: '关闭' },
        { value: 'on', name: '开启' },
      ]
    : option.options.flatMap((entry) => ('options' in entry ? entry.options : [entry]))
}

function valueOf(option: SessionConfigOption) {
  return option.type === 'boolean' ? (option.currentValue ? 'on' : 'off') : option.currentValue
}

// Never redirect a reasoning or speed write to a permission or model selector.
function writable(config: Config, option: SessionConfigOption) {
  return (
    option.id &&
    !['mode', 'permission_mode', 'model'].includes(option.id) &&
    !config?.some((row) => row !== option && row.id === option.id)
  )
}

function effortOption(config: Config) {
  let best: SessionConfigOption | undefined
  let length = 0
  for (const option of config ?? []) {
    if (
      option.category !== 'thought_level' &&
      (option.category || !['thought_level', 'reasoning_effort', 'thinking'].includes(option.id))
    )
      continue
    const count = choices(option).length
    if (count > length || (count === length && best?.type === 'boolean' && option.type === 'select')) {
      best = option
      length = count
    }
  }
  return best && writable(config, best) ? best : undefined
}

// Fast is an explicit switch on the active model. A Highspeed model name
// alone never establishes a Fast option or authorizes a model change.
function fastOption(config: Config) {
  const option = config?.find(
    (item) =>
      item.category === 'speed' || (!item.category && ['fast', 'fast_mode', 'fastMode'].includes(item.id)),
  )
  if (!option || !writable(config, option)) return
  const levels = new Set(choices(option).map((choice) => choice.value))
  for (const [on, off] of [
    ['true', 'false'],
    ['on', 'off'],
    ['fast', 'standard'],
    ['fast', 'normal'],
    ['fast', 'default'],
  ]) {
    if (levels.has(on) && levels.has(off)) return { option, on, off }
  }
}

// As in Orca's acp-model-menu.ts, only attach learned controls to the
// current model. An unvisited model is unknown, not unsupported.
export function describeAcpModel(model: Model, config: Config) {
  const effort = effortOption(config)
  const labels = new Map<string, string>()
  for (const { value, name } of effort ? choices(effort) : []) {
    if (labels.size >= 32 || labels.has(value) || !agentEffortSchema.safeParse(value).success) continue
    const label = name.trim()
    labels.set(value, label && label.length <= 80 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(label) ? label : value)
  }
  model.efforts = [...labels.keys()]
  if (effort && labels.size) {
    model.effortLabels = Array.from(labels, ([value, label]) => ({ value, label }))
    if (labels.has(valueOf(effort))) model.defaultEffort = valueOf(effort)
  }
  model.supportsFast = !!fastOption(config)
}

export async function selectAcpModel(config: Config, modelId: string, write: Setter, signal: AbortSignal) {
  const option = acpModelOption(config)
  ensure(
    option && listedAcpModels(option).some((model) => model.id === modelId),
    '当前项目不再提供所选模型，请刷新模型列表。本轮未发送',
  )
  if (option.currentValue === modelId) return config
  try {
    const applied = await write(option.id, modelId)
    ensure(acpModelOption(applied)?.currentValue === modelId)
    return applied
  } catch {
    signal.throwIfAborted()
    throw new AgentError('Agent 未确认所选模型，本轮未发送。请重新选择模型')
  }
}

// ACP returns the entire new option menu after each write. Resolve effort
// only after the model, then check the final state again before prompting.
export async function applyAcpControls(
  turn: AgentTurn,
  config: Config,
  defaultEffort: string | undefined,
  write: Setter,
) {
  const initial = acpModelOption(config)?.currentValue
  const set = async (option: SessionConfigOption, value: string, name: string) => {
    ensure(
      choices(option).some((row) => row.value === value),
      '当前模型不支持所选' + name + '，请重新选择。本轮未发送',
    )
    if (valueOf(option) === value) return
    turn.active()
    try {
      config = await write(option.id, option.type === 'boolean' ? value === 'on' : value)
      const current = config?.find((row) => row.id === option.id)
      ensure(current && valueOf(current) === value)
      ensure(!initial || acpModelOption(config)?.currentValue === initial)
    } catch {
      turn.signal.throwIfAborted()
      throw new AgentError('Agent 未确认' + name + '，本轮未发送。请刷新模型后重试')
    }
  }
  const effort = effortOption(config)
  let requested = turn.task.effort
  if (!requested && turn.nativeId && turn.previousEffort && effort) {
    requested =
      choices(effort).find((choice) => choice.value.toLowerCase() === 'default')?.value ?? defaultEffort
    ensure(requested, '无法确认默认思考强度，请刷新模型或明确选择强度。本轮未发送')
  }
  if (requested) {
    ensure(effort, '当前模型未提供思考强度，请刷新模型。本轮未发送')
    await set(effort, requested, '思考强度')
  }
  const fast = fastOption(config)
  if (turn.task.fast) ensure(fast, '当前模型未提供 Fast，请刷新模型。本轮未发送')
  if (fast && (turn.task.fast !== undefined || (turn.nativeId && turn.previousFast))) {
    await set(fast.option, turn.task.fast ? fast.on : fast.off, 'Fast')
    const current = effortOption(config)
    ensure(
      !requested || (current && valueOf(current) === requested),
      '切换 Fast 后思考强度已改变，本轮未发送',
    )
  }
}
