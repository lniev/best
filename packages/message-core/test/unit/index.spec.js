import assert from 'node:assert/strict';
import test from 'node:test';
import { messagePartsSchema } from '@best/contracts';
import {
  activityPart, cloudMessageParts, findPart, findInMessage, MessageReducer, partContextText, partSearchText,
} from '../../dist/index.js';

const id = '5445ac5e-da17-45f9-9d3b-5ef9515ec929';
const image = '0124a8b6-ac82-40fa-8cd7-74255736dfdf';
const tool = (status, extra = {}) => ({
  id: '659f38ee-1fd3-4d02-9362-ab768c3170e2',
  type: 'data-activity',
  data: { kind: 'tool', name: '读取文件', status, ...extra },
});

test('late activity completion stays between the original UTF-16 text boundaries', () => {
  const partial = cloudMessageParts({
    id, content: '前🎯后', activities: [{ offset: 3, part: tool('running') }],
  });
  const reducer = new MessageReducer(partial);
  reducer.apply({ type: 'part.delta', id: partial[2].id, from: 1, text: '文' });
  reducer.apply({ type: 'part.update', part: activityPart(tool('completed')) });
  const actual = reducer.snapshot();
  assert.equal(partial[2].text, '后');
  assert.equal(partial[1].status, 'running');
  assert.deepEqual(actual, cloudMessageParts({
    id, content: '前🎯后文', activities: [{ offset: 3, part: tool('completed') }],
  }));
  assert.throws(() => reducer.apply({ type: 'part.delta', id: partial[2].id, from: 1, text: '文' }));
  assert.throws(() => reducer.apply({ type: 'part.update', part: activityPart(tool('running')) }));
  assert.throws(() => reducer.apply({ type: 'part.start', part: actual[2] }));
  assert.equal(messagePartsSchema.safeParse([...actual, actual[0]]).success, false);
  assert.equal(findInMessage(actual, '🎯后文')[0].partId, actual[0].id);
});

test('file-only responses, image evidence and HTML retain identity and ordering', () => {
  const reply = {
    id, content: '',
    activities: [{ offset: 0, part: tool('completed', { executionImageIds: [image] }) }],
    generatedFiles: [{ id: 'first', name: '设计.html', sizeBytes: 60 }, { id: 'second', name: '说明.md', sizeBytes: 50 }],
  };
  const parts = messagePartsSchema.parse(cloudMessageParts(reply));
  assert.deepEqual(parts.map((p) => p.type), ['tool', 'image', 'visualization', 'file']);
  assert.deepEqual(cloudMessageParts({ ...reply, redacted: true }), []);
  assert.equal(findPart(parts[2], '设计.HTML').partId, parts[2].id);
  assert.equal(partContextText(parts[2]), '交互预览 · 设计.html');
  assert(!parts.map(partContextText).join('').includes(image));
});

test('never expose raw tool contents, approval values or hidden paths in lookups', () => {
  const data = [
    { type: 'approval', title: 'private' },
    { type: 'tool', action: 'command', title: 'cat /private/key.txt', status: 'completed' },
    { type: 'reasoning', text: 'private' },
    { type: 'file_changes', files: ['private/demo.md'] },
  ];
  assert.equal(data.map(partSearchText).join(''), 'demo.md');
  assert(!data.map(partContextText).join('').includes('private'));
  assert.equal(partContextText({ type: 'markdown', text: 'api_key=secret' }), '');
});

test('keeps a single gallery per tool group while allowing the same image after intervening text', () => {
  const first = tool('completed', { executionImageIds: [image] });
  const second = { ...first, id: crypto.randomUUID() };
  const third = { ...first, id: crypto.randomUUID() };
  const parts = cloudMessageParts({ id, content: '后文', activities: [
    { offset: 0, part: first }, { offset: 0, part: second }, { offset: 2, part: third },
  ] });
  assert.deepEqual(parts.map((p) => p.type), ['tool', 'tool', 'image', 'markdown', 'tool', 'image']);
  assert.equal(messagePartsSchema.safeParse(parts).success, true);
});

test('subagent activity keeps tool identity and ordering while hiding task and result text', () => {
  const running = tool('running', { kind: 'subagent', name: '子智能体', agent: 'analyst', task: '提取差异' });
  const completed = { ...running, data: { ...running.data, status: 'completed', result: '已核对' } };
  const partial = cloudMessageParts({ id, content: '前后', activities: [{ offset: 1, part: running }] });
  assert.deepEqual(partial.map((p) => p.type), ['markdown', 'tool', 'markdown']);
  assert.equal(partial[1].id, running.id);
  assert.equal(partial[1].type, 'tool');
  assert.equal(partial[1].status, 'running');
  assert.equal(partial[1].activity, running);

  const reducer = new MessageReducer(partial);
  reducer.apply({ type: 'part.delta', id: partial[2].id, from: 1, text: '文' });
  const updated = activityPart(completed);
  reducer.apply({ type: 'part.update', part: updated });
  const snapshot = reducer.snapshot();
  assert.deepEqual(snapshot, cloudMessageParts({
    id, content: '前后文', activities: [{ offset: 1, part: completed }],
  }));
  assert.equal(partial[1].status, 'running');
  assert.equal(snapshot[1].id, running.id);
  assert.equal(snapshot[1].type, 'tool');
  assert.equal(snapshot[1].status, 'completed');
  assert.equal(snapshot[1].activity, completed);
  assert.equal(snapshot[1].activity.id, running.id);
  assert.equal(snapshot[1].activity.type, running.type);
  assert.equal(snapshot[1].activity.data.kind, 'subagent');
  assert.equal(snapshot[1].activity.data.task, '提取差异');
  assert.equal(snapshot[1].activity.data.result, '已核对');

  const context = snapshot.map(partContextText);
  const search = snapshot.map(partSearchText);
  assert(!context.join('').includes('提取差异') && !context.join('').includes('已核对'));
  assert(!search.join('').includes('提取差异') && !search.join('').includes('已核对'));
  assert.deepEqual(cloudMessageParts({
    id, content: '前后文', activities: [{ offset: 1, part: completed }], redacted: true,
  }), []);
});
