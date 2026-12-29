import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chatMessageSchema, readMessageListSchema, sendMessageSchema } from '@best/contracts';

const clientMessageId = randomUUID();
const tool = () => 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
const toolIds = Array.from({ length: 16 }, tool);
const question = { clientMessageId, content: '  query  ' };
const skill = { skillId: randomUUID(), skillVersion: 1 };

test('model choice belongs to a fresh question and cannot override an existing answer on retry', () => {
  const modelId = randomUUID();
  for (const request of [question, { ...question, ...skill }, { ...question, mcpSelection: { toolIds } }]) {
    const body = { ...request, modelId };
    assert.deepEqual(sendMessageSchema.parse(body), body);
  }
  for (const invalid of [null, 'upstream-name', 1]) {
    assert.equal(sendMessageSchema.safeParse({ ...question, modelId: invalid }).success, false);
  }
  assert.equal(sendMessageSchema.safeParse({clientMessageId, retryOf: randomUUID(), modelId}).success, false);
});

test('only fresh plain or skill questions can carry validated cloud attachments', () => {
  const file = {kind:'text', name:'snippet.ts', text:'return 1'};
  const attachments = [file];
  for (const base of [question, {...question, ...skill}]) {
    const body = {...base, attachments};
    assert.deepEqual(sendMessageSchema.parse(body), body);
    assert.equal(sendMessageSchema.safeParse({...body,mcpSelection:{toolIds}}).success,false);
  }
  assert.equal(sendMessageSchema.safeParse({clientMessageId,retryOf:randomUUID(), attachments}).success,false);
  for (const invalid of [
    [{...file, name:'../snippet.ts'}],
    [{...file, name:'.env'}],
    [{...file, text:'x'.repeat(32000)}, {...file, text:'y'.repeat(32000)}],
    [{kind:'image', name:'test.png', data:'https://not-an-attachment.invalid/test.png'}],
    Array.from({length:11},()=>file),
  ]) assert.equal(sendMessageSchema.safeParse({...question,attachments:invalid}).success,false);
});

test('preserves the exact one-turn selection on both new message branches', () => {
  for (const input of [question, { ...question, ...skill }]) {
    const selected = { ...input, mcpSelection: { toolIds } };
    assert.deepEqual(sendMessageSchema.parse(selected), selected);
    assert.deepEqual(sendMessageSchema.parse(input), input);
  }
});

test('rejects replacements on retry, mixed revisions and untrusted authorization data', () => {
  const retry = { clientMessageId, retryOf: randomUUID() };
  const mcpSelection = { toolIds };
  assert.deepEqual(sendMessageSchema.parse(retry), retry);
  for (const input of [
    { ...retry, mcpSelection },
    { ...question, mcpSelection, skillId: skill.skillId },
    { ...question, mcpSelection, login: randomUUID() },
    { ...question, mcpSelection, device: true },
    ...[
      { toolIds: [] },
      { toolIds: [...toolIds, tool()] },
      { toolIds: [toolIds[0], toolIds[0].replace('@1', '@2')] },
      { toolIds: ['fixture.echo@1'] },
      { toolIds, source: { kind: 'direct' } },
      { toolIds, bindingKey: 'forged' },
      { toolIds, decision: 'allow' },
    ].map((selection) => ({ ...question, mcpSelection: selection })),
  ]) {
    assert.equal(sendMessageSchema.safeParse(input).success, false);
  }
});

test('only a hidden, terminal assistant with a parent can offer explicit retry', () => {
  const time = new Date().toISOString();
  const answer = {
    id: randomUUID(), conversationId: randomUUID(), clientMessageId,
    role: 'assistant', content: '当前无权查看此回答', parentId: randomUUID(),
    status: 'stopped', redacted: true, retryable: true, createdAt: time, updatedAt: time,
  };
  for (const status of ['stopped', 'failed']) {
    const message = { ...answer, status };
    const page = { list: [message], nextCursor: null };
    assert.deepEqual(chatMessageSchema.parse(message), message);
    assert.deepEqual(readMessageListSchema.parse(page), page);
  }
  for (const change of [
    { status: 'generating' }, { status: 'completed' }, { role: 'user' },
    { parentId: null }, { redacted: undefined }, { content: 'restricted' },
    { retryable: false }, { retryable: 'true' },
    { activities: [{ offset: 0, part: { id: randomUUID(), type: 'data-activity',
      data: { kind: 'mcp', name: 'Tool', service: 'Server', connection: 'remote', status: 'cancelled' },
    } }] },
  ]) {
    assert.equal(chatMessageSchema.safeParse({ ...answer, ...change }).success, false);
  }
  assert.equal(sendMessageSchema.safeParse({
    clientMessageId, retryOf: answer.id, retryable: true,
  }).success, false);
});
