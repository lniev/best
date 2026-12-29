// Adapted from Orca 1.4.214 codex-composer-predictions.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). The caller owns the live RPC.
import { randomUUID } from 'node:crypto'
import type { JSONRPCClient } from 'json-rpc-2.0'
import { readRecord } from './orca/item-fields'

const PREDICTION_PROMPT = [
  'Do not call any tools and do not continue the task.',
  'Write the message the user is most likely to send you next, worded the way they write to',
  'you: a short, direct request of at most 20 words. Prefer a concrete next step that follows',
  'from your last reply. Reply with only that message, no quotes or preamble.',
  'Use the same language as the user. Reply NO_PREDICTION if the user is done.',
].join(' ')

export async function sampleCodexPrompt(
  rpc: JSONRPCClient,
  threadId: string,
  expectedTurnId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const requestId = randomUUID()
  const cancel = () => {
    void Promise.resolve(rpc.request('thread/sample/cancel', { requestId })).catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const response = await rpc.requestAdvanced({
      jsonrpc: '2.0',
      id: requestId,
      method: 'thread/sample',
      params: {
        threadId,
        expectedTurnId,
        prompt: PREDICTION_PROMPT,
        effort: 'low',
        disableMcp: true,
        threadSource: 'composer_predictions',
        turnTrigger: 'composer_predictions',
        responsesapiClientMetadata: { generation_trigger: 'composer_prediction' },
      },
    })
    const { responseId, text } = readRecord(response.result)
    return !signal.aborted && typeof responseId === 'string' && typeof text === 'string' ? text : null
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
