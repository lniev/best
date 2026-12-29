import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  checkPluginPackageUpgrade,
  inspectPluginPackageWrite,
  installPluginPackageSchema,
  installPluginPackageV2Schema,
  legacyPluginCatalogSnapshot,
  pluginCatalogSnapshotSchema,
  pluginCatalogSnapshotV2Schema,
  pluginPackageReadbackSummary,
  pluginPackageSummary,
  pluginReceiptSchema,
  readPluginToolDeclaration,
  staticPluginInstallationSchema,
  staticPluginInstallationV2Schema,
  upgradePluginPackageSchema,
  upgradePluginPackageV2Schema,
  validatePluginPackage,
} from '../../../../dist/index.js';

const installationId = randomUUID();
const revisionId = randomUUID();
const sidebar = { view: 'month' };
const calendar = {
  schemaVersion: 1,
  id: 'calendar-a',
  name: '日历甲',
  packageVersion: '1.0.0',
  views: [
    {
      id: 'month',
      surface: 'workspace',
      kind: 'page',
      source: { type: 'bundle', path: 'ui/index.html' },
    },
  ],
  entrypoints: { sidebar, chat: { tools: ['listEvents'] } },
  mcp: [{ id: 'calendar', label: '本人日历', transport: 'remote' }],
  tools: [{ id: 'listEvents', binding: 'calendar', name: 'listEvents' }],
};
const file = (path, text) => ({ path, kind: 'file', bytes: Buffer.from(text) });
const encode = ({ path, bytes }) => ({
  path,
  base64: bytes.toString('base64'),
});
async function upload(change) {
  const files = [
    file('plugin.json', JSON.stringify({ ...calendar, ...change })),
    file(
      'ui/index.html',
      '<link rel="stylesheet" href="month.css"><main>12 月 25 日，星期五</main>',
    ),
    file('ui/month.css', 'main { color: green }'),
  ];
  const { digest } = await validatePluginPackage(files);
  return {
    operationId: randomUUID(),
    source: 'directory',
    packageDigest: digest,
    files: files.map(encode),
  };
}
const install = { ...(await upload()), expectedCatalogVersion: 1 };
const confirmed = { ...install, readSupport: 'remote-read-v1' };
const upgrade = {
  ...(await upload({ packageVersion: '2.0.0' })),
  expectedVersion: 2,
  expectedRevisionId: revisionId,
};
const ordinary = {
  ...upgrade,
  ...(await upload({
    packageVersion: '2.0.0',
    entrypoints: { sidebar },
    mcp: undefined,
    tools: undefined,
  })),
};
const next = { ...upgrade, readSupport: 'remote-read-v1' };
const remove = { ...ordinary, readSupport: 'none-v1' };
const item = (summary) => ({
  installationId,
  revisionId,
  source: 'directory',
  packageDigest: install.packageDigest,
  pluginId: calendar.id,
  packageVersion: calendar.packageVersion,
  version: 2,
  icon: null,
  enabled: false,
  removing: false,
  ...summary,
});
const prior = item((await inspectPluginPackageWrite(null, install)).summary);
const current = item(
  (await inspectPluginPackageWrite(null, confirmed)).summary,
);
const reject = (schema, value) =>
  assert.equal(schema.safeParse(value).success, false);

test('keeps versioned acknowledgements strict and separates install, upgrade and legacy receipts', async () => {
  assert.deepEqual(installPluginPackageV2Schema.parse(confirmed), confirmed);
  assert.deepEqual(upgradePluginPackageV2Schema.parse(next), next);
  reject(installPluginPackageV2Schema, install);
  reject(upgradePluginPackageV2Schema, upgrade);
  reject(installPluginPackageSchema, confirmed);
  reject(upgradePluginPackageSchema, next);
  reject(upgradePluginPackageSchema, remove);
  await assert.rejects(inspectPluginPackageWrite(installationId, confirmed));
  await assert.rejects(inspectPluginPackageWrite(null, next));
  await assert.rejects(inspectPluginPackageWrite('bad', next));
  for (const change of [
    { readSupport: 'none-v1' },
    { readSupport: true },
    { readSupport: 'remote-read-v2' },
    { readDeclaration: current.readDeclaration },
    { enabled: true },
    { approved: true },
  ])
    await assert.rejects(
      inspectPluginPackageWrite(null, { ...confirmed, ...change }),
    );
  const receipt = {
    operationId: install.operationId,
    installationId,
    userId: 42,
    catalogVersion: 2,
  };
  assert.deepEqual(pluginReceiptSchema.parse(receipt), receipt);
  reject(pluginReceiptSchema, {
    ...receipt,
    readSupport: confirmed.readSupport,
  });
  assert.equal(readPluginToolDeclaration(receipt), null);
});

test('identical files retain one digest but distinct operation bodies and revision eligibility', async () => {
  const old = await inspectPluginPackageWrite(null, install);
  const fresh = await inspectPluginPackageWrite(null, confirmed);
  assert.deepEqual(old.preview, fresh.preview);
  assert.deepEqual(old.body, install);
  assert.deepEqual(fresh.body, confirmed);
  assert.deepEqual(old.summary, pluginPackageSummary(fresh.preview));
  assert.deepEqual(
    pluginPackageReadbackSummary(fresh.preview, old.summary),
    old.summary,
  );
  assert.deepEqual(
    pluginPackageReadbackSummary(old.preview, fresh.summary),
    fresh.summary,
  );
  assert.equal('readDeclaration' in prior, false);
  assert.equal('readDeclaration' in current, true);
  assert.equal(current.enabled, false);
});

test('snapshots the write before hashing and verifies the complete static closure and digest', async () => {
  const input = structuredClone(confirmed);
  const pending = inspectPluginPackageWrite(null, input);
  input.files[0].base64 = 'AAAA';
  delete input.readSupport;
  assert.deepEqual((await pending).body, confirmed);
  const [root, page, css] = confirmed.files;
  for (const files of [
    [root, page],
    [root, css],
    [root, page, css, css],
    [root, page, css, { ...css, path: 'ui/orphan.css' }],
    [root, page, css, { ...css, path: 'skills/agenda/SKILL.md' }],
    [root, page, { ...css, base64: 'Zh==' }],
    [root, page, encode(file('ui/month.css', 'main { color: red }'))],
  ])
    await assert.rejects(
      inspectPluginPackageWrite(null, { ...confirmed, files }),
    );
});

test('rejects downgrade by legacy clients even when the selected update contains no tools', async () => {
  checkPluginPackageUpgrade(prior, upgrade);
  checkPluginPackageUpgrade(prior, ordinary);
  checkPluginPackageUpgrade(prior, next);
  checkPluginPackageUpgrade(current, next);
  checkPluginPackageUpgrade(current, remove);
  for (const body of [
    upgrade,
    ordinary,
    install,
    { ...next, expectedVersion: 1 },
    { ...next, expectedRevisionId: randomUUID() },
  ])
    assert.throws(() => checkPluginPackageUpgrade(current, body));
  assert.throws(() => checkPluginPackageUpgrade(prior, remove));
  assert.throws(() =>
    checkPluginPackageUpgrade({ ...current, removing: true }, next),
  );
  const plain = await inspectPluginPackageWrite(installationId, remove);
  assert.deepEqual(plain.summary, pluginPackageSummary(plain.preview));
  const updated = await inspectPluginPackageWrite(installationId, next);
  assert.equal(updated.preview.manifest.packageVersion, '2.0.0');
  assert.deepEqual(updated.summary.readDeclaration, current.readDeclaration);
  await assert.rejects(
    inspectPluginPackageWrite(installationId, {
      ...upgrade,
      readSupport: 'none-v1',
    }),
  );
  await assert.rejects(
    inspectPluginPackageWrite(installationId, {
      ...ordinary,
      readSupport: 'remote-read-v1',
    }),
  );
});

test('restores a strict old catalog without mutating the internal item or losing pins and URL items', () => {
  const url = {
    name: '在线',
    installationId: randomUUID(),
    enabled: true,
    version: 1,
    icon: null,
    binding: {
      url: 'https://calendar.example.org/',
      origin: 'https://calendar.example.org',
      path: '/',
    },
  };
  const snapshot = {
    protocolVersion: 2,
    userId: 42,
    catalogVersion: 3,
    pinsVersion: 2,
    list: [url, current],
    pinnedIds: [installationId, url.installationId],
  };
  const before = structuredClone(snapshot);
  const old = legacyPluginCatalogSnapshot(snapshot);
  assert.deepEqual(old, {
    userId: 42,
    catalogVersion: 3,
    pinsVersion: 2,
    list: [url, prior],
    pinnedIds: snapshot.pinnedIds,
  });
  assert.deepEqual(snapshot, before);
  assert.deepEqual(pluginCatalogSnapshotSchema.parse(old), old);
  assert.deepEqual(pluginCatalogSnapshotV2Schema.parse(snapshot), snapshot);
  reject(pluginCatalogSnapshotV2Schema, old);
  reject(pluginCatalogSnapshotSchema, snapshot);
  reject(staticPluginInstallationSchema, current);
  assert.deepEqual(staticPluginInstallationV2Schema.parse(prior), prior);
  for (const change of [
    { protocolVersion: 3 },
    { list: [current, current] },
    { pinnedIds: [randomUUID()] },
    { pinsVersion: 4 },
    { list: [url, { ...current, enabled: true, removing: true }] },
    { list: [url, { ...current, openViews: [] }] },
    { list: [url, { ...current, unsupported: ['tools'] }] },
  ])
    reject(pluginCatalogSnapshotV2Schema, { ...snapshot, ...change });
});
