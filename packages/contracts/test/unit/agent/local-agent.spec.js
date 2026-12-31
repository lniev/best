import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentUsageSchema,
  codexThreadQuerySchema,
  codexThreadStateSchema,
  generatedImageActionSchema,
  localAgentUsageSchema,
  localCommandSchema,
  localSnapshotSchema,
  localStreamChangeSchema,
  localTaskSchema,
} from '@best/contracts';

test('Codex writer checks accept only local IDs and expose no native identifiers', () => {
  const query = { projectId: crypto.randomUUID(), conversationId: crypto.randomUUID() };
  assert.deepEqual(codexThreadQuerySchema.parse(query), query);
  for (const extra of [{ threadId: crypto.randomUUID() }, { home: '/tmp' }, { conversationId: 'other' },
    { projectId: undefined }, { path: './lock' }]) {
    assert.equal(codexThreadQuerySchema.safeParse({ ...query, ...extra }).success, false);
  }
  for (const state of ['available', 'busy', 'closing', 'unknown'])
    assert.equal(codexThreadStateSchema.parse(state), state);
  assert.equal(codexThreadStateSchema.safeParse({ state: 'busy', pid: 123 }).success, false);
});

test('live questions carry no grants and answers cannot supply a tool input or permission decision', () => {
  const question = {
    header: '视图', question: '保留哪些视图？', multiSelect: true,
    options: [{ label: '列表', description: '平铺' }, { label: '目录树', description: '分组' }],
  };
  const approval = {
    id: crypto.randomUUID(), taskId: crypto.randomUUID(), title: '请回答问题', source: 'Claude Code',
    detail: '', questions: [question],
  };
  const view = localSnapshotSchema.shape.approval;
  assert.deepEqual(view.parse(approval), approval);
  for (const patch of [
    { questions: [] }, { questions: Array(5).fill(question) }, { questions: [question, question] },
    { questions: [{ ...question, options: [question.options[0], question.options[0]] }] },
    { questions: [{ ...question, question: '  ' }] }, { questions: [{ ...question, options: [] }] },
    { allowNetwork: true }, { persist: 'always' }, { remember: 'session' }, { detail: 'raw' },
  ]) assert.equal(view.safeParse({ ...approval, ...patch }).success, false);
  const notes = [{ index: 0, text: '按名称排序' }, { index: 1, text: '默认折叠' }];
  const submit = { op: 'answerQuestions', approvalId: approval.id, answers: [{ selected: [0, 1], notes, text: '看板' }] };
  assert.deepEqual(localCommandSchema.parse(submit), submit);
  assert.equal(localCommandSchema.parse({ ...submit, answers: null }).answers, null);
  for (const patch of [
    { choice: 'once' }, { network: true }, { updatedInput: {} }, { answers: [] },
    { answers: [{ selected: [] }] }, { answers: [{ selected: [0, 0] }] }, { answers: [{ selected: [4] }] },
    { answers: [{ selected: [-1] }] }, { answers: [{ selected: [], text: 'x'.repeat(2001) }] },
    { answers: [{ selected: [0], notes }] }, { answers: [{ selected: [0], notes: [notes[0], notes[0]] }] },
    { answers: [{ selected: [1], notes: [{ index: 1, text: '   ' }] }] },
  ]) assert.equal(localCommandSchema.safeParse({ ...submit, ...patch }).success, false);
});

test('local Claude routes retain the context suffix in selections, turns and snapshots', () => {
  const agentId = 'claude';
  const modelId = 'ccs-claude-moda--kimi-k3.1-pro[1m]';
  const model = { id: modelId, name: 'kimi-k3.1-pro（moda）' };
  const agent = { id: agentId, name: 'Claude Code', available: true, resume: true, defaultModelId: modelId, models: [model] };
  const snapshot = { userId: 1, revision: 1, agents: [agent], projects: [], tasks: [] };
  assert.deepEqual(localSnapshotSchema.parse(snapshot), snapshot);
  const start = { op: 'start', projectId: crypto.randomUUID(), taskId: crypto.randomUUID(), agentId, modelId, prompt: 'hi' };
  for (const command of [start, { ...start, side: true }, { op: 'defaultModel', agentId, modelId }])
    assert.deepEqual(localCommandSchema.parse(command), command);
  const id = localTaskSchema.shape.modelId;
  assert.equal(id.parse('sonnet[1M]'), 'sonnet[1M]');
  for (const invalid of ['[1m]', 'm[1m]x', 'm[1m][1m]', 'm[other]', 'm[1m', 'm[]', 'm [1m]', 'm[1m]\n', 'm'.repeat(157) + '[1m]'])
    assert.equal(id.safeParse(invalid).success, false);
});

test('project organization accepts opaque directory IDs, ordered unique projects and an explicit no-project destination', () => {
  const projectId = crypto.randomUUID();
  const folderId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  for (const command of [
    { op: 'addProjectFolder', projectId },
    { op: 'addProjectFolder', projectId, folderId },
    { op: 'setPrimaryFolder', projectId },
    { op: 'detachProjectFolder', projectId },
    { op: 'renameWorkspace', projectId, name: '资料' },
    { op: 'reorderProjects', workspaceIds: [projectId, folderId] },
    { op: 'newProjectless' },
    { op: 'moveConversation', conversationId, projectId },
    { op: 'moveConversation', conversationId, projectId: null },
  ]) assert.deepEqual(localCommandSchema.parse(command), command);
  for (const command of [
    { op: 'addProjectFolder', projectId, path: '/tmp/unsolicited' },
    { op: 'renameWorkspace', projectId, name: 'x\ny' },
    { op: 'reorderProjects', workspaceIds: [projectId, projectId] },
    { op: 'newProjectless', root: '/private' },
    { op: 'moveConversation', conversationId },
  ]) assert.equal(localCommandSchema.safeParse(command).success, false);
});

test('file and search groups carry only short turn-local identifiers', () => {
  const check = (action, groupKey) => localStreamChangeSchema.safeParse({
    taskId: crypto.randomUUID(), from: 0,
    event: {
      seq: 1, kind: 'progress', text: '标题',
      activity: { id: 'c1', action, state: 'completed', groupKey },
    },
  }).success;
  for (const action of ['edit', 'read', 'search']) {
    assert.ok(check(action, 'g1'));
    assert.ok(check(action, undefined));
    for (const key of ['src/a.ts', 'g1234567890', 'g0', 'my search']) assert.equal(check(action, key), false);
  }
  assert.equal(check('command', 'g1'), false);
});

test('generation activity carries bounded progress, never provider bytes or file paths', () => {
  const activity = {
    id: 'ig1', action: 'image-generation', state: 'completed',
    startedAt: 1000, finishedAt: 51896, imageCount: 4,
  };
  const frame = {
    taskId: crypto.randomUUID(), from: 0,
    event: { seq: 1, kind: 'progress', text: '图片生成完成', activity },
  };
  assert.deepEqual(localStreamChangeSchema.parse(frame), frame);
  for (const fields of [
    { imageCount: 25 }, { imageCount: 0 }, { startedAt: 60000 }, { action: 'tool' },
    { savedPath: '/file.png' }, { result: 'raw-data' }, { revisedPrompt: 'private' },
  ]) {
    assert.equal(localStreamChangeSchema.safeParse({
      ...frame, event: { ...frame.event, activity: { ...activity, ...fields } },
    }).success, false);
  }
  const request = { taskId: frame.taskId, imageId: crypto.randomUUID(), action: 'save' };
  assert.deepEqual(generatedImageActionSchema.parse(request), request);
  assert.equal(generatedImageActionSchema.safeParse({ ...request, path: '/tmp/demo' }).success, false);
  assert.equal(generatedImageActionSchema.safeParse({ ...request, action: 'launch' }).success, false);
});

test('public summary boundaries accept timing only on summary text and completion events', () => {
  const activity = { id: 'cs1', action: 'summary', state: 'running', startedAt: 30 };
  const frame = {
    taskId: crypto.randomUUID(), from: 0,
    event: { seq: 1, kind: 'summary', text: '**Checking files**', activity },
  };
  assert.deepEqual(localStreamChangeSchema.parse(frame), frame);
  const finished = { ...activity, state: 'completed', finishedAt: 55 };
  assert.ok(localStreamChangeSchema.safeParse({
    ...frame, event: { ...frame.event, kind: 'progress', activity: finished },
  }).success);
  for (const patch of [
    { kind: 'output' }, { kind: 'answer' }, { kind: 'progress' },
    { activity: { ...finished, finishedAt: 20 } },
    { activity: { ...activity, imageCount: 3 } },
    { activity: { ...activity, raw: 'not for display' } },
    { executionImageIds: [crypto.randomUUID()] },
  ]) {
    assert.equal(localStreamChangeSchema.safeParse({
      ...frame, event: { ...frame.event, ...patch },
    }).success, false);
  }
});

test('local usage accepts a window independently of complete consumption counters', () => {
  const windowOnly = { used: 0, window: 100 };
  const legacy = { input: 28, output: 12, total: 40, cached: 4, reasoning: 2 };
  const turn = { ...legacy, ...windowOnly, scope: 'turn', estimated: true, tokensPerSecond: 42.6 };
  for (const usage of [windowOnly, legacy, turn]) {
    const frame = { taskId: crypto.randomUUID(), usage };
    assert.deepEqual(localStreamChangeSchema.parse(frame), frame);
  }
  assert.deepEqual(agentUsageSchema.parse(turn), turn);
  assert.equal(agentUsageSchema.safeParse(windowOnly).success, false);
  for (const invalid of [
    {}, { used: 1 }, { used: 0, window: 0 }, { ...windowOnly, input: 1 },
    { ...turn, tokensPerSecond: Infinity }, { ...turn, tokensPerSecond: -1 },
    { ...turn, scope: 'unknown' }, { ...legacy, raw: 'private' },
  ]) assert.equal(localAgentUsageSchema.safeParse(invalid).success, false);
});

test('only the agent and explicit toggle are accepted for automatic compaction', () => {
  const command = { op: 'setAutoCompact', agentId: 'codex', enabled: false };
  assert.deepEqual(localCommandSchema.parse(command), command);
  assert.equal(localCommandSchema.safeParse({ ...command, enabled: 1 }).success, false);
  assert.equal(localCommandSchema.safeParse({ ...command, threshold: 1 }).success, false);
});

test('subagent metadata survives task snapshots and stream events on progress/tool', () => {
  const task = {
    id: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    modelId: 'gpt-5',
    agentId: 'codex',
    prompt: 'run subagents',
    createdAt: 1,
    status: 'running',
    events: [
      {
        seq: 1,
        kind: 'progress',
        text: '',
        activity: {
          id: 'a1',
          action: 'tool',
          state: 'running',
          subagent: {
            key: 'sub-1',
            recordedAt: 1700000000000,
            name: 'worker',
            model: 'gpt-5-mini',
            task: 'inspect',
            result: 'done',
            stage: 'spawn',
          },
        },
      },
    ],
    changes: [],
  };
  const snapshot = { userId: 1, revision: 1, agents: [], projects: [], tasks: [task] };
  assert.deepEqual(localSnapshotSchema.parse(snapshot), snapshot);
  assert.deepEqual(localTaskSchema.parse(task), task);
  const change = { taskId: task.id, from: 0, event: task.events[0] };
  assert.deepEqual(localStreamChangeSchema.parse(change), change);

  const legacy = {
    ...task.events[0],
    activity: { id: 'a2', action: 'tool', state: 'completed' },
  };
  assert.deepEqual(
    localStreamChangeSchema.parse({ taskId: task.id, from: 1, event: legacy }),
    { taskId: task.id, from: 1, event: legacy },
  );
  assert.equal(localTaskSchema.safeParse({ ...task, events: [legacy] }).success, true);
});

test('subagent metadata rejects forged placement, overlong values, and unknown fields', () => {
  const task = {
    id: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    modelId: 'gpt-5',
    agentId: 'codex',
    prompt: 'run subagents',
    createdAt: 1,
    status: 'running',
    events: [],
    changes: [],
  };
  const activity = {
    id: 'a1',
    action: 'tool',
    state: 'running',
    subagent: { key: 'sub-1' },
  };
  const event = (kind, action) => ({
    seq: 1,
    kind,
    text: '',
    activity: { ...activity, action },
  });
  assert.equal(localTaskSchema.safeParse({ ...task, events: [event('answer', 'tool')] }).success, false);
  assert.equal(localTaskSchema.safeParse({ ...task, events: [event('progress', 'command')] }).success, false);
  assert.equal(localTaskSchema.safeParse({ ...task, events: [event('output', 'tool')] }).success, false);
  assert.equal(
    localStreamChangeSchema.safeParse({
      taskId: task.id,
      from: 0,
      event: event('answer', 'tool'),
    }).success,
    false,
  );
  const validEvent = event('progress', 'tool');
  for (const subagent of [
    { key: '' },
    { key: 'k'.repeat(65) },
    { key: 'k', name: 'n'.repeat(101) },
    { key: 'k', model: 'm'.repeat(129) },
    { key: 'k', task: 't'.repeat(2001) },
    { key: 'k', result: 'r'.repeat(6001) },
    { key: 'k', stage: 'unknown' },
    { key: 'k', recordedAt: -1 },
    { key: 'k', recordedAt: 1.5 },
    { key: 'k', extra: true },
  ]) {
    const bad = { ...validEvent, activity: { ...validEvent.activity, subagent } };
    assert.equal(localTaskSchema.safeParse({ ...task, events: [bad] }).success, false);
    assert.equal(
      localStreamChangeSchema.safeParse({ taskId: task.id, from: 0, event: bad }).success,
      false,
    );
  }
});
