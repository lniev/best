import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  createPluginSchema,
  parsePluginBinding,
  pluginBindingSchema,
  pluginInputSchema,
  pluginInstallationSchema,
  pluginListSchema,
  pluginOperationParamsSchema,
  pluginParamsSchema,
  pluginReceiptSchema,
  pluginTargetSchema,
  removePluginSchema,
  replacePluginPinsSchema,
  replacePluginSchema,
  resolvePluginSchema,
  setPluginEnabledSchema,
} from '../../../dist/index.js';

const installationId = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const origin = 'https://calendar.example.org';
const url = origin + '/month';
const binding = { url, origin, path: '/month' };
const input = { name: '日历', url, icon: 'calendar' };
const change = { operationId, expectedVersion: 2 };
const ref = { installationId, expectedVersion: 2 };
const calendar = {
  installationId,
  name: input.name,
  icon: input.icon,
  binding,
  version: 2,
  enabled: true,
};

function reject(schema, value) {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
}

test('normalizes only the HTTPS authority and the implicit root path', () => {
  assert.deepEqual(
    parsePluginBinding('https://CALENDAR.example.org:443/month'),
    binding,
  );
  assert.deepEqual(parsePluginBinding(origin), {
    origin,
    path: '/',
    url: origin + '/',
  });
  assert.equal(
    parsePluginBinding(origin + '/a-2/July_3.0~/').path,
    '/a-2/July_3.0~/',
  );
  assert.deepEqual(pluginBindingSchema.parse(binding), binding);
  for (const invalid of [
    { url: 'https://CALENDAR.example.org/month' },
    { origin: origin + '.evil.org' },
    { path: '/week' },
    { url: origin },
    { auth: true },
  ])
    reject(pluginBindingSchema, { ...binding, ...invalid });
});

test('rejects ambiguous, credential-bearing, local and non-HTTPS targets before navigation', () => {
  for (const value of [
    '/month',
    'http://calendar.example.org',
    'file:///etc',
    'javascript:alert(1)',
    'https://user:pass@calendar.example.org',
    'https://@calendar.example.org',
    'https://example.org@other.org/',
    'https://calendar.example.org./month',
    'https://.example.org',
    'https://a..org',
    'https://a-.org',
    'https://例子.org',
    'https://xn--fsqu00a.org',
    'https://' + 'a'.repeat(64) + '.org',
    'https://localhost',
    'https://app.localhost',
    'https://app.LOCAL',
    'https://metadata.google.internal',
    'https://app.home.arpa',
    'https://127.0.0.1.nip.io',
    'https://workstation',
    'https://127.0.0.1',
    'https://[::1]',
    'https://[::ffff:7f00:1]',
    'https://0x7f000001',
    'https://127.1',
    'https://0177.0.0.1',
    'https://2130706433',
    'https://169.254.169.254',
    'https://192.168.1.2',
    'https://10.1.1.1',
    ...[
      ':8443/',
      ':0443/',
      ':',
      '?',
      '#',
      '/?token=secret',
      '/#x',
      '//other.org',
      '/a/../b',
      '/./',
      '/%2E%2E',
      '/%252f',
      '/a%2fb',
      '/\\a',
      '/\t',
      '/\n',
      '/\0',
      '/a b',
      '/a;b',
      '/a@b',
      '/a\u202eb',
      '/' + 'a'.repeat(2048),
    ].map((suffix) => origin + suffix),
  ]) {
    assert.equal(parsePluginBinding(value), null, value);
    reject(createPluginSchema, { operationId, ...input, url: value });
  }
});

test('keeps owner, destination, enabled state and operation identity out of unrelated inputs', () => {
  for (const [schema, value] of [
    [pluginParamsSchema, { installationId }],
    [pluginOperationParamsSchema, { operationId }],
    [createPluginSchema, { operationId, ...input }],
    [replacePluginSchema, { ...change, ...input, icon: null }],
    [setPluginEnabledSchema, { ...change, enabled: false }],
    [removePluginSchema, change],
    [resolvePluginSchema, { expectedVersion: 2 }],
    [
      replacePluginPinsSchema,
      { operationId, expectedPinsVersion: 1, pins: [ref] },
    ],
  ]) {
    assert.deepEqual(schema.parse(value), value);
    for (const extra of [
      { userId: 202 },
      { installationId, enabled: true },
      { binding },
      { permission: true },
    ])
      reject(schema, { ...value, ...extra });
  }
  reject(resolvePluginSchema, { ...change });
  reject(resolvePluginSchema, { expectedVersion: 2, url });
  reject(setPluginEnabledSchema, { ...change, enabled: 'true' });
  reject(removePluginSchema, { expectedVersion: 1 });
  reject(pluginOperationParamsSchema, {
    operationId: operationId.toUpperCase(),
  });
  reject(pluginParamsSchema, {
    installationId: installationId.replace('-4111', '-5111'),
  });
  for (const version of [0, -1, 1.5, '1', 2147483648, null]) {
    reject(removePluginSchema, { ...change, expectedVersion: version });
    reject(replacePluginPinsSchema, {
      operationId,
      expectedPinsVersion: version,
      pins: [],
    });
    reject(replacePluginPinsSchema, {
      operationId,
      expectedPinsVersion: 1,
      pins: [{ installationId, expectedVersion: version }],
    });
  }
  assert.ok(
    resolvePluginSchema.safeParse({ expectedVersion: 2147483647 }).success,
  );
});

test('uses bounded plain labels and optional local icons only', () => {
  for (const name of [
    '',
    ' ',
    ' 日历',
    '日历 ',
    'a\nb',
    '\0',
    '\ud800',
    'a\u2028b',
    '\u202eabc',
    '📅'.repeat(33),
  ])
    reject(pluginInputSchema, { ...input, name });
  const label = { name: '📅'.repeat(32), url };
  assert.deepEqual(pluginInputSchema.parse(label), label);
  for (const icon of ['calendar', 'globe', 'grid', 'book', null])
    assert.equal(pluginInputSchema.parse({ ...label, icon }).icon, icon);
  for (const icon of [url, 'data:image/svg+xml,...', '<svg/>', '', 1])
    reject(pluginInputSchema, { ...input, icon });
  reject(pluginInstallationSchema, { ...calendar, icon: undefined });
});

test('allows clearing or reordering pins and rejects duplicate IDs even across versions', () => {
  const pins = Array.from({ length: 100 }, () => ({
    installationId: randomUUID(),
    expectedVersion: 1,
  }));
  const command = { operationId, expectedPinsVersion: 3, pins };
  for (const order of [[], pins, pins.toReversed()]) {
    assert.deepEqual(
      replacePluginPinsSchema.parse({ ...command, pins: order }).pins,
      order,
    );
  }
  reject(replacePluginPinsSchema, { ...command, pins: [...pins, ref] });
  reject(replacePluginPinsSchema, {
    ...command,
    pins: [ref, { ...ref, expectedVersion: 3 }],
  });
});

test('checks a complete owner snapshot, including retained disabled pins, and minimal receipts and targets', () => {
  const snapshot = {
    userId: 101,
    catalogVersion: 4,
    pinsVersion: 2,
    list: [calendar],
    pinnedIds: [installationId],
  };
  const disabled = { ...calendar, version: 3, enabled: false };
  assert.deepEqual(pluginListSchema.parse(snapshot), snapshot);
  assert.ok(
    pluginListSchema.safeParse({
      ...snapshot,
      catalogVersion: 5,
      list: [disabled],
    }).success,
  );
  for (const changes of [
    { userId: 0 },
    { pinsVersion: 5 },
    { list: [calendar, calendar] },
    { list: [{ ...calendar, version: 5 }] },
    { list: [calendar, { ...calendar, installationId: other }] },
    { list: [{ ...calendar, userId: 202 }] },
    { pinnedIds: [installationId, installationId] },
    { pinnedIds: [other] },
    { list: [] },
  ])
    reject(pluginListSchema, { ...snapshot, ...changes });

  const receipt = {
    userId: 101,
    operationId,
    installationId,
    catalogVersion: 2,
  };
  assert.deepEqual(pluginReceiptSchema.parse(receipt), receipt);
  assert.equal(
    pluginReceiptSchema.parse({ ...receipt, installationId: null })
      .installationId,
    null,
  );
  reject(pluginReceiptSchema, { ...receipt, binding });
  const target = { userId: 101, installationId, version: 2, binding };
  assert.deepEqual(pluginTargetSchema.parse(target), target);
  reject(pluginTargetSchema, {
    ...target,
    binding: { ...binding, path: '/week' },
  });
  reject(pluginTargetSchema, { ...target, accessToken: 'synthetic' });
});
