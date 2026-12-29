import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  chatMessageSchema,
  cloudFileQuerySchema,
  readMessageListSchema,
  temporaryMessageSchema,
  translationModelSchema,
} from '@best/contracts';

test('summary translation uses only a confirmed model and one text prompt', () => {
  const model = { id: randomUUID(), name: 'DeepSeek Flash' };
  assert.deepEqual(translationModelSchema.parse({ model }), { model });
  assert.deepEqual(translationModelSchema.parse({ model: null }), { model: null });
  assert.equal(translationModelSchema.safeParse({ model: { ...model, users: [] } }).success, false);
  const prompt = {
    purpose: 'translation',
    clientMessageId: randomUUID(),
    modelId: model.id,
    content: '翻译这段摘要',
  };
  assert.deepEqual(temporaryMessageSchema.parse(prompt), prompt);
  for (const change of [
    { purpose: 'other' },
    { modelId: undefined },
    { history: [{ role: 'user', content: '历史' }, { role: 'assistant', content: '回答' }] },
    { attachments: [{ kind: 'text', name: 'file.txt', text: '附件' }] },
    { reasoningEffort: 'high' },
  ]) {
    assert.equal(temporaryMessageSchema.safeParse({ ...prompt, ...change }).success, false);
  }
});

const time = new Date().toISOString();
const generated = (overrides = {}) => ({
  id: randomUUID(),
  name: 'summary.md',
  kind: 'text',
  sizeBytes: 12,
  ...overrides,
});

const assistant = (overrides = {}) => ({
  id: randomUUID(),
  conversationId: randomUUID(),
  clientMessageId: randomUUID(),
  role: 'assistant',
  content: 'done',
  parentId: randomUUID(),
  status: 'completed',
  createdAt: time,
  updatedAt: time,
  ...overrides,
});

test('generatedFiles only belong on completed, unredacted assistant messages', () => {
  const file = generated();
  const message = assistant({ generatedFiles: [file] });
  assert.deepEqual(chatMessageSchema.parse(message), message);
  assert.deepEqual(readMessageListSchema.parse({ list: [message], nextCursor: null }), {
    list: [message],
    nextCursor: null,
  });

  for (const change of [
    { status: 'generating' },
    { status: 'stopped' },
    { status: 'failed' },
    { redacted: true, content: '' },
    { redacted: true, content: '当前无权查看此回答' },
    { retryable: true, redacted: true, status: 'failed' },
    { role: 'user', attachmentNames: ['summary.md'] },
    { role: 'user', attachmentNames: ['summary.md'], parentId: null },
  ]) {
    assert.equal(
      chatMessageSchema.safeParse({ ...message, ...change }).success,
      false,
    );
  }

  assert.equal(
    chatMessageSchema.safeParse(assistant({ generatedFiles: [] })).success,
    false,
  );
  // A completed assistant without the file list is still accepted.
  const { generatedFiles: _generatedFiles, ...plain } = message;
  assert.equal(chatMessageSchema.safeParse(plain).success, true);
  // A user message never carries generatedFiles, even when otherwise valid.
  const user = {
    ...plain,
    role: 'user',
    attachmentNames: ['summary.md'],
    parentId: null,
  };
  assert.equal(chatMessageSchema.safeParse(user).success, true);
  assert.equal(
    chatMessageSchema.safeParse({ ...user, generatedFiles: [file] }).success,
    false,
  );
});

test('generatedFiles require unique ids, bounded text entries and safe names', () => {
  const file = generated();
  const message = (files) => assistant({ generatedFiles: files });

  assert.equal(
    chatMessageSchema.safeParse(message([file, { ...file, id: file.id.toUpperCase() }]))
      .success,
    false,
  );
  assert.equal(chatMessageSchema.safeParse(message([file, { ...file }])).success, false);
  assert.equal(chatMessageSchema.safeParse(message([])).success, false);
  assert.equal(
    chatMessageSchema.safeParse(
      message(Array.from({ length: 11 }, () => generated())),
    ).success,
    false,
  );
  for (const change of [
    { kind: 'image' },
    { id: 'not-a-uuid' },
    { name: '../summary.md' },
    { name: '.env' },
    { sizeBytes: 0 },
    { sizeBytes: -1 },
    { sizeBytes: 131073 },
    { sizeBytes: 1.5 },
    { extra: true },
  ]) {
    assert.equal(
      chatMessageSchema.safeParse(message([{ ...file, ...change }])).success,
      false,
    );
  }
  assert.equal(
    chatMessageSchema.safeParse(message([generated({ sizeBytes: 131072 })])).success,
    true,
  );
});

test('cloud file queries only accept known origins and keep the conversation scope', () => {
  const conversationId = randomUUID();
  for (const origin of ['uploaded', 'generated']) {
    const query = { origin, conversationId };
    assert.deepEqual(cloudFileQuerySchema.parse(query), query);
  }
  assert.deepEqual(cloudFileQuerySchema.parse({}), {});
  for (const query of [
    { origin: 'shared' },
    { origin: '' },
    { origin: 'generated', source: 'uploaded' },
    { conversationId: 'not-a-uuid' },
    { filter: 'generated' },
  ]) {
    assert.equal(cloudFileQuerySchema.safeParse(query).success, false);
  }
});
