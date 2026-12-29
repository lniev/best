import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  PLUGIN_UPLOAD_JSON_BYTES,
  installPluginPackageSchema,
  pluginCatalogSnapshotSchema,
  pluginResourcesSchema,
  pluginTransferFileSchema,
  readPluginResourcesSchema,
  staticPluginInstallationSchema,
  upgradePluginPackageSchema,
} from '../../../dist/agent/plugin-install.js';
import {
  pluginListSchema,
  pluginTargetSchema,
  pluginPackageSummarySchema,
  hasPluginPackageView,
} from '../../../dist/index.js';

const installationId = randomUUID();
const revisionId = randomUUID();
const packageDigest = 'ba'.repeat(32);
const file = (path, size) => ({
  path,
  base64: Buffer.alloc(size, 255).toString('base64'),
});
// Synthetic transport bytes. Manifest semantics belong to package validation.
const files = [file('plugin.json', 32), file('ui/main.html', 10)];
const upload = {
  operationId: randomUUID(),
  source: 'directory',
  packageDigest,
  files,
};
const install = { ...upload, expectedCatalogVersion: 1 };
const upgrade = {
  ...upload,
  expectedRevisionId: revisionId,
  expectedVersion: 2,
};
const item = {
  installationId,
  revisionId,
  packageDigest,
  source: 'directory',
  name: '字数统计',
  icon: null,
  version: 2,
  enabled: true,
  removing: false,
  pluginId: 'text-counter',
  packageVersion: '1.0.0',
  kind: 'app',
  sidebarView: 'main',
  openViews: ['main'],
  unsupported: [],
  requestedPermissions: [],
};
const url = {
  name: '日历',
  icon: 'calendar',
  enabled: true,
  version: 1,
  installationId: randomUUID(),
  binding: {
    url: 'https://calendar.example.org/',
    origin: 'https://calendar.example.org',
    path: '/',
  },
};
const snapshot = {
  userId: 7,
  catalogVersion: 3,
  pinsVersion: 2,
  list: [item, url],
  pinnedIds: [url.installationId, installationId],
};
function reject(schema, value) {
  assert.equal(schema.safeParse(value).success, false);
}

test('separates install and upgrade preconditions and rejects authority hints', () => {
  assert.deepEqual(installPluginPackageSchema.parse(install), install);
  assert.deepEqual(upgradePluginPackageSchema.parse(upgrade), upgrade);
  reject(installPluginPackageSchema, upgrade);
  reject(upgradePluginPackageSchema, install);
  for (const extra of [
    { source: 'url' },
    { userId: 7 },
    { enabled: true },
    { manifest: {} },
    { operationId: 'any' },
    { packageDigest: 'a'.repeat(63) },
    { expectedCatalogVersion: 0 },
  ])
    reject(installPluginPackageSchema, { ...install, ...extra });
  for (const extra of [
    { expectedVersion: 0 },
    { expectedRevisionId: 'not-a-uuid' },
    { revisionId },
  ])
    reject(upgradePluginPackageSchema, { ...upgrade, ...extra });
});

test('accepts canonical base64 including padding and refuses alternate byte encodings', () => {
  for (let i = 0; i < 256; i++) {
    for (const length of [1, 2, 3]) {
      const base64 = Buffer.alloc(length, i).toString('base64');
      pluginTransferFileSchema.parse({ path: 'ui/main.js', base64 });
    }
  }
  for (const base64 of [
    'Zg',
    '',
    'Zh==',
    'Zm9=',
    'Z===',
    'Zm9v\n',
    '____',
    '-AA=',
    'a b=',
    'AA==AA==',
    'data:AAA',
  ])
    reject(pluginTransferFileSchema, { path: 'ui/main.js', base64 });
  reject(pluginTransferFileSchema, { ...files[0], mime: 'text/html' });
});

test('bounds transfer bytes before decode with room for 64 files and JSON overhead', () => {
  const bulk = [
    file('plugin.json', 32768),
    file('ui/main.html', 524288),
    file('ui/main.js', 491459),
    ...Array.from({ length: 61 }, (_, i) =>
      file('ui/' + String(i).padStart(153, 'a') + '.png', 1),
    ),
  ];
  const full = { ...upgrade, files: bulk };
  assert.equal(
    bulk.reduce((n, f) => n + Buffer.from(f.base64, 'base64').length, 0),
    1048576,
  );
  upgradePluginPackageSchema.parse(full);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) < PLUGIN_UPLOAD_JSON_BYTES);
  for (const bad of [
    [...bulk.slice(0, -1), file('ui/extra.png', 2)],
    [...bulk, file('ui/new.png', 1)],
    [files[0], file('ui/big.js', 524289)],
    [file('plugin.json', 32769), files[1]],
    [files[1]],
    [...files, files[1]],
  ])
    reject(installPluginPackageSchema, { ...install, files: bad });
});

test('keeps HTTPS targets separate and imposes one order and one owner snapshot', () => {
  assert.deepEqual(pluginCatalogSnapshotSchema.parse(snapshot), snapshot);
  reject(pluginListSchema, snapshot);
  reject(pluginTargetSchema, { ...item, userId: 7 });
  for (const extra of [
    { binding: url.binding },
    { key: 'private' },
    { files },
    { enabled: true, removing: true },
    { sidebarView: 'other' },
    { kind: 'legacy' },
    { openViews: ['main', 'main'] },
  ])
    reject(staticPluginInstallationSchema, { ...item, ...extra });
  for (const extra of [
    { catalogVersion: 1 },
    { pinsVersion: 4 },
    { pinnedIds: [installationId, installationId] },
    { pinnedIds: [randomUUID()] },
    { list: [item, { ...url, installationId }] },
    { list: [item, url, { ...item, installationId: randomUUID() }] },
    { list: [item, url, { ...url, installationId: randomUUID() }] },
  ])
    reject(pluginCatalogSnapshotSchema, { ...snapshot, ...extra });
});

test('retains disabled pins but never exposes a legacy or removing item as a pin', () => {
  pluginCatalogSnapshotSchema.parse({
    ...snapshot,
    list: [url, { ...item, enabled: false }],
  });
  for (const value of [
    {
      ...item,
      kind: 'legacy',
      sidebarView: null,
      openViews: ['main', 'detail'],
    },
    { ...item, enabled: false, removing: true },
  ]) {
    pluginCatalogSnapshotSchema.parse({
      ...snapshot,
      list: [url, value],
      pinnedIds: [url.installationId],
    });
    reject(pluginCatalogSnapshotSchema, { ...snapshot, list: [url, value] });
  }
});

test('accepts only revision and view scoped reads without storage URLs or paths', () => {
  const read = { revisionId, expectedVersion: 2, viewId: 'main' };
  readPluginResourcesSchema.parse(read);
  for (const extra of [
    { path: 'ui/main.html' },
    { userId: 7 },
    { viewId: '' },
    { expectedVersion: 0 },
    { revisionId: undefined },
  ])
    reject(readPluginResourcesSchema, { ...read, ...extra });
  const data = {
    userId: 7,
    installationId,
    version: 2,
    revisionId,
    viewId: 'main',
    files,
    packageDigest,
  };
  assert.deepEqual(pluginResourcesSchema.parse(data), data);
  for (const extra of [
    { bucket: 'private' },
    { url: url.binding.url },
    { files: [] },
    { viewId: undefined },
  ])
    reject(pluginResourcesSchema, { ...data, ...extra });
});

const target = 'math.squares';
const taskCard = { target, view: 'progress', openView: 'panel' };
const sdk = {
  sdkMajor: 1,
  views: ['panel'],
  chatPanels: ['panel'],
  taskCards: [taskCard],
};
const requestedPermissions = [
  { view: 'panel', action: 'services.call', target },
  { view: 'panel', action: 'tasks.observe', target },
  { view: 'progress', action: 'views.open', target: 'panel' },
];
const chatSummary = {
  name: item.name,
  kind: 'chat',
  sidebarView: null,
  openViews: [],
  requestedPermissions,
  unsupported: [],
  sdk,
};
const chatItem = { ...item, ...chatSummary };

test('keeps chat-only items unpinned and resolves only real entry pages for resource reads', () => {
  assert.deepEqual(pluginPackageSummarySchema.parse(chatSummary), chatSummary);
  assert.deepEqual(staticPluginInstallationSchema.parse(chatItem), chatItem);
  assert.equal(hasPluginPackageView(chatItem, 'panel'), true);
  assert.equal(hasPluginPackageView(chatItem, 'progress'), false);
  const data = { ...snapshot, list: [url, chatItem] };
  reject(pluginCatalogSnapshotSchema, data);
  pluginCatalogSnapshotSchema.parse({
    ...data,
    pinnedIds: [url.installationId],
  });
  const hybrid = { ...item, kind: 'hybrid', requestedPermissions, sdk };
  pluginCatalogSnapshotSchema.parse({ ...snapshot, list: [url, hybrid] });
  assert.ok(
    hasPluginPackageView(hybrid, 'main') &&
      hasPluginPackageView(hybrid, 'panel'),
  );
  assert.ok(!hybrid.sdk.views.includes('main'));
  reject(staticPluginInstallationSchema, {
    ...item,
    kind: 'app',
    requestedPermissions,
    sdk,
  });
  reject(staticPluginInstallationSchema, {
    ...item,
    kind: 'legacy',
    sidebarView: null,
    requestedPermissions,
    sdk,
  });
});

test('rejects forged or inconsistent SDK summaries before installation and catalog use', () => {
  for (const change of [
    { kind: 'app' },
    { kind: 'hybrid' },
    { kind: 'legacy' },
    { openViews: ['panel'] },
    { sidebarView: 'panel' },
    { sdk: undefined },
    { unsupported: ['sdk'] },
    { unsupported: ['permissions'] },
    { unsupported: ['host'] },
    { sdk: { ...sdk, sdkMajor: 2 } },
    { sdk: { ...sdk, enabled: true } },
    { sdk: { ...sdk, views: ['panel', 'panel'] } },
    { sdk: { ...sdk, views: ['progress', 'panel'] } },
    { sdk: { ...sdk, views: ['panel', 'unknown'] } },
    { sdk: { ...sdk, chatPanels: [] } },
    { sdk: { ...sdk, chatPanels: ['panel', 'panel'] } },
    { sdk: { ...sdk, taskCards: [taskCard, taskCard] } },
    { sdk: { ...sdk, taskCards: [{ ...taskCard, target: 'reader.compare' }] } },
    { sdk: { ...sdk, taskCards: [{ ...taskCard, openView: 'other' }] } },
    { sdk: { ...sdk, taskCards: [{ ...taskCard, view: 'panel' }] } },
    { sdk: { ...sdk, taskCards: [{ ...taskCard, conversationId: 'fake' }] } },
    { requestedPermissions: [] },
    ...requestedPermissions.map((_, i) => ({
      requestedPermissions: requestedPermissions.filter((_, j) => j !== i),
    })),
    ...[
      requestedPermissions[0],
      { view: 'progress', action: 'services.call', target },
      { view: 'panel', action: 'tasks.readResult', target: '*' },
      { view: 'panel', action: 'views.open', target: 'panel' },
      { view: 'panel', action: 'views.open', target: 'third' },
      { view: 'panel', action: 'tasks.cancel', target: 'reader.compare' },
      { view: 'panel', action: 'files.selectRead', target: 'pair' },
      { view: 'hidden', action: 'services.call', target },
    ].map((extra) => ({
      requestedPermissions: [...requestedPermissions, extra],
    })),
  ]) {
    reject(pluginPackageSummarySchema, { ...chatSummary, ...change });
    reject(staticPluginInstallationSchema, { ...chatItem, ...change });
  }
});

test('does not infer an SDK bridge from old requested permissions and keeps revision reads unchanged', () => {
  const old = {
    ...item,
    kind: 'hybrid',
    requestedPermissions,
    unsupported: ['chat', 'permissions', 'sdk'],
  };
  assert.deepEqual(staticPluginInstallationSchema.parse(old), old);
  assert.equal(hasPluginPackageView(old, 'panel'), false);
  const read = { expectedVersion: 2, revisionId, viewId: 'panel' };
  readPluginResourcesSchema.parse(read);
  for (const extra of [
    { sdk },
    { permissions: requestedPermissions },
    { chatPanel: true },
    { taskId: 't' },
    { anchor: 'trusted' },
  ])
    reject(readPluginResourcesSchema, { ...read, ...extra });
});
