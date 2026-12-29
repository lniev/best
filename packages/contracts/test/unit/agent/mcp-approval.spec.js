import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  mcpApprovalListSchema,
  mcpApprovalPreviewSchema,
  mcpDecisionSchema,
} from '@best/contracts';

const preview = {
  approvalId: randomUUID(),
  callId: randomUUID(),
  conversationId: randomUUID(),
  assistantId: randomUUID(),
  connectionId: randomUUID(),
  serviceId: randomUUID(),
  toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
  revision: 3,
  service: 'Time',
  name: 'Current time',
  origin: 'https://clock.example.org',
  hasCredential: true,
  modelId: randomUUID(),
  modelName: 'Test model',
  source: { kind: 'direct' },
  arguments: { zones: ['UTC'] },
  phase: 'invoke',
  expiresAt: new Date().toISOString(),
};

test('approval preview distinguishes request from actual result and cannot authorize either', () => {
  const release = {
    ...preview,
    phase: 'release',
    approvalId: randomUUID(),
    source: { kind: 'skill', skill: { id: randomUUID(), version: 2 } },
    output: { time: '12:00' },
  };
  for (const item of [preview, release]) {
    assert.deepEqual(mcpApprovalListSchema.parse({ list: [item] }), {
      list: [item],
    });
    assert.equal(
      mcpDecisionSchema.safeParse({ ...item, decision: 'allow' }).success,
      false,
    );
  }
  for (const item of [
    { ...preview, output: {} },
    { ...preview, phase: 'release' },
    { ...release, output: { nested: { authorization: 'secret' } } },
    { ...release, output: { data: 'x'.repeat(128 * 1024) } },
    { ...preview, arguments: { value: 'x'.repeat(4096) } },
    { ...preview, approvalId: preview.callId },
  ])
    assert.equal(mcpApprovalPreviewSchema.safeParse(item).success, false);
});

test('preview omits URL path, credentials, internal routing and replacement fields', () => {
  for (const extra of [
    { origin: 'https://clock.example.org/path' },
    { origin: 'https://user:secret@clock.example.org' },
    { origin: 'https://clock.example.org?token=demo' },
    { modelName: 'Bearer synthetic-key' },
    { source: { kind: 'direct', skill: {} } },
    { sessionId: randomUUID() },
    { credential: 'demo' },
    { wireName: 'alternate' },
    { bindingKey: 'demo' },
    { command: 'demo' },
  ])
    assert.equal(
      mcpApprovalPreviewSchema.safeParse({ ...preview, ...extra }).success,
      false,
    );
});
