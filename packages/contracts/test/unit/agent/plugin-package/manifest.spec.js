import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  comparePluginVersions,
  findPluginPackageEntry,
  hasPluginPackageView,
  parsePluginManifest,
  pluginPackageSummary,
  PluginPackageError,
  validatePluginPackage,
} from '../../../../dist/index.js';

const main = {
  id: 'main',
  surface: 'workspace',
  kind: 'page',
  source: { type: 'bundle', path: 'ui/index.html' },
};
const minimal = {
  schemaVersion: 1,
  id: 'text-counter',
  name: '字数统计',
  packageVersion: '1.0.0',
  views: [main],
};
const sidebar = { view: 'main' };
const card = {
  id: 'agenda',
  surface: 'message',
  kind: 'declarative',
  component: 'summaryCard',
  openView: 'main',
};
const calendar = {
  ...minimal,
  views: [main, card],
  mcp: [{ id: 'calendarData', label: '日程查询', transport: 'remote' }],
  tools: [{ id: 'listEvents', binding: 'calendarData', name: 'list_events' }],
  entrypoints: {
    sidebar,
    chat: { tools: ['listEvents'], cards: ['agenda'], panels: ['main'] },
  },
  permissions: [{ view: 'agenda', action: 'views.open', target: 'main' }],
};
const file = (path, text) => ({ path, bytes: Buffer.from(text), kind: 'file' });
const preview = (m) =>
  validatePluginPackage([
    file('plugin.json', JSON.stringify(m)),
    file('ui/index.html', '<p>你好</p>'),
  ]);
const parse = (m) => parsePluginManifest(Buffer.from(JSON.stringify(m)));
const invalid = (m, code) =>
  assert.throws(
    () => parse(m),
    (e) => e instanceof PluginPackageError && (!code || e.code === code),
  );

test('parses strict raw JSON, including escaped keys and integers before rounding', () => {
  const text = JSON.stringify(minimal);
  const bad = [
    text.replace('"id"', '"\\u0069d":"x","id"'),
    text.replace('"type"', '"type":"bundle","type"'),
    text.replace('"source"', '"source":{},"sour\\u0063e"'),
    text.replace('"schemaVersion":1', '"schemaVersion":1.00000000000000001'),
    text.replace('"schemaVersion":1', '"schemaVersion":1e0'),
    text.replace('"schemaVersion"', '"__proto__":{},"schemaVersion"'),
    text + '{}',
    text + '//comment',
    '['.repeat(30) + ']'.repeat(30),
  ];
  for (const raw of bad)
    assert.throws(
      () => parsePluginManifest(Buffer.from(raw)),
      PluginPackageError,
    );
  assert.deepEqual(
    parse({ ...minimal, description: 'a\\"b { "id": 3 } 😀' }).views,
    [main],
  );
  for (const data of [
    { schemaVersion: 2 },
    { name: '\u202e坏包' },
    { id: '../test' },
    { packageVersion: '2.0' },
    { packageVersion: '1.0.0-beta' },
    { version: 3 },
    { views: [] },
    { entrypoints: {} },
    { views: [{ ...main, command: 'install' }] },
    { views: [{ ...main, source: { ...main.source, url: 'external' } }] },
    { views: [main, main] },
    { entrypoints: { sidebar: { ...sidebar, pinned: true } } },
    { entrypoints: { sidebar: { view: 'missing' } } },
    { entrypoints: { chat: {} } },
    { entrypoints: { chat: { tools: [] } } },
  ])
    invalid({ ...minimal, ...data });
});

test('legacy, App, Chat and Hybrid do not infer authority or sidebar placement', async () => {
  const legacy = await preview(minimal);
  assert.deepEqual(legacy.entries, [{ view: 'main', path: 'ui/index.html' }]);
  assert.equal(legacy.sidebar, null);
  assert.equal(legacy.kind, 'legacy');
  const app = await preview({ ...minimal, entrypoints: { sidebar } });
  assert.equal(app.kind, 'app');
  assert.deepEqual(app.sidebar, legacy.entries[0]);
  const hybrid = await preview({ ...calendar, sdkMajor: 9 });
  assert.equal(hybrid.kind, 'hybrid');
  assert.equal(hybrid.installable, true);
  assert.deepEqual(hybrid.entries, legacy.entries);
  assert.deepEqual(hybrid.unsupported, [
    'chat',
    'sdk',
    'declarative',
    'tools',
    'mcp',
    'permissions',
  ]);
  const chat = await preview({
    ...calendar,
    entrypoints: { chat: calendar.entrypoints.chat },
  });
  assert.equal(chat.kind, 'chat');
  assert.equal(chat.installable, false);
  assert.equal(chat.sidebar, null);
  assert.deepEqual(chat.entries, []);
});

test('entrypoints and logical dependencies must resolve in the correct namespace', () => {
  for (const chat of [
    { tools: ['list_events'] },
    { tools: ['listEvents', 'listEvents'] },
    { cards: ['agenda'] },
    { panels: ['agenda'] },
    { cards: ['main'] },
    { panels: ['notFound'] },
  ])
    invalid({ ...calendar, entrypoints: { chat } });
  invalid({ ...calendar, entrypoints: { sidebar: { view: 'agenda' } } });
  invalid({ ...calendar, views: [main, { ...card, openView: 'missing' }] });
  invalid({ ...calendar, views: [main, { ...card, component: 'custom' }] });
  invalid({ ...calendar, mcp: [] });
  invalid({
    ...calendar,
    skills: [
      { id: 'explain', path: 'skills/explain', requiresTools: ['unknown'] },
    ],
  });
  invalid({ ...calendar, skills: [{ id: 'explain', path: 'skills/../file' }] });
  invalid({ ...calendar, tools: [...calendar.tools, ...calendar.tools] });
  invalid({
    ...calendar,
    permissions: [...calendar.permissions, ...calendar.permissions],
  });
  invalid({
    ...minimal,
    views: [main, { ...main, id: 'other' }],
    permissions: [
      { view: 'main', action: 'views.open', target: 'other' },
      { view: 'other', action: 'views.open', target: 'main' },
    ],
  });
});

test('compares numeric segments and makes an unsupported minimum host preview-only', async () => {
  assert.ok(comparePluginVersions('0.10.0', '0.9.999') > 0);
  assert.equal(comparePluginVersions('01.02.03', '1.2.3'), 0);
  assert.throws(
    () => comparePluginVersions('0.1.x', '0.1.0'),
    PluginPackageError,
  );
  const p = await preview({
    ...minimal,
    entrypoints: { sidebar },
    minHostVersion: '1.0.1',
  });
  assert.deepEqual(p.unsupported, ['host']);
  assert.equal(p.sidebar, null);
  assert.equal(p.installable, false);
  assert.deepEqual(p.entries, []);
});

const local = { ...main, id: 'local', requiresService: 'reader' };
const progress = {
  ...card,
  id: 'progress',
  component: 'taskCard',
  openView: 'local',
};
const compare = {
  id: 'compare',
  inputScope: 'pair',
  mode: 'task',
  result: 'localRef',
  progressView: 'progress',
};
const reader = {
  id: 'reader',
  kind: 'file',
  target: 'darwin-arm64',
  entry: 'services/reader',
  operations: [compare],
};
const doc = {
  ...minimal,
  views: [local, progress],
  sdkMajor: 1,
  services: [reader],
  fileScopes: [
    { id: 'pair', mode: 'read', extensions: ['.md', '.txt'], count: 2 },
  ],
  permissions: [
    { view: 'progress', action: 'views.open', target: 'local' },
    { view: 'local', action: 'services.start', target: 'reader' },
    { view: 'local', action: 'files.selectRead', target: 'pair' },
    ...[
      'services.call',
      'tasks.observe',
      'tasks.cancel',
      'tasks.readResult',
    ].map((action) => ({ view: 'local', action, target: 'reader.compare' })),
  ],
};

test('file service operations, progress cards and per-view permissions are declarations only', async () => {
  assert.deepEqual(parse(doc), doc);
  const p = await preview(doc);
  assert.equal(p.installable, false);
  assert.deepEqual(p.unsupported, [
    'chat',
    'sdk',
    'service',
    'declarative',
    'files',
    'permissions',
  ]);
  const split = await preview({ ...doc, views: [main, local, progress] });
  assert.deepEqual(split.entries, [{ view: 'main', path: 'ui/index.html' }]);
  for (const operations of [
    ['compare'],
    [compare, compare],
    [{ ...compare, inputScope: 'missing' }],
    [{ ...compare, progressView: 'local' }],
  ]) {
    invalid({ ...doc, services: [{ ...reader, operations }] });
  }
  for (const entry of [
    '../reader',
    'services/../../app',
    'ui/main.js',
    'services//run',
  ])
    invalid({ ...doc, services: [{ ...reader, entry }] });
  for (const grant of [
    { target: 'reader.missing' },
    { view: 'missing' },
    { action: 'shell.exec' },
    { target: '*' },
  ])
    invalid({ ...doc, permissions: [{ ...doc.permissions.at(-1), ...grant }] });
});

test('deployed and local web routes cannot select a host, service or command', async () => {
  const web = {
    ...minimal,
    views: [
      {
        ...main,
        source: { type: 'service', service: 'app', path: '/' },
        requiresService: 'app',
      },
    ],
    services: [
      { id: 'app', kind: 'web', target: 'darwin-arm64', entry: 'services/app' },
    ],
    permissions: ['pages.open', 'services.start'].map((action) => ({
      view: 'main',
      action,
      target: 'app',
    })),
  };
  const deployed = {
    ...minimal,
    views: [
      {
        ...main,
        source: { type: 'deployed', binding: 'online', path: '/compare' },
      },
    ],
    bindings: [{ id: 'online', kind: 'page', label: '在线' }],
    permissions: [{ view: 'main', action: 'pages.open', target: 'online' }],
  };
  for (const m of [web, deployed]) {
    const p = await validatePluginPackage([
      file('plugin.json', JSON.stringify(m)),
    ]);
    assert.equal(p.installable, false);
    for (const path of [
      '//host',
      '/a/../b',
      '/%2e/',
      '/\\host',
      'file:///tmp',
      '/a?b',
      '/a#b',
    ]) {
      invalid({
        ...m,
        views: [{ ...m.views[0], source: { ...m.views[0].source, path } }],
      });
    }
  }
  invalid({ ...web, views: [{ ...web.views[0], requiresService: 'other' }] });
  invalid({ ...web, services: [{ ...web.services[0], command: 'run' }] });
  invalid({ ...deployed, bindings: [] });
});

const hosted = { target: 'math.squares' };
const grant = (view, action) => ({ view, action, target: hosted.target });
const actions = (view) =>
  ['services.call', 'tasks.observe', 'tasks.readResult', 'tasks.cancel'].map(
    (action) => grant(view, action),
  );
const sdkApp = {
  ...minimal,
  id: 'numbers',
  entrypoints: { sidebar },
  sdkMajor: 1,
  hostedOperations: [hosted],
  permissions: actions('main'),
};
const panel = {
  ...main,
  id: 'detail',
  source: { type: 'bundle', path: 'ui/detail.html' },
};
const taskCard = { ...progress, openView: panel.id };
const chat = { cards: [taskCard.id], panels: [panel.id] };
const link = { view: taskCard.id, action: 'views.open', target: panel.id };
const hybrid = {
  ...sdkApp,
  views: [main, panel, taskCard],
  entrypoints: { sidebar, chat },
  hostedOperations: [{ ...hosted, progressView: taskCard.id }],
  permissions: [...actions('main'), ...actions(panel.id), link],
};
const chatOnly = {
  ...hybrid,
  views: [panel, taskCard],
  entrypoints: { chat },
  permissions: [...actions(panel.id), link],
};
const hostedPreview = (m) =>
  validatePluginPackage([
    file('plugin.json', JSON.stringify(m)),
    ...m.views
      .filter((v) => v.source?.type === 'bundle')
      .map((v) => file(v.source.path, '<main>计算</main>')),
  ]);

test('uses only explicit hosted declarations and preserves historic metadata and permissionless entries', async () => {
  for (const original of [
    minimal,
    { ...minimal, entrypoints: { sidebar } },
    { ...calendar, sdkMajor: 1 },
    { ...doc, views: [main, local, progress] },
  ]) {
    const p = await preview(original);
    assert.ok(p.installable);
    assert.ok(!('sdk' in p) && !('panelEntries' in p));
    const historical = {
      name: original.name,
      kind: p.kind,
      sidebarView: p.sidebar?.view ?? null,
      openViews: ['main'],
      requestedPermissions: original.permissions ?? [],
      unsupported: p.unsupported,
    };
    assert.deepEqual(pluginPackageSummary(p), historical);
    assert.equal(
      JSON.stringify(pluginPackageSummary(p)),
      JSON.stringify(historical),
    );
  }
  const historic = {
    ...doc,
    views: [main, { ...local, requiresService: 'math' }, progress],
    services: [
      { ...reader, id: 'math', operations: [{ ...compare, id: 'squares' }] },
    ],
    permissions: [grant('local', 'services.call')],
  };
  const p = await preview(historic);
  assert.equal(p.sdk, undefined);
  assert.deepEqual(p.entries, [{ view: 'main', path: 'ui/index.html' }]);
  assert.deepEqual(p.unsupported, [
    'chat',
    'sdk',
    'service',
    'declarative',
    'files',
    'permissions',
  ]);
});

test('resolves a declared SDK app without package ID exceptions or implicit grants', async () => {
  for (const id of ['numbers', 'another-package', 'text-counter']) {
    const p = await hostedPreview({
      ...sdkApp,
      id,
      permissions: [grant('main', 'services.call')],
    });
    assert.equal(p.kind, 'app');
    assert.deepEqual(p.sdk, {
      sdkMajor: 1,
      views: ['main'],
      chatPanels: [],
      taskCards: [],
    });
    assert.deepEqual(p.unsupported, []);
    assert.deepEqual(findPluginPackageEntry(p, 'main'), p.sidebar);
    assert.deepEqual(pluginPackageSummary(p).requestedPermissions, [
      grant('main', 'services.call'),
    ]);
    assert.deepEqual(p.panelEntries, []);
  }
  const future = await hostedPreview({ ...sdkApp, minHostVersion: '99.0.0' });
  assert.equal(future.installable, false);
  assert.equal(future.sdk, undefined);
  assert.equal(findPluginPackageEntry(future, 'main'), undefined);
  assert.throws(() => pluginPackageSummary(future), PluginPackageError);
});

test('keeps chat-only and hybrid panels separate from workspace entries and resolves one card to an observing panel', async () => {
  for (const m of [hybrid, chatOnly]) {
    const p = await hostedPreview(m);
    const summary = pluginPackageSummary(p);
    const bySidebar = m === hybrid;
    assert.equal(p.installable, true);
    assert.equal(summary.kind, bySidebar ? 'hybrid' : 'chat');
    assert.equal(summary.sidebarView, bySidebar ? 'main' : null);
    assert.deepEqual(summary.openViews, bySidebar ? ['main'] : []);
    assert.deepEqual(summary.sdk, {
      sdkMajor: 1,
      views: bySidebar ? ['main', 'detail'] : ['detail'],
      chatPanels: ['detail'],
      taskCards: [{ ...hosted, view: 'progress', openView: 'detail' }],
    });
    assert.deepEqual(p.unsupported, []);
    assert.deepEqual(p.panelEntries, [
      { view: 'detail', path: 'ui/detail.html' },
    ]);
    for (const view of ['main', 'detail', 'progress', 'other']) {
      const expected = view === 'detail' || (view === 'main' && bySidebar);
      assert.equal(hasPluginPackageView(summary, view), expected);
      assert.equal(!!findPluginPackageEntry(p, view), expected);
    }
    const reread = await validatePluginPackage(
      p.files.map(({ path, bytes }) => file(path, bytes)),
      p.digest,
    );
    assert.deepEqual(pluginPackageSummary(reread), summary);
  }
});

test('allows a separate plain sidebar or a shared SDK page without promoting every view', async () => {
  const plain = await hostedPreview({
    ...hybrid,
    permissions: chatOnly.permissions,
  });
  assert.equal(plain.sidebar.view, 'main');
  assert.deepEqual(plain.sdk.views, ['detail']);
  const shared = await hostedPreview({
    ...chatOnly,
    entrypoints: { sidebar: { view: 'detail' }, chat },
  });
  assert.deepEqual(shared.sdk.views, ['detail']);
  assert.deepEqual(shared.panelEntries, [shared.sidebar]);
  const noCard = await hostedPreview({
    ...sdkApp,
    entrypoints: { chat: { panels: ['main'] } },
  });
  assert.deepEqual(noCard.sdk.taskCards, []);
  assert.deepEqual(noCard.entries, []);
  const open = await hostedPreview({
    ...hybrid,
    permissions: [
      ...chatOnly.permissions,
      { view: 'main', action: 'views.open', target: 'detail' },
    ],
  });
  assert.deepEqual(open.sdk.views, ['main', 'detail']);
});

test('rejects missing opt-in, shadow services, unknown targets and undeclared or privileged operations', () => {
  for (const change of [
    { sdkMajor: undefined },
    { sdkMajor: 2 },
    { entrypoints: undefined },
    { hostedOperations: undefined },
    { hostedOperations: [] },
    { hostedOperations: [hosted, hosted] },
    { hostedOperations: [{ target: 'math.*' }] },
    { hostedOperations: [{ ...hosted, command: 'run' }] },
    { hostedOperations: [{ ...hosted, registered: true }] },
    { permissions: [] },
    { permissions: [grant('main', 'tasks.observe')] },
    {
      permissions: [
        { ...grant('main', 'services.call'), target: 'reader.compare' },
      ],
    },
    { permissions: [...sdkApp.permissions, grant('main', 'tasks.observe')] },
    {
      permissions: [
        ...sdkApp.permissions,
        { view: 'main', action: 'files.selectRead', target: 'pair' },
      ],
      fileScopes: doc.fileScopes,
    },
    {
      services: [
        {
          id: 'math',
          target: 'darwin-arm64',
          kind: 'web',
          entry: 'services/math',
        },
      ],
    },
    {
      services: [
        {
          ...reader,
          id: 'math',
          operations: [{ ...compare, id: 'squares', progressView: undefined }],
        },
      ],
      fileScopes: doc.fileScopes,
    },
    { views: [main, panel], permissions: actions('detail') },
    {
      views: [main, panel],
      permissions: [
        ...sdkApp.permissions,
        { view: 'main', action: 'views.open', target: 'detail' },
      ],
    },
    {
      views: [{ ...main, requiresService: 'reader' }],
      services: [
        { ...reader, operations: [{ ...compare, progressView: undefined }] },
      ],
      fileScopes: doc.fileScopes,
    },
    {
      views: [
        { ...main, source: { type: 'deployed', binding: 'url', path: '/' } },
      ],
      bindings: [{ id: 'url', label: '网站', kind: 'page' }],
    },
  ])
    invalid({ ...sdkApp, ...change });
});

test('requires exact progress card, declared jump and observer closure and rejects privilege on cards', () => {
  for (const change of [
    { hostedOperations: [hosted] },
    { hostedOperations: [{ ...hosted, progressView: 'main' }] },
    { views: [main, panel, { ...taskCard, component: 'summaryCard' }] },
    { views: [main, panel, { ...taskCard, openView: undefined }] },
    { views: [main, panel, { ...taskCard, openView: 'main' }] },
    { entrypoints: { sidebar, chat: { panels: ['detail'] } } },
    {
      entrypoints: { sidebar, chat: { cards: ['progress'], panels: ['main'] } },
    },
    {
      entrypoints: {
        sidebar,
        chat: { ...chat, cards: ['progress', 'agenda'] },
      },
      views: [...hybrid.views, card],
    },
    { permissions: hybrid.permissions.filter((p) => p !== link) },
    {
      permissions: hybrid.permissions.filter(
        (p) => !(p.view === 'detail' && p.action === 'tasks.observe'),
      ),
    },
    {
      permissions: [
        ...hybrid.permissions,
        grant('progress', 'tasks.readResult'),
      ],
    },
    {
      permissions: [
        ...hybrid.permissions,
        { view: 'main', action: 'views.open', target: 'detail' },
        { view: 'detail', action: 'views.open', target: 'main' },
      ],
    },
    { services: [reader], fileScopes: doc.fileScopes },
  ])
    invalid({ ...hybrid, ...change }, 'reference');
});
