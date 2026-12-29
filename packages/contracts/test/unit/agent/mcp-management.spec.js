import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  deleteMcpConnectionQuerySchema,
  mcpConnectionListSchema,
  mcpConnectionParamsSchema,
  mcpCredentialReplaceSchema,
  mcpEnabledChangeSchema,
  mcpRemoteReplaceSchema,
  mcpRevisionSchema,
  mcpToolChangeSchema,
} from '../../../dist/index.js';

const at = { expectedRevision: 2 };
const connectionId = randomUUID();
const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
const target = { label: 'Clock', endpoint: 'https://clock.example.org/mcp' };

test('scopes strict management commands to the path and signed identity', () => {
  for (const [schema, input] of [
    [mcpConnectionParamsSchema, { connectionId }],
    [mcpRemoteReplaceSchema, { ...target, ...at }],
    [mcpRevisionSchema, at],
    [mcpEnabledChangeSchema, { ...at, enabled: true }],
    [mcpToolChangeSchema, { ...at, toolId, enabled: false }],
    [mcpCredentialReplaceSchema, { ...at, credential: null }],
    [mcpCredentialReplaceSchema, { ...at, credential: 'fixture-only' }],
  ]) {
    assert.deepEqual(schema.parse(input), input);
    for (const key of [
      'userId',
      'device',
      'method',
      'scope',
      'wireName',
      'command',
    ]) {
      assert.ok(!schema.safeParse({ ...input, [key]: 'extra' }).success);
    }
  }
  assert.ok(
    !mcpRemoteReplaceSchema.safeParse({ ...at, label: 'Clock' }).success,
  );
  assert.ok(!mcpCredentialReplaceSchema.safeParse(at).success);
  assert.ok(
    !mcpCredentialReplaceSchema.safeParse({ ...at, credential: '' }).success,
  );
  assert.ok(
    !mcpToolChangeSchema.safeParse({ ...at, toolId: 'convert', enabled: true })
      .success,
  );
});

test('accepts canonical positive revisions and coerces only the delete query', () => {
  assert.deepEqual(
    deleteMcpConnectionQuerySchema.parse({ expectedRevision: '2' }),
    at,
  );
  for (const expectedRevision of [
    '01',
    '0',
    '+1',
    '1e2',
    '2.0',
    '2147483648',
    ['1'],
    null,
    true,
  ]) {
    assert.ok(
      !deleteMcpConnectionQuerySchema.safeParse({ expectedRevision }).success,
    );
  }
  for (const expectedRevision of ['2', 0, 1.5, 2147483648]) {
    assert.ok(!mcpRevisionSchema.safeParse({ expectedRevision }).success);
  }
});

test('never exposes connection secrets as a list summary', () => {
  const item = {
    connectionId,
    serviceId: randomUUID(),
    label: target.label,
    transport: 'streamable-http',
    revision: 2,
    status: 'disconnected',
    enabled: true,
    hasCredential: true,
  };
  assert.deepEqual(mcpConnectionListSchema.parse({ list: [item] }), {
    list: [item],
  });
  for (const extra of [
    { transport: 'stdio' },
    { endpoint: target.endpoint },
    { credential: 'fixture-only' },
    { userId: 1 },
  ]) {
    assert.ok(
      !mcpConnectionListSchema.safeParse({ list: [{ ...item, ...extra }] })
        .success,
    );
  }
});
