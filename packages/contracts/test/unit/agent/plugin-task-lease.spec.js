import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ErrorCode,
  PLUGIN_TASK_BUSY,
  PLUGIN_TASK_LEASE_MS,
  PLUGIN_TASK_LEASE_RENEW_MS,
  pluginParamsSchema,
  pluginTaskBusyResponseSchema,
  pluginTaskLeaseSchema,
  renewPluginTaskLeaseSchema,
  successResponseSchema,
} from '../../../dist/index.js';

const installationId = 'aa967e8a-bd4e-4808-a410-5de20d110846';
const revisionId = 'cfbccc3b-177b-4ccd-a5ad-a4f4d853abab';
const request = { expectedVersion: 7, revisionId };
const lease = {
  userId: 8,
  installationId,
  version: 7,
  revisionId,
  leaseMs: 15000,
};

test('task lease separates the installation route and the revision check', () => {
  assert.deepEqual(pluginParamsSchema.parse({ installationId }), {
    installationId,
  });
  assert.deepEqual(renewPluginTaskLeaseSchema.parse(request), request);
  for (const extra of [
    { installationId },
    { userId: lease.userId },
    { operationId: revisionId },
    { expectedRevisionId: revisionId },
    { leaseMs: 15000 },
    { now: 100 },
    { release: true },
  ]) {
    assert.equal(
      renewPluginTaskLeaseSchema.safeParse({ ...request, ...extra }).success,
      false,
    );
  }
});

test('task lease requires exact UUIDs and positive database integers', () => {
  for (const id of [
    null,
    undefined,
    'local',
    revisionId.toUpperCase(),
    revisionId.replace('-4', '-1'),
  ]) {
    assert.equal(
      pluginParamsSchema.safeParse({ installationId: id }).success,
      false,
    );
    assert.equal(
      renewPluginTaskLeaseSchema.safeParse({ ...request, revisionId: id })
        .success,
      false,
    );
    for (const key of ['installationId', 'revisionId']) {
      assert.equal(
        pluginTaskLeaseSchema.safeParse({ ...lease, [key]: id }).success,
        false,
      );
    }
  }
  for (const value of [undefined, null, '7', -1, 0, 1.5, 2147483648]) {
    assert.equal(
      renewPluginTaskLeaseSchema.safeParse({
        ...request,
        expectedVersion: value,
      }).success,
      false,
    );
    for (const key of ['userId', 'version']) {
      assert.equal(
        pluginTaskLeaseSchema.safeParse({ ...lease, [key]: value }).success,
        false,
      );
    }
  }
  for (const expectedVersion of [1, 2147483647]) {
    renewPluginTaskLeaseSchema.parse({ ...request, expectedVersion });
    pluginTaskLeaseSchema.parse({ ...lease, version: expectedVersion });
  }
});

test('task lease excludes task, device, payload and occupancy details in both directions', () => {
  for (const key of [
    'deviceId',
    'taskId',
    'progress',
    'fileName',
    'path',
    'content',
    'params',
    'result',
    'conversationId',
    'messageId',
    'taskBusyUntil',
    'holders',
    'expiresAt',
  ]) {
    assert.equal(
      renewPluginTaskLeaseSchema.safeParse({ ...request, [key]: null }).success,
      false,
      key,
    );
    assert.equal(
      pluginTaskLeaseSchema.safeParse({ ...lease, [key]: null }).success,
      false,
      key,
    );
  }
});

test('task lease round-trips the fixed duration through the success envelope', () => {
  assert.equal(PLUGIN_TASK_LEASE_RENEW_MS, 5000);
  assert.equal(PLUGIN_TASK_LEASE_MS, 15000);
  const schema = successResponseSchema(pluginTaskLeaseSchema);
  const wire = { code: 0, message: 'ok', data: lease, requestId: 'lease' };
  assert.deepEqual(schema.parse(JSON.parse(JSON.stringify(wire))), wire);
  for (const leaseMs of [undefined, null, 0, 14999, 15001, '15000']) {
    assert.equal(
      schema.safeParse({ ...wire, data: { ...lease, leaseMs } }).success,
      false,
    );
  }
});

test('upgrade occupancy is distinct from stale revisions and discloses no holder', () => {
  const busy = {
    code: 40001,
    message: '任务结束后可能还需等待约 15 秒。',
    data: null,
    requestId: 'upgrade',
  };
  assert.equal(PLUGIN_TASK_BUSY, busy.code);
  assert.deepEqual(pluginTaskBusyResponseSchema.parse(busy), busy);
  for (const change of [
    { code: ErrorCode.CONFLICT },
    { code: 0 },
    { code: '40001' },
    { data: lease },
    { requestId: '' },
    { message: '' },
    { deviceId: 'other' },
    { errors: [] },
  ]) {
    assert.equal(
      pluginTaskBusyResponseSchema.safeParse({ ...busy, ...change }).success,
      false,
    );
  }
});
