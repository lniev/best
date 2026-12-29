import { it, expect } from 'vitest';
import {
  automationSpecSchema,
  automationDeviceCommandSchema,
} from '@best/contracts';
import { randomUUID } from 'node:crypto';
import { nextRun } from '../../../../../src/modules/agent/automation/schedule.js';

const sample = automationSpecSchema.parse({
  name: '学习',
  kind: 'learn',
  prompt: '讲一个概念',
  time: '08:30',
  timezone: 'Asia/Shanghai',
  cycle: 'daily',
  weekday: 1,
  executor: 'cloud',
  action: 'none',
  storage: 'cloud',
  catchUp: true,
});
it('does not schedule the same tick twice and skips the weekend in the selected timezone', () => {
  const friday = new Date('2026-12-25T00:30:00.000Z');
  expect(nextRun(sample, friday).toISOString()).toBe(
    '2026-12-26T00:30:00.000Z',
  );
  expect(nextRun({ ...sample, cycle: 'weekdays' }, friday).toISOString()).toBe(
    '2026-12-28T00:30:00.000Z',
  );
  expect(
    nextRun({ ...sample, cycle: 'weekly', weekday: 7 }, friday).toISOString(),
  ).toBe('2026-12-27T00:30:00.000Z');
  expect(
    nextRun({ ...sample, timezone: 'America/New_York' }, friday).toISOString(),
  ).toBe('2026-12-25T13:30:00.000Z');
});
it('validates the executor, local binding, time and read sources before queueing', () => {
  const local = {
    ...sample,
    executor: 'desktop',
    projectId: randomUUID(),
    deviceId: randomUUID(),
    agentId: 'codex',
    storage: 'project',
  };
  expect(automationSpecSchema.safeParse(local).success).toBe(true);
  for (const v of [
    { ...local, deviceId: undefined },
    { ...local, executor: 'cloud' },
    { ...local, storage: 'cloud' },
    { ...local, fileIds: [randomUUID()] },
    { ...sample, time: '25:01' },
    { ...sample, timezone: 'bad/zone' },
  ]) {
    expect(automationSpecSchema.safeParse(v).success).toBe(false);
  }
});
it('rejects forged cloud file references or contradictory finish reports', () => {
  const base = {
    op: 'finish',
    deviceId: randomUUID(),
    id: randomUUID(),
    token: randomUUID(),
  };
  const output = { title: '学习', summary: '要点', body: '例子', alert: false };
  for (const v of [
    base,
    { ...base, output, error: '错误' },
    { ...base, output: { ...output, fileId: randomUUID() } },
  ])
    expect(automationDeviceCommandSchema.safeParse(v).success).toBe(false);
});
