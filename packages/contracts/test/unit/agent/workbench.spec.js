import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sidebarBrowserCommandSchema, sidebarBrowserStateSchema, workbenchLayoutSchema } from '@best/contracts';

test('installed browsers can report a bounded reason without exposing paths or usable profile IDs', () => {
  const parse = source => sidebarBrowserStateSchema.safeParse({
    url: '', title: '', loading: false, canGoBack: false, canGoForward: false,
    cookieSources: [source],
  }).success;
  const source = { family: 'edge', label: 'Microsoft Edge', profiles: [] };
  const ready = { ...source, profiles: [{ id: 'demo', name: 'Demo' }], selectedProfile: 'demo' };
  assert.ok(parse(ready));
  for (const unavailable of ['permission-denied', 'no-profile', 'read-failed']) {
    assert.ok(parse({ ...source, unavailable }));
    assert.equal(parse({ ...source, unavailable, selectedProfile: 'demo' }), false);
    assert.equal(parse({ ...ready, unavailable }), false);
  }
  assert.equal(parse({ ...source, unavailable: 'EPERM /private/example' }), false);
  assert.equal(parse({ ...source, unavailable: 'read-failed', path: 'example' }), false);
});

test('tear-off commands only reference an existing tab, never accept URLs or native placement', () => {
  const pageId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const cmd = { op: 'detachTab', pageId };
  assert.deepEqual(sidebarBrowserCommandSchema.parse(cmd), cmd);
  assert.ok(sidebarBrowserCommandSchema.safeParse({ ...cmd, projectId, fromDrag: true }).success);
  for (const fields of [{ pageId: undefined }, { fromDrag: false }, { x: 20, y: 4 },
    { url: 'https://example.test' }, { privateMode: true }, { projectId: 'cloud' }]) {
    assert.equal(sidebarBrowserCommandSchema.safeParse({ ...cmd, ...fields }).success, false);
  }
  const base = { url: '', title: '', loading: false, canGoBack: false, canGoForward: false };
  const tabWindow = { op: 'dock', pageId, projectId, privateMode: true };
  assert.ok(sidebarBrowserStateSchema.safeParse({ ...base, tabWindow }).success);
  assert.equal(sidebarBrowserStateSchema.safeParse({ ...base, tabWindow: { ...tabWindow, url: '/' } }).success, false);
});

test('browser windows can return to a project or cloud and only suggest known chat actions', () => {
  const pageId = crypto.randomUUID();
  const request = { op: 'openLink', action: 'window', url: 'https://example.test/' };
  for (const projectId of ['cloud', crypto.randomUUID()]) {
    assert.deepEqual(sidebarBrowserCommandSchema.parse({ ...request, projectId }), { ...request, projectId });
    const base = { url: '', title: '', loading: false, canGoBack: false, canGoForward: false };
    const event = (op, intent) => sidebarBrowserStateSchema.safeParse({
      ...base, tabWindow: { op, pageId, projectId, intent },
    }).success;
    assert.ok(event('settings'));
    for (const intent of ['quote', 'review', 'share']) assert.ok(event('dock', intent));
    assert.equal(event('dock', 'send'), false);
    assert.equal(event('runCommand'), false);
  }
  assert.equal(sidebarBrowserCommandSchema.safeParse({ ...request, projectId: '/tmp/project' }).success, false);
});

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

test('browser and file imports require the same explicit scope and pinned destination', () => {
  const operationId = crypto.randomUUID();
  for (const request of [
    { op: 'cookieImportFile' },
    { op: 'cookieImport', source: { family: 'chrome', profile: 'Default' } },
  ]) {
    const base = { ...request, operationId, profileId: 'default' };
    const valid = (data) => sidebarBrowserCommandSchema.safeParse(data).success;
    assert.equal(valid(base), false);
    assert.equal(valid({ ...base, scope: { kind: 'chosen', sites: [] } }), false);
    assert.equal(valid({ ...base, scope: { kind: 'all', sites: [] } }), false);
    assert.equal(valid({ ...request, scope: { kind: 'all' } }), false);
    assert.equal(valid({ ...base, scope: { kind: 'chosen', sites: ['example.test'] } }), true);
    assert.equal(valid({ ...base, pageId: crypto.randomUUID(), scope: { kind: 'page', site: 'example.test' } }), true);
  }
  assert.equal(sidebarBrowserCommandSchema.safeParse({ op: 'cookieImportCancel' }).success, false);
  assert.equal(sidebarBrowserCommandSchema.safeParse({ op: 'cookieRefresh', includeChanged: true }).success, false);
});
