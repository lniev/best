import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import type { Provider } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../../src/database/prisma.service.js';
import { AgentModule } from '../../../../../src/modules/agent/agent.module.js';
import {
  MCP_READ_INVALIDATION,
  McpCatalogService,
} from '../../../../../src/modules/agent/mcp/catalog/mcp-catalog.service.js';
import {
  logicalId,
  MCP_CATALOG_CONFIG,
} from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import {
  PluginReadRegistry,
  type PluginReadRegistration,
} from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import type {
  PinnedRead,
  ReadInvalidation,
} from '../../../../../src/modules/agent/plugin/plugin-read-source.js';
import {
  PLUGIN_READ_INVALIDATED,
  PluginService,
} from '../../../../../src/modules/agent/plugin/plugin.service.js';
import { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';
import { waitForOperation } from '../../../../../src/modules/agent/runtime/wait-for-operation.js';

function fixture(registry = new PluginReadRegistry()) {
  const parent = new AbortController();
  const login = { userId: 7, sessionId: randomUUID() };
  const pin = {
    at: {
      userId: login.userId,
      source: 'directory' as const,
      installationId: randomUUID(),
      revisionId: randomUUID(),
      pluginId: 'calendar',
      version: 3,
      packageDigest: 'a'.repeat(64),
    },
    linkId: randomUUID(),
    ref: 'dates',
    bindingRef: 'work',
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 5,
    toolId: logicalId({ id: randomUUID(), version: 1 }),
    definitionHash: 'b'.repeat(64),
    bindingKey: 'c'.repeat(64),
  };
  const register = (source: PinnedRead = pin) =>
    registry.register(login, source, parent.signal);
  const link = {
    kind: 'link' as const,
    userId: login.userId,
    linkId: pin.linkId,
  };
  const { installationId, revisionId, version } = pin.at;
  const { connectionId, serviceId, revision } = pin;
  const installation = {
    kind: 'installation' as const,
    userId: login.userId,
    installationId,
    revisionId,
    version,
  };
  const connection = {
    kind: 'connection' as const,
    userId: login.userId,
    connectionId,
    serviceId,
    revision,
  };
  const listeners = () => getEventListeners(parent.signal, 'abort').length;
  return {
    registry,
    login,
    parent,
    pin,
    register,
    link,
    installation,
    connection,
    listeners,
  };
}

describe(PluginReadRegistry.name, () => {
  it('keeps a frozen source without retaining extra call or result fields', () => {
    const f = fixture();
    const original = structuredClone(f.pin);
    const input = Object.assign(f.pin, { args: 'private' });
    Object.assign(input.at, { output: 'private' });
    const read = f.register(input);
    input.linkId = randomUUID();
    input.revision++;
    f.pin.at.userId++;
    f.pin.at.version++;
    expect(read.pin).toStrictEqual(original);
    expect(Object.isFrozen(read.pin)).toBe(true);
    expect(Object.isFrozen(read.pin.at)).toBe(true);
    f.registry.invalidate([f.installation]);
    expect(read.signal.aborted).toBe(true);
  });

  it('rejects another owner and an already aborted login before attaching', () => {
    const f = fixture();
    expect(() =>
      f.register({ ...f.pin, at: { ...f.pin.at, userId: 9 } }),
    ).toThrow('denied');
    const reason = Error('signed out');
    f.parent.abort(reason);
    expect(() => f.register()).toThrow(reason);
    expect(f.listeners()).toBe(0);
  });

  it('propagates parent cancellation even if an earlier listener stops propagation', () => {
    const f = fixture();
    f.parent.signal.addEventListener(
      'abort',
      (event) => event.stopImmediatePropagation(),
      { once: true },
    );
    const a = f.register();
    const b = f.register();
    const reason = Error('cancelled by caller');
    f.parent.abort(reason);
    for (const read of [a, b]) {
      expect(read.signal.reason).toBe(reason);
      expect(read.assertLive).toThrow(reason);
    }
    expect(f.listeners()).toBe(0);
  });

  it('isolates individual cancellation, successful completion and a fresh attempt', () => {
    const f = fixture();
    const first = f.register();
    const done = f.register();
    const next = f.register();
    first.cancel();
    first.unregister();
    done.unregister();
    done.cancel();
    expect(first.signal.aborted).toBe(true);
    expect(done.assertLive).toThrow();
    expect(f.listeners()).toBe(1);
    next.assertLive();
    f.registry.invalidate([f.link]);
    f.parent.abort();
    expect(done.signal.aborted).toBe(false);
    expect(next.signal.aborted).toBe(true);
    expect(f.listeners()).toBe(0);
  });

  it('only matches original owner, installation version and revision', () => {
    const f = fixture();
    const current = f.register();
    const other = f.registry.register(
      { ...f.login, userId: 8 },
      { ...f.pin, at: { ...f.pin.at, userId: 8 } },
      f.parent.signal,
    );
    const changed = f.register({
      ...f.pin,
      at: { ...f.pin.at, version: 4 },
      linkId: randomUUID(),
    });
    f.registry.invalidate([]);
    f.registry.invalidate([
      { ...f.installation, installationId: randomUUID() },
      { ...f.installation, revisionId: randomUUID() },
      { ...f.installation, version: 1 },
    ]);
    current.assertLive();
    f.registry.invalidate([f.installation]);
    expect(current.signal.aborted).toBe(true);
    changed.assertLive();
    f.registry.invalidate([f.link, f.connection]);
    other.assertLive();
    expect(changed.signal.aborted).toBe(true);
    other.unregister();
  });

  it('isolates a rebind and another plugin on the same remote service from stale link notices', () => {
    const f = fixture();
    const old = f.register();
    const rebound = f.register({ ...f.pin, linkId: randomUUID() });
    const other = f.register({
      ...f.pin,
      linkId: randomUUID(),
      at: { ...f.pin.at, pluginId: 'other', installationId: randomUUID() },
    });
    f.registry.invalidate([f.link, f.link]);
    expect(old.signal.aborted).toBe(true);
    f.registry.invalidate([f.link]);
    rebound.assertLive();
    other.assertLive();
    f.registry.onModuleDestroy();
  });

  it('ignores other connections, services and newer generations', () => {
    const f = fixture();
    const old = f.register();
    const next = f.register({ ...f.pin, revision: 6 });
    const separate = f.register({
      ...f.pin,
      serviceId: randomUUID(),
      linkId: randomUUID(),
    });
    f.registry.invalidate([{ ...f.connection, connectionId: randomUUID() }]);
    old.assertLive();
    f.registry.invalidate([f.connection]);
    expect(old.signal.aborted).toBe(true);
    next.assertLive();
    separate.assertLive();
    f.registry.onModuleDestroy();
  });

  it('invalidates the entire batch before reentrant listeners consume or unregister siblings', () => {
    const f = fixture();
    const a = f.register();
    const b = f.register();
    const other = f.register({ ...f.pin, linkId: randomUUID() });
    const consumed = vi.fn();
    const once = vi.fn();
    let replacement: PluginReadRegistration | undefined;
    a.signal.addEventListener('abort', () => {
      try {
        b.assertLive();
        consumed();
      } catch {
        /* already revoked */
      }
      b.unregister();
      f.registry.invalidate([f.link, { ...f.link, linkId: other.pin.linkId }]);
      replacement = f.register({ ...f.pin, linkId: randomUUID() });
    });
    b.signal.addEventListener('abort', once);
    const batch: ReadInvalidation[] = [f.link, f.link];
    f.registry.invalidate(batch);
    expect(consumed).not.toHaveBeenCalled();
    expect(once).toHaveBeenCalledTimes(1);
    expect(other.signal.aborted).toBe(true);
    expect(replacement?.signal.aborted).toBe(false);
    expect(f.listeners()).toBe(1);
    replacement?.unregister();
    expect(f.listeners()).toBe(0);
  });

  it('rejects both a pending decision and a late return before delivery', async () => {
    const f = fixture();
    const decision = f.register();
    const running = f.register();
    const deliver = vi.fn();
    let complete!: () => void;
    const response = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const waiting = waitForOperation(decision.signal, () => response);
    const late = response.then(() => {
      running.assertLive();
      deliver();
    });
    complete();
    f.registry.invalidate([f.connection]);
    expect(decision.signal.aborted).toBe(true);
    expect(running.signal.aborted).toBe(true);
    await expect(waiting).rejects.toThrow();
    await expect(late).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
    expect(f.listeners()).toBe(0);
  });

  it('seals registration before shutdown listeners and detaches every parent', () => {
    const f = fixture();
    const a = f.register();
    const b = f.register();
    const reopened = vi.fn();
    a.signal.addEventListener('abort', () => {
      try {
        reopened(f.register());
      } catch {
        /* closed */
      }
    });
    f.registry.onModuleDestroy();
    f.registry.onModuleDestroy();
    expect(reopened).not.toHaveBeenCalled();
    expect(a.signal.aborted && b.signal.aborted).toBe(true);
    expect(f.listeners()).toBe(0);
    expect(() => f.register()).toThrow();
  });
});

it('injects one receiver into both AgentModule writers per Nest context', async () => {
  const definitions: Provider[] = Reflect.getMetadata(
    MODULE_METADATA.PROVIDERS,
    AgentModule,
  );
  const tokens = new Set<unknown>([
    PluginReadRegistry,
    PluginService,
    McpCatalogService,
    PLUGIN_READ_INVALIDATED,
    MCP_READ_INVALIDATION,
  ]);
  const build = () =>
    Test.createTestingModule({
      providers: [
        ...definitions.filter((p) =>
          tokens.has(typeof p === 'function' ? p : p.provide),
        ),
        { provide: PrismaService, useValue: {} },
        { provide: PluginPackageStorage, useValue: {} },
        { provide: MCP_CATALOG_CONFIG, useValue: {} },
      ],
    }).compile();
  const one = await build();
  try {
    const registry = one.get(PluginReadRegistry);
    expect(one.get(PLUGIN_READ_INVALIDATED)).toBe(registry.invalidate);
    expect(one.get(MCP_READ_INVALIDATION)).toBe(registry.invalidate);
    expect(one.get(PluginService)).toMatchObject({
      notifyReads: registry.invalidate,
    });
    expect(one.get(McpCatalogService)).toMatchObject({
      notifyReadInvalidation: registry.invalidate,
    });
    const f = fixture(registry);
    const a = f.register();
    const two = await build();
    const b = two
      .get(PluginReadRegistry)
      .register(f.login, f.pin, f.parent.signal);
    try {
      registry.invalidate([f.link]);
      expect(a.signal.aborted).toBe(true);
      b.assertLive();
    } finally {
      await two.close();
    }
    expect(b.signal.aborted).toBe(true);
    expect(f.listeners()).toBe(0);
  } finally {
    await one.close();
  }
});
