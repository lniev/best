import { expect, it, vi } from 'vitest';
import { promptSuggestionSchema } from '@best/contracts';
import type { ModelStepInput } from '../../../../../src/modules/agent/model/model.service.js';
import { PromptSuggestionService } from '../../../../../src/modules/agent/prompt-suggestion/prompt-suggestion.service.js';

const login = { userId: 1, sessionId: 's' };
const model = {
  id: 'model',
  providerId: 'deepseek',
  modelKey: 'deepseek-flash',
  maxOutputTokens: null,
};
const assistant = {
  id: 'a',
  parentId: 'q',
  role: 'assistant',
  content: 'answer',
  modelId: model.id,
  status: 'completed',
  activities: ['private log'],
};
const cloud = { source: 'cloud' as const, conversationId: 't', messageId: 'a' };
const signal = new AbortController().signal;
function setup(last: object = assistant) {
  const listMessages = vi.fn(async () => ({
    list: [
      {
        id: 'q',
        role: 'user',
        status: 'completed',
        content: 'question',
        attachmentNames: ['secret'],
      },
      last,
    ],
  }));
  const resolveModel = vi.fn(async () => model);
  const streamStep = vi.fn(async function* (step: ModelStepInput) {
    const commit = await step.beforeSend!(
      step.reference,
      step.messages,
      step.signal,
    );
    commit();
    yield { type: 'text-delta', delta: '继续' };
    yield { type: 'text-delta', delta: '实现' };
  });
  const tx = {};
  const service = new PromptSuggestionService(
    { $transaction: (fn: (t: object) => Promise<unknown>) => fn(tx) } as never,
    { resolveModel } as never,
    { streamStep } as never,
    { listMessages } as never,
  );
  return { service, listMessages, streamStep, resolveModel, tx };
}
it('uses the visible parent and final answer only and makes one tool-free call', async () => {
  const { service, listMessages, streamStep, resolveModel, tx } = setup();
  expect(await service.predict(login, cloud, signal)).toBe('继续实现');
  expect(listMessages).toHaveBeenCalledWith(
    login.userId,
    't',
    { limit: 8 },
    login,
  );
  expect(resolveModel).toHaveBeenCalledWith(tx, login.userId, 'model');
  expect(streamStep).toHaveBeenCalledTimes(1);
  const step = streamStep.mock.calls[0][0];
  expect(step.tools).toEqual([]);
  expect(step.reference.maxOutputTokens).toBe(128);
  const content = step.messages[1].content;
  if (typeof content !== 'string') throw new Error('Expected text only');
  expect(JSON.parse(content)).toEqual({
    prompt: 'question',
    answer: 'answer',
  });
});
it.each([
  { status: 'failed' },
  { redacted: true },
  { id: 'new' },
  { parentId: 'missing' },
])('skips stale, protected and incomplete responses %o', async (change) => {
  const { service, streamStep } = setup({ ...assistant, ...change });
  expect(await service.predict(login, cloud, signal)).toBeNull();
  expect(streamStep).not.toHaveBeenCalled();
});
it('does not send a local exchange without a specific model or through a changed destination', async () => {
  const input = { source: 'local' as const, prompt: 'local', answer: 'reply' };
  expect(promptSuggestionSchema.safeParse(input).success).toBe(false);
  const { service, listMessages, resolveModel } = setup();
  resolveModel
    .mockResolvedValueOnce(model)
    .mockResolvedValueOnce({ ...model, modelKey: 'changed' });
  expect(
    await service.predict(login, { ...input, modelId: model.id }, signal),
  ).toBeNull();
  expect(listMessages).not.toHaveBeenCalled();
});
it('does not fall back when access has been revoked or the caller stopped', async () => {
  const { service, streamStep, resolveModel } = setup();
  resolveModel.mockRejectedValueOnce(new Error('revoked'));
  await expect(service.predict(login, cloud, signal)).rejects.toThrow(
    'revoked',
  );
  expect(await service.predict(login, cloud, AbortSignal.abort())).toBeNull();
  expect(streamStep).not.toHaveBeenCalled();
});
