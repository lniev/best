import type { AgentTurn } from '@best/agent-core'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { ensure } from '../errors'

function imageBlock(url: string) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(url)
  const media_type = match?.[1]
  ensure(
    media_type === 'image/png' || media_type === 'image/jpeg' || media_type === 'image/webp',
    '图片格式无效',
  )
  const data = url.slice(match![0].length)
  ensure(data.length && data.length % 4 === 0 && /^[A-Za-z0-9+/]+=*$/.test(data), '图片内容无效')
  return { type: 'image', source: { type: 'base64', media_type, data } } as const
}

// Adapted from Orca 1.4.214 codex-structured-message-options.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). Only accept inline images, never URLs
// or untrusted filesystem paths. Attachment bytes stay outside the task record.
export function codexInput(turn: AgentTurn) {
  const text = turn.input?.text ?? turn.task.prompt
  const input: Record<string, string>[] = text ? [{ type: 'text', text }] : []
  for (const url of turn.input?.images ?? []) {
    imageBlock(url)
    input.push({ type: 'image', url })
  }
  ensure(input.length, '请填写任务或添加图片')
  return input
}

// Orca claude-structured-dispatch-content.ts: Claude consumes the trailing text
// block as the prompt. Supply images first, followed by a single text block.
export function claudeInput(turn: AgentTurn, ready?: Promise<boolean>) {
  const text = turn.input?.text ?? turn.task.prompt
  if (!ready && !turn.input?.images.length) return text
  const images = turn.input?.images.map(imageBlock) ?? []
  async function* input(): AsyncIterable<SDKUserMessage> {
    // The streaming SDK may already be reading before setModel acknowledges.
    if (ready && !(await ready)) return
    turn.active()
    yield {
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: text ? [...images, { type: 'text', text }] : images },
    }
  }
  return input()
}
