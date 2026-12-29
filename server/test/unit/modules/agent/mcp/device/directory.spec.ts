import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Directory } from '../../../../../../src/modules/agent/mcp/device/directory.js';
import { fixture } from './device.fixture.js';

async function setup() {
  const { catalog, trust, publication, login, state, toolId } = fixture(
    'tls://localhost:443',
  );
  const device = await catalog.bindDevice(
    login.userId,
    randomUUID(),
    'a'.repeat(64),
  );
  const directory = new Directory(
    catalog,
    trust,
    { userId: login.userId, device },
    async () => {
      if (!state.active || state.device?.generation !== device.generation)
        throw new Error();
    },
    new AbortController().signal,
  );
  return { directory, catalog, publication, state, toolId };
}

describe('paired catalog publication', () => {
  it.each([
    'legacy',
    'extra',
    'hash',
    'source',
    'schema',
    'schema-version',
    'protocol',
    'profile',
    'duplicate',
    'unsupported',
  ])('rejects %s before catalog mutation', async (mode) => {
    const { directory, catalog, publication } = await setup();
    const item = publication.tools[0];
    const before = vi.spyOn(catalog, 'createLocal');
    const posted = vi.spyOn(catalog, 'publish');
    const raw = structuredClone(publication);
    const override = (fields: object) => Object.assign(raw.tools[0], fields);
    if (mode === 'legacy') Reflect.deleteProperty(raw.tools[0], 'declaration');
    if (mode === 'extra') override({ description: 'untrusted' });
    if (mode === 'hash') override({ definitionHash: 'd'.repeat(64) });
    if (mode === 'source')
      override({
        declaration: { ...item.declaration, sourceHash: 'e'.repeat(64) },
      });
    if (mode === 'schema')
      override({
        declaration: { ...item.declaration, inputSchema: { type: 'object' } },
      });
    if (mode === 'schema-version')
      override({ declaration: { ...item.declaration, schemaVersion: 2 } });
    if (mode === 'protocol') Object.assign(raw, { protocolVersion: 'unknown' });
    if (mode === 'profile') raw.profileHash = 'old';
    if (mode === 'duplicate') raw.tools.push(item);
    if (mode === 'unsupported')
      Object.assign(raw, { unsupported: ['unknown'] });
    await expect(directory.publish('Local', raw)).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
    expect(posted).not.toHaveBeenCalled();
  });
  it.each(['revision', 'profile', 'generation', 'login'])(
    'cannot enable after %s changed',
    async (mode) => {
      const { directory, catalog, publication, state, toolId } = await setup();
      const view = await directory.publish('Local', publication);
      expect(view.tools.list.map((t) => t.status)).toEqual(['disabled']);
      expect(JSON.stringify(view)).not.toMatch(
        /sourceHash|inputSchema|declaration/,
      );
      const enable = vi.spyOn(catalog, 'setToolEnabled');
      if (mode === 'revision') state.revision++;
      if (mode === 'profile') state.profileHash = 'f'.repeat(64);
      if (mode === 'generation')
        state.device = { ...state.device!, generation: 2 };
      if (mode === 'login') state.active = false;
      await expect(directory.enable([toolId])).rejects.toThrow();
      expect(enable).not.toHaveBeenCalled();
    },
  );
  it('rejects a swapped name, protocol or digest and never revives a disabled tool', async () => {
    const { directory, catalog, publication, state, toolId } = await setup();
    const signal = new AbortController().signal;
    await directory.publish('Local', publication);
    expect(await directory.resolve(toolId, signal)).toBeNull();
    await directory.enable([toolId]);
    const original = await directory.resolve(toolId, signal);
    expect(original?.definitionHash).toBe(publication.tools[0].definitionHash);
    const resolve = vi.spyOn(catalog, 'resolve');
    for (const fields of [
      { wireName: 'other' },
      { protocolVersion: '2026-07-28' as const },
      { definitionHash: 'a'.repeat(64) },
    ]) {
      resolve.mockResolvedValueOnce({ ...original!, ...fields });
      expect(await directory.resolve(toolId, signal)).toBeNull();
    }
    state.enabled = false;
    expect(await directory.resolve(toolId, signal)).toBeNull();
    await expect(directory.enable([toolId])).rejects.toThrow();
    expect(state.enabled).toBe(false);
  });
});
