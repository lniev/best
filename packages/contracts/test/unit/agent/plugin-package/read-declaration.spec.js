import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parsePluginManifest,
  pluginPackageReadbackSummary,
  pluginPackageSummary,
  pluginReadDeclarationSchema,
  pluginReadPackageSummary,
  pluginRevisionSummarySchema,
  readPluginToolDeclaration,
  validatePluginPackage,
} from '../../../../dist/index.js';

const month = {
  id: 'month',
  surface: 'workspace',
  kind: 'page',
  source: { type: 'bundle', path: 'ui/month.html' },
};
const slot = { id: 'calendar', label: '本人日历', transport: 'remote' };
const tool = { id: 'listEvents', binding: 'calendar', name: 'list_events' };
const sidebar = { view: 'month' };
const chat = { tools: ['listEvents'] };
const calendar = {
  schemaVersion: 1,
  id: 'calendar-a',
  name: '日历甲',
  packageVersion: '1.0.0',
  views: [month],
  entrypoints: { sidebar, chat },
  mcp: [slot],
  tools: [tool],
};
const bytes = (change) =>
  Buffer.from(JSON.stringify({ ...calendar, ...change }));
const pack = (change) =>
  validatePluginPackage([
    { path: 'plugin.json', kind: 'file', bytes: bytes(change) },
    {
      path: month.source.path,
      kind: 'file',
      bytes: Buffer.from('<main>12 月 25 日，星期五</main>'),
    },
  ]);
const declaration = {
  kind: 'remote-read',
  version: 1,
  mcp: [slot],
  tools: [tool],
  chatTools: chat.tools,
};
const revision = (summary) => ({ state: 'live', source: 'directory', summary });

test('separates the immutable install choice from v1 bytes and returns only detached R3 fields', async () => {
  const p = await pack();
  const before = structuredClone(p);
  const original = pluginPackageSummary(p);
  const confirmed = pluginReadPackageSummary(p);
  assert.deepEqual(original.unsupported, ['chat', 'tools', 'mcp']);
  assert.deepEqual(confirmed, {
    ...original,
    unsupported: [],
    readDeclaration: declaration,
  });
  assert.equal(readPluginToolDeclaration(revision(original)), null);
  assert.equal(
    readPluginToolDeclaration(revision({ ...original, unsupported: [] })),
    null,
  );
  assert.deepEqual(pluginPackageReadbackSummary(p, original), original);
  assert.deepEqual(pluginPackageReadbackSummary(p, confirmed), confirmed);
  const result = readPluginToolDeclaration(revision(confirmed));
  assert.deepEqual(result, { kind: 'remote-read', tools: [tool], mcp: [slot] });
  result.mcp[0].label = 'changed';
  result.tools.length = 0;
  assert.deepEqual(confirmed.readDeclaration, declaration);
  assert.deepEqual(p, before);
});

test('preserves presentation order and distinguishes equal names on different remote slots', async () => {
  const mcp = [slot, { ...slot, id: 'other' }];
  const tools = [tool, { ...tool, id: 'otherEvents', binding: 'other' }];
  const chatTools = ['otherEvents', 'listEvents'];
  const p = await pack({
    mcp,
    tools,
    entrypoints: { sidebar, chat: { tools: chatTools } },
  });
  const summary = pluginReadPackageSummary(p);
  assert.deepEqual(summary.readDeclaration, {
    ...declaration,
    tools,
    mcp,
    chatTools,
  });
  for (const key of ['mcp', 'tools', 'chatTools']) {
    const changed = structuredClone(summary);
    changed.readDeclaration[key].reverse();
    assert.throws(() => pluginPackageReadbackSummary(p, changed));
  }
});

test('rejects duplicate or unclaimed declarations without changing legacy parsing', async () => {
  for (const change of [
    { tools: [tool, { ...tool, id: 'tomorrow', name: 'next' }] },
    { mcp: [slot, { ...slot, id: 'unused' }] },
    {
      tools: [tool, { ...tool, id: 'duplicate' }],
      entrypoints: { sidebar, chat: { tools: ['listEvents', 'duplicate'] } },
    },
    { entrypoints: { sidebar } },
    { entrypoints: undefined },
    { entrypoints: { sidebar, chat: { ...chat, panels: ['month'] } } },
    { views: [month, { ...month, id: 'msg', surface: 'message' }] },
    {
      skills: [
        { id: 'agenda', path: 'skills/agenda', requiresTools: ['listEvents'] },
      ],
    },
    { sdkMajor: 2 },
  ]) {
    const p = await pack(change);
    assert.ok(p.installable);
    const old = pluginPackageSummary(p);
    assert.throws(() => pluginReadPackageSummary(p));
    assert.deepEqual(pluginPackageReadbackSummary(p, old), old);
  }
});

test('checks actual remote slots, logical IDs and strict fields, never self-reported permissions', () => {
  for (const change of [
    { mcp: [] },
    { mcp: [slot, slot] },
    { mcp: [{ ...slot, transport: 'stdio' }] },
    { mcp: [{ ...slot, connectionId: 'chosen' }] },
    { tools: [] },
    { tools: [tool, tool] },
    { tools: [{ ...tool, readOnlyHint: true }] },
    { tools: [{ ...tool, name: 'bad name' }] },
    {
      tools: [{ ...tool, binding: 'site' }],
      bindings: [{ id: 'site', kind: 'page', label: '网页' }],
    },
    { entrypoints: { sidebar, chat: { tools: ['list_events'] } } },
    { entrypoints: { sidebar, chat: { tools: ['listEvents', 'listEvents'] } } },
    { readSupport: 'remote-read-v1' },
  ])
    assert.throws(() => parsePluginManifest(bytes(change)));
});

test('does not manufacture a static entry for a tools-only chat or a blocked host', async () => {
  for (const change of [
    { entrypoints: { chat } },
    { minHostVersion: '99.0.0' },
    {
      views: [{ ...month, requiresService: 'local' }],
      services: [
        {
          id: 'local',
          kind: 'web',
          target: 'darwin-arm64',
          entry: 'services/app',
        },
      ],
    },
  ]) {
    const p = await pack(change);
    assert.equal(p.installable, false);
    assert.throws(() => pluginReadPackageSummary(p));
  }
});

test('retains an existing reachable chat-only SDK panel without granting a sidebar or additional actions', async () => {
  const p = await pack({
    sdkMajor: 1,
    hostedOperations: [{ target: 'math.squares' }],
    permissions: [
      { view: 'month', action: 'services.call', target: 'math.squares' },
    ],
    entrypoints: { chat: { ...chat, panels: ['month'] } },
  });
  const summary = pluginReadPackageSummary(p);
  assert.equal(summary.kind, 'chat');
  assert.equal(summary.sidebarView, null);
  assert.deepEqual(summary.openViews, []);
  assert.deepEqual(summary.sdk, p.sdk);
  assert.deepEqual(summary.requestedPermissions, p.manifest.permissions);
  assert.deepEqual(summary.readDeclaration, declaration);
});

test('rejects malformed projections, conflicting features and unsupported revisions before returning R3 data', async () => {
  const valid = pluginReadPackageSummary(await pack());
  for (const change of [
    { version: 2 },
    { kind: 'read' },
    { granted: true },
    { chatTools: [] },
    { chatTools: ['list_events'] },
    { chatTools: ['listEvents', 'listEvents'] },
    { tools: [] },
    { tools: [tool, tool] },
    { tools: [{ ...tool, enabled: true }] },
    { tools: [{ ...tool, binding: 'other' }] },
    { mcp: [] },
    { mcp: [slot, slot] },
    { mcp: [{ ...slot, transport: 'local' }] },
  ]) {
    const bad = { ...declaration, ...change };
    assert.equal(pluginReadDeclarationSchema.safeParse(bad).success, false);
    assert.equal(
      readPluginToolDeclaration(revision({ ...valid, readDeclaration: bad })),
      null,
    );
  }
  for (const change of [
    { kind: 'app' },
    { kind: 'chat' },
    { openViews: [] },
    { unsupported: ['tools'] },
    { unsupported: ['mcp'] },
    { unsupported: ['chat'] },
    {
      requestedPermissions: [
        { view: 'month', action: 'pages.open', target: 'site' },
      ],
    },
    { readDeclaration: null },
    { enabled: true },
  ]) {
    const bad = { ...valid, ...change };
    assert.equal(pluginRevisionSummarySchema.safeParse(bad).success, false);
    assert.equal(readPluginToolDeclaration(revision(bad)), null);
  }
  for (const change of [
    { state: 'staged' },
    { state: 'retired' },
    { source: 'url' },
  ])
    assert.equal(
      readPluginToolDeclaration({ ...revision(valid), ...change }),
      null,
    );
});

test('verifies all installed fields even when JSONB changes key order', async () => {
  const p = await pack();
  const summary = pluginReadPackageSummary(p);
  const reordered = JSON.parse(
    JSON.stringify(summary, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse())
        : value,
    ),
  );
  assert.deepEqual(pluginPackageReadbackSummary(p, reordered), summary);
  for (const change of [
    { name: '另一个日历' },
    {
      readDeclaration: { ...declaration, tools: [{ ...tool, name: 'other' }] },
    },
    { readDeclaration: { ...declaration, mcp: [{ ...slot, label: '其他' }] } },
    { unsupported: ['host'] },
    { readDeclaration: undefined },
  ])
    assert.throws(() =>
      pluginPackageReadbackSummary(p, { ...summary, ...change }),
    );
});
