import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { CHAT_ACTIVITY_LIMITS, type ChatActivityPart, type ChatMessage } from '@best/contracts';
import {
  createChatParts,
  displayAnswer,
} from '../../../../../src/modules/agent/chat/chat-parts.js';

const id = randomUUID();
const part: ChatActivityPart = {
  id: randomUUID(),
  type: 'data-activity',
  data: { kind: 'tool', status: 'running', name: '换算' },
};
const completed: ChatActivityPart = {
  ...part,
  data: { ...part.data, status: 'completed' },
};

it('accepts a file-only completion without inventing text and never leaves a pending tool', () => {
  const answer = createChatParts(id);
  expect(() => answer.finish()).toThrow('Incomplete answer');
  answer.activity(part);
  expect(() => answer.finish(true)).toThrow('Incomplete answer');
  answer.activity(completed);
  expect(answer.finish(true)).toEqual([{ type: 'finish', finishReason: 'stop' }]);
  expect(answer.snapshot().content).toBe('');
});

it('preserves the exact text-only v1 sequence and no activity property', () => {
  const answer = createChatParts(id);
  expect([
    ...answer.start,
    ...answer.text('hello'),
    ...answer.finish(),
  ]).toEqual([
    { type: 'start', messageId: id },
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: 'hello' },
    { type: 'text-end', id },
    { type: 'finish', finishReason: 'stop' },
  ]);
  expect(answer.snapshot()).toStrictEqual({ content: 'hello' });
  expect(() => answer.text('late')).toThrow();
});

it('keeps v1 usage compatible even when activity updates exhaust the frame budget', () => {
  const answer = createChatParts(id);
  const data = { input: 10, output: 5, total: 15, used: 10, window: 4096 };
  for (let i = 1; i < CHAT_ACTIVITY_LIMITS.frames; i++) answer.activity(part);
  answer.activity(completed);
  answer.text('done');
  answer.finish();
  expect(
    answer.usage({ ...data, scope: 'turn', estimated: true, tokensPerSecond: 5 }),
  ).toEqual([{ type: 'data-usage', data }]);
});

it('inserts once, updates without splitting and isolates captured history', () => {
  const answer = createChatParts(id);
  answer.text('😀');
  expect(answer.activity(part)).toEqual([{ type: 'text-end', id }, part]);
  const first = answer.snapshot();
  expect(answer.text('后')[0]).toEqual({ type: 'text-start', id: id + ':1' });
  expect(() => answer.finish()).toThrow();
  expect(answer.activity(completed)).toEqual([completed]);
  expect(answer.text('续')).toHaveLength(1);
  expect(() => answer.activity(part)).toThrow();
  expect(answer.finish()).toHaveLength(2);
  expect(first.activities).toEqual([{ offset: 2, part }]);
  expect(answer.snapshot()).toEqual({
    content: '😀后续',
    activities: [{ offset: 2, part: completed }],
  });
});

it('rejects invalid public projections without emitting raw fields', () => {
  const answer = createChatParts(id);
  expect(() => answer.activity({ ...part, id })).toThrow();
  expect(() => answer.activity(completed)).toThrow();
  const untrusted = { ...part, data: { ...part.data, args: 'private' } };
  expect(() => answer.activity(untrusted)).toThrow('Invalid activity');
  expect(answer.snapshot()).toStrictEqual({ content: '' });
});

it.each(['failed', 'stopped'] as const)(
  'closes unconfirmed parts on %s without inventing results',
  (status) => {
    const answer = createChatParts(id);
    answer.activity(part);
    answer.interrupt(status);
    expect(answer.snapshot().activities?.[0].part.data).toEqual({
      ...part.data,
      status: status === 'failed' ? 'failed' : 'cancelled',
    });
    expect(() => answer.activity(completed)).toThrow();
  },
);

it('removes all activity data and preserves skill and identity when access is lost', () => {
  const date = new Date().toISOString();
  const message: ChatMessage = {
    id,
    role: 'assistant',
    content: 'private',
    status: 'completed',
    conversationId: randomUUID(),
    clientMessageId: randomUUID(),
    parentId: randomUUID(),
    createdAt: date,
    updatedAt: date,
    skill: { id: randomUUID(), name: '单位换算', version: 1 },
    activities: [{ offset: 0, part: completed }],
  };
  expect(displayAnswer(message, true)).toEqual(message);
  const redacted = displayAnswer(message, false);
  expect(redacted).not.toHaveProperty('activities');
  expect(redacted).toMatchObject({
    id,
    redacted: true,
    content: '当前无权查看此回答',
    skill: message.skill,
  });
  expect(displayAnswer(redacted, true)).toEqual(redacted);
});

it('restores a completed snapshot without replaying text', () => {
  const saved = {
    content: '😀先',
    activities: [{ offset: 2, part: completed }],
  };
  const answer = createChatParts(id, saved);
  expect(answer.snapshot()).toStrictEqual(saved);
  expect(answer.text('后')).toEqual([
    { type: 'text-start', id: id + ':1' },
    { type: 'text-delta', id: id + ':1', delta: '后' },
  ]);
  expect(answer.snapshot()).toEqual({
    content: '😀先后',
    activities: [{ offset: 2, part: completed }],
  });
  expect(answer.finish()).toEqual([
    { type: 'text-end', id: id + ':1' },
    { type: 'finish', finishReason: 'stop' },
  ]);
});

it('rejects invalid seeded snapshots', () => {
  const bad = [
    { content: 'x', activities: [{ offset: 2, part: completed }] },
    { content: 'x', activities: [{ offset: 0, part: { ...part, id } }] },
    { content: 'x', activities: [{ offset: 0, part }] },
    { content: '😀', activities: [{ offset: 1, part: completed }] },
    {
      content: 'ab',
      activities: [
        { offset: 2, part: completed },
        { offset: 1, part: { ...completed, id: randomUUID() } },
      ],
    },
    {
      content: 'ab',
      activities: [
        { offset: 0, part: completed },
        { offset: 0, part: completed },
      ],
    },
  ];
  for (const snapshot of bad)
    expect(() => createChatParts(id, snapshot)).toThrow();
});
