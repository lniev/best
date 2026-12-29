import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { isRolloutImageRequest } from '../../../../../../src/main/agent/adapters/codex/image-generation'
import {
  generatedImageItem, readGeneratedImages, rolloutGeneratedImage,
} from '../../../../../../src/main/agent/adapters/codex/generated-images'

const threadId = randomUUID()
const turnId = randomUUID()
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGJpbKgHAAAA///OBpueAAAABklEQVQDAAMWAYU4tV2sAAAAAElFTkSuQmCC'
const item = {
  type: 'Extension', kind: 'image_gen.generation', id: 'exec-' + randomUUID(), status: 'completed',
  result: png, failure: null, revisedPrompt: 'private', generationId: randomUUID(),
  savedPath: '/invalid/path.png', transparentBackground: false,
}
const payload = {
  type: 'item_completed', thread_id: threadId, turn_id: turnId, item,
  started_at_ms: 1798510870073, completed_at_ms: 1798510920969,
}
const row = { type: 'event_msg', payload }

it('recognizes only a direct image call at the start of an owned exec request, never an image payload', () => {
  const prefix = '// @exec: {"yield_time_ms": 120000}\n'
  const expression = 'await tools.image_gen__imagegen({prompt:"private"})'
  const input = prefix + 'const result=' + expression + '; generatedImage(result)'
  const call = {
    type: 'custom_tool_call', name: 'exec', status: 'completed', id: 'ctc_123', call_id: 'call_x', input,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  }
  const request = { type: 'response_item', payload: call }
  const matches = (patch: object) =>
    isRolloutImageRequest({ ...request, payload: { ...call, ...patch } }, turnId, threadId)
  expect(matches({})).toBe(true)
  expect(matches({ input: expression })).toBe(true)
  expect(matches({ input: '  let image = ' + expression })).toBe(true)
  expect(rolloutGeneratedImage(request, turnId, threadId)).toBeUndefined()
  expect(isRolloutImageRequest(request, randomUUID(), threadId)).toBe(false)
  for (const patch of [
    { thread_id: randomUUID() }, { turn_id: randomUUID() }, { internal_chat_message_metadata_passthrough: {} },
    { status: 'failed' }, { type: 'custom_tool_call_output' }, { name: 'other' }, { id: 'not-a-call' },
  ]) expect(matches(patch)).toBe(false)
  for (const code of [
    '// ' + expression, '/* ' + expression + ' */', 'const answer = ' + JSON.stringify(expression),
    'const a = 1; ' + expression, prefix + '// ' + expression, prefix + 'text("' + expression + '")',
    'if (flag) ' + expression, 'await tools.image_gen__imagegen_fake({})', ' '.repeat(600) + expression,
  ]) expect(matches({ input: code })).toBe(false)
})

it('recognizes a completed image generation extension only in its own rollout thread and turn', () => {
  const result = rolloutGeneratedImage(row, turnId, threadId)
  expect(result).toEqual({
    id: item.id, state: 'completed', outputs: [{ result: png, savedPath: item.savedPath }],
    startedAt: payload.started_at_ms, finishedAt: payload.completed_at_ms,
  })
  expect(readGeneratedImages(result!, '', threadId)).toEqual([{ data: png, mimeType: 'image/png' }])
  expect(rolloutGeneratedImage(row, randomUUID(), threadId)).toBeUndefined()
  expect(rolloutGeneratedImage(row, turnId, randomUUID())).toBeUndefined()
  expect(rolloutGeneratedImage({ ...row, payload: { ...payload, thread_id: undefined } }, turnId, threadId))
    .toBeUndefined()
  const start = { ...payload, type: 'item_started', item: { ...item, status: 'in_progress' } }
  expect(rolloutGeneratedImage({ ...row, payload: start }, turnId, threadId))
    .toEqual({ id: item.id, state: 'running', startedAt: payload.started_at_ms, outputs: [] })
})

it('does not treat image inputs, unrelated extensions, tool outputs or stale raw records as generated', () => {
  const meta = { turn_id: turnId }
  for (const type of ['userMessage', 'custom_tool_call_output', 'function_call_output', 'input_image']) {
    const other = { ...item, type, internal_chat_message_metadata_passthrough: meta }
    expect(rolloutGeneratedImage({ type: 'response_item', payload: other }, turnId, threadId)).toBeUndefined()
    expect(rolloutGeneratedImage({ ...row, payload: { ...payload, item: other } }, turnId, threadId)).toBeUndefined()
  }
  expect(generatedImageItem({ ...item, kind: 'image_gen.preview' })).toBeUndefined()
  expect(generatedImageItem({ ...item, type: 'extension', status: 'unknown' })).toBeUndefined()
  const raw = { ...item, type: 'image_generation_call', internal_chat_message_metadata_passthrough: {
    ...meta, thread_id: randomUUID(),
  } }
  expect(rolloutGeneratedImage({ type: 'response_item', payload: raw }, turnId, threadId)).toBeUndefined()
  expect(generatedImageItem({ ...item, inputImages: [{ result: png }], result: null, savedPath: null }))
    .not.toHaveProperty('imageCount')
})

it('reads only explicit results, bounds reported counts and never extracts an unsuccessful payload', () => {
  const many = generatedImageItem({ ...item, type: 'extension', results: [png, { result: png }] })
  expect(many?.imageCount).toBe(2)
  expect(many?.outputs).toHaveLength(2)
  const filtered = generatedImageItem({
    ...item, results: [png, { type: 'input_image', result: png }, { status: 'failed', result: png }],
  })
  expect(readGeneratedImages(filtered!, '', threadId)).toHaveLength(1)
  expect(filtered?.imageCount).toBeUndefined()
  expect(generatedImageItem({ ...item, imageCount: 500 })?.imageCount).toBeUndefined()
  expect(generatedImageItem({ ...item, results: Array(30).fill(png) })?.outputs).toHaveLength(24)
  for (const fields of [{ status: 'interrupted' }, { status: 'failed' }, { failure: { message: 'secret' } }]) {
    const result = generatedImageItem({ ...item, ...fields })
    expect(result?.outputs).toEqual([])
    expect(readGeneratedImages(result!, '', threadId)).toEqual([])
  }
})
