import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentUsageSchema,
  localAgentUsageSchema,
  localCommandSchema,
  localStreamChangeSchema,
} from '@best/contracts';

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
