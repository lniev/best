import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createSkillSchema,
  skillSummarySchema,
  skillToolListSchema,
  updateSkillSchema,
} from '@best/contracts';
import {
  exportSkillPackage,
  previewSkillPackage,
} from '@best/contracts/skill-package';

const tool = 'desk.tickets.summary@1';
const markdown = {
  path: 'SKILL.md',
  content: '---\nname: weekly\ndescription: 周报\n---\n  保留缩进\r\n',
};
const reference = { path: 'references/scope.md', content: '范围' };

test('legacy drafts keep their original defaults and PATCH distinguishes omissions from clearing', () => {
  const input = { name: '周报', slug: 'weekly', instructions: '整理工单' };
  assert.deepEqual(createSkillSchema.parse(input), {
    ...input,
    description: '',
    enabled: true,
    autoTrigger: false,
  });
  const patch = { expectedVersion: 1, references: [] };
  assert.deepEqual(updateSkillSchema.parse(patch), patch);
  assert.equal(
    updateSkillSchema.safeParse({ expectedVersion: 1 }).success,
    false,
  );
  assert.equal(
    createSkillSchema.safeParse({
      ...input,
      requires: [tool],
      optional: [tool],
    }).success,
    false,
  );
});

test('export and reimport preserve text and dependencies while resetting cloud identity and consent', () => {
  const draft = {
    name: '周报',
    slug: 'weekly',
    description: '汇总本周',
    instructions: '  工'.repeat(8_001) + '\r\n',
    sourceVersion: '1.0',
    requires: [tool],
    references: [reference],
    enabled: true,
    autoTrigger: false,
  };
  const skill = {
    ...draft,
    id: '2bf58404-1ee1-48c7-b01f-fcf69d934005',
    version: 7,
    enabled: false,
    autoTrigger: true,
  };
  assert.equal(skillSummarySchema.safeParse(skill).success, false);
  const result = exportSkillPackage(skill);
  assert.equal(result.ok, true);
  assert.deepEqual(previewSkillPackage(result.value), {
    ok: true,
    value: { draft, exceedsTurnLimit: true },
  });
});

test('ambiguous YAML and unsupported metadata fail without disclosing the input', () => {
  for (const line of [
    'name: second',
    'metadata: &data {}',
    'metadata: !!map {}',
    'allowed-tools: shell',
  ]) {
    const content = markdown.content.replace(
      'name: weekly',
      'name: weekly\n' + line,
    );
    assert.deepEqual(
      previewSkillPackage({ files: [{ ...markdown, content }] }),
      {
        ok: false,
        code: 'invalid-front-matter',
      },
    );
  }
});

test('best.json rejects duplicate keys, imprecise versions and overlapping tool groups', () => {
  for (const content of [
    '{"schemaVersion":2,"schemaVersion":1}',
    '{"schemaVersion":1.00000000000000001}',
    JSON.stringify({ schemaVersion: 1, requires: [tool], optional: [tool] }),
    JSON.stringify({ schemaVersion: 1, userId: 42 }),
  ]) {
    assert.deepEqual(
      previewSkillPackage({
        files: [markdown, { path: 'best.json', content }],
      }),
      {
        ok: false,
        code: 'invalid-manifest',
      },
    );
  }
});

test('reference paths are exact, unique and bounded in UTF-8 bytes', () => {
  const preview = (...files) =>
    previewSkillPackage({ files: [markdown, ...files] });
  assert.equal(preview({ ...reference, content: '中'.repeat(2_000) }).ok, true);
  for (const files of [
    [reference, reference],
    [{ ...reference, path: 'references/../scope.md' }],
    [{ ...reference, content: '中'.repeat(2_001) }],
  ]) {
    assert.deepEqual(preview(...files), { ok: false, code: 'invalid-files' });
  }
});

test('tool discovery exposes only read-only descriptors without identity or credentials', () => {
  const item = {
    id: tool,
    name: '汇总',
    description: '统计本人可见工单',
    effect: 'read',
    status: 'disconnected',
  };
  assert.deepEqual(skillToolListSchema.parse({ list: [item] }).list, [item]);
  for (const extra of [
    { effect: 'write' },
    { userId: 42 },
    { token: 'synthetic' },
  ]) {
    assert.equal(
      skillToolListSchema.safeParse({ list: [{ ...item, ...extra }] }).success,
      false,
    );
  }
});
