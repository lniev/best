import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cloudComputerDeviceListSchema,
  cloudDeviceActionSchema,
  cloudProjectDeviceSchema,
  cloudProjectFileActionSchema,
  cloudProjectRequestSchema,
} from '@best/contracts';

test('a private project channel binds one conversation and never enters device discovery', () => {
  const deviceId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const device = { kind: 'project', id: deviceId, name: '项目文件', conversationId };
  assert.deepEqual(cloudProjectDeviceSchema.parse(device), device);
  assert.equal(cloudComputerDeviceListSchema.safeParse({ list: [device] }).success, false);
  const open = { op: 'open', userId: 1, deviceId, projectId, conversationId };
  assert.deepEqual(cloudProjectRequestSchema.parse(open), open);
  assert.equal(cloudProjectRequestSchema.safeParse({ ...open, projectId: '../' }).success, false);
  assert.equal(cloudProjectRequestSchema.safeParse({ ...open, op: 'close' }).success, false);
  assert.ok(cloudProjectRequestSchema.safeParse({ op: 'close', deviceId }).success);
});

test('a project file action allows only name search and relative text ranges', () => {
  const read = { fileOp: 'read', path: 'src/a.ts', startLine: 1, endLine: 2 };
  assert.deepEqual(cloudDeviceActionSchema.parse(read), read);
  assert.ok(cloudDeviceActionSchema.safeParse({ fileOp: 'search', query: '' }).success);
  for (const invalid of [
    { fileOp: 'write', path: 'a.ts' },
    { fileOp: 'search', query: 'x', path: 'a' },
    { ...read, startLine: 0 },
    { ...read, endLine: 1, startLine: 2 },
    { ...read, projectId: crypto.randomUUID() },
    ...['/tmp/a', '../a', 'a/../../b', 'a/.env', 'a//b', 'C:\\a'].map((path) => ({ ...read, path })),
  ]) {
    assert.equal(cloudProjectFileActionSchema.safeParse(invalid).success, false);
  }
});
