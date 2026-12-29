import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workbenchLayoutSchema } from '@best/contracts';

test('workbench layouts accept optional cloud conversation and project IDs only', () => {
  const layout = { side: 'hidden', width: 360, height: 224, tabs: [] };
  const conversationId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const grouped = { ...layout, cloudProjects: { [conversationId]: projectId } };
  assert.deepEqual(workbenchLayoutSchema.parse(layout), layout);
  assert.deepEqual(workbenchLayoutSchema.parse(grouped), grouped);
  for (const cloudProjects of [
    { draft: projectId },
    { [conversationId]: '/private/work' },
    { [conversationId]: { projectId, authorized: true } },
  ]) {
    assert.equal(workbenchLayoutSchema.safeParse({ ...layout, cloudProjects }).success, false);
  }
});
