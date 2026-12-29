import type { SDKAssistantMessage, SDKMessage, SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk'
import type { LocalAgentUsage } from '@best/contracts'
import { contextWindow, tokenCount } from './usage'

type Message = SDKAssistantMessage['message']
type Counts = Pick<
  Message['usage'],
  'input_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens' | 'output_tokens'
>

// Claude reports new, cache-read and cache-write input separately.
function consumption(usage?: Counts) {
  const fresh = tokenCount(usage?.input_tokens)
  const read = tokenCount(usage?.cache_read_input_tokens ?? 0)
  const written = tokenCount(usage?.cache_creation_input_tokens ?? 0)
  const output = tokenCount(usage?.output_tokens)
  if (fresh === undefined || read === undefined || written === undefined || output === undefined) return
  const input = fresh + read + written
  const total = input + output
  if (!Number.isSafeInteger(total)) return
  return { input, output, total, ...(usage?.cache_read_input_tokens != null && { cached: read }) }
}

// Use only frames from the current query. Some CLI versions close stdin on
// result, and older ones may ignore the summary-only flag on getContextUsage.
export function claudeUsage() {
  let last: Pick<Message, 'id' | 'model' | 'usage'> | undefined
  let reported: ReturnType<typeof contextWindow>
  function observe(message: SDKMessage) {
    if ('isReplay' in message && message.isReplay) return
    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      last = undefined
      reported = undefined
    }
    if (message.type === 'assistant') {
      if (message.parent_tool_use_id || message.agent_id || message.error || message.aborted) return
      const { id, model, usage } = message.message
      // Streaming assistant blocks may repeat the same message with partial counts.
      if (!last || id !== last.id || message.message.stop_reason) {
        last = { id, model, usage }
        reported = undefined
      }
      const context = message.context_usage
      if (context) reported = contextWindow(context.total_tokens, context.raw_max_tokens)
    }
    if (message.type !== 'stream_event' || message.parent_tool_use_id) return
    const event = message.event
    if (event.type === 'message_start' && event.message) {
      const { id, model, usage } = event.message
      last = { id, model, usage }
      reported = undefined
    } else if (event.type === 'message_delta' && last?.usage && event.usage) {
      const delta = event.usage
      // Each delta carries cumulative counts for this response.
      last.usage = {
        ...last.usage,
        input_tokens: delta.input_tokens ?? last.usage.input_tokens,
        cache_read_input_tokens: delta.cache_read_input_tokens ?? last.usage.cache_read_input_tokens,
        cache_creation_input_tokens: delta.cache_creation_input_tokens ?? last.usage.cache_creation_input_tokens,
        output_tokens: delta.output_tokens,
        iterations: delta.iterations ?? last.usage.iterations,
      }
    }
  }
  function result(message: SDKResultSuccess): LocalAgentUsage | undefined {
    // Server-side tool loops may have sampled several times in one response.
    const iterations = last?.usage?.iterations
    const sample = Array.isArray(iterations) ? iterations.findLast((item) => item?.type === 'message') : undefined
    const model = sample?.model ?? last?.model
    const context = reported ?? contextWindow(
      consumption(sample ?? last?.usage)?.total,
      typeof model === 'string' && model && message.modelUsage?.[model]?.contextWindow,
    )
    const counts = consumption(message.usage)
    if (!context && !counts) return
    const duration = tokenCount(message.duration_api_ms)
    const reasoning = tokenCount(message.usage?.output_tokens_details?.thinking_tokens)
    return {
      ...(context && { ...context, estimated: true }),
      ...(counts && {
        ...counts,
        scope: 'turn',
        ...(reasoning !== undefined && { reasoning }),
        ...(counts.output && duration && { tokensPerSecond: (counts.output * 1000) / duration, speedSource: 'api' as const }),
      }),
    }
  }
  return { observe, result }
}
