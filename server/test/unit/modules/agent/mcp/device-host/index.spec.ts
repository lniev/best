import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterEach, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../../../../src/database/prisma.service.js';
import type { AuthSessionLifecycle } from '../../../../../../src/modules/auth/auth-session-lifecycle.js';
import type { McpCatalogService } from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import { DeviceHub } from '../../../../../../src/modules/agent/mcp/device/index.js';
import {
  DeviceHost,
  type DeviceHostConfig,
} from '../../../../../../src/modules/agent/mcp/device-host/index.js';
import { fixture } from '../device/device.fixture.js';

const listener = vi.hoisted(() => ({ listen: vi.fn(), close: vi.fn() }));
vi.mock(
  '../../../../../../src/modules/agent/mcp/device-host/listener.js',
  () => ({
    settings: (config: DeviceHostConfig) => ({ ...config, trusted: new Map() }),
    DeviceListener: class {
      listen = listener.listen;
      close = listener.close;
    },
  }),
);
function setup(config?: DeviceHostConfig | null) {
  const s = fixture('tls://localhost:9443');
  const modelId = randomUUID();
  const findFirst = vi.fn(
    async (): Promise<{ conversation: { modelId: string } } | null> => ({
      conversation: { modelId },
    }),
  );
  const db = { message: { findFirst } } as unknown as PrismaService;
  const detach = vi.fn();
  const subscribe = vi.fn(() => detach);
  const active = vi.fn(async () => true);
  const lifecycle = {
    onInvalidated: subscribe,
    active,
  } as unknown as AuthSessionLifecycle;
  const host = new DeviceHost(
    db,
    s.catalog as McpCatalogService,
    lifecycle,
    config,
  );
  const signal = new AbortController().signal;
  const claim = () =>
    host.claim(
      s.login,
      'a'.repeat(43),
      s.message,
      s.request.assistantId,
      signal,
    );
  return {
    ...s,
    host,
    findFirst,
    detach,
    subscribe,
    active,
    modelId,
    claim,
    signal,
  };
}
const config = {
  endpoint: 'tls://localhost:9443',
  bind: '127.0.0.1',
  cert: 'synthetic',
  key: 'synthetic',
  devices: [],
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
it('leaves the host off by default or when explicitly disabled', async () => {
  vi.stubEnv('MCP_DEVICE_HOST', undefined);
  const off = setup();
  await off.host.onModuleInit();
  await expect(off.claim()).rejects.toThrow('unavailable');
  await expect(off.host.exchange(off.login, {}, off.signal)).rejects.toThrow(
    'unavailable',
  );
  await off.host.onModuleDestroy();
  vi.stubEnv('MCP_DEVICE_HOST', 'invalid');
  const disabled = setup(null);
  await disabled.host.onModuleInit();
  await disabled.host.onModuleDestroy();
  expect(listener.listen).not.toHaveBeenCalled();
  expect(off.subscribe).not.toHaveBeenCalled();
  expect(disabled.active).not.toHaveBeenCalled();
});
it('tears down a failed listener once without surfacing configuration or affecting ordinary startup', async () => {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  listener.listen.mockRejectedValueOnce(new Error('sensitive'));
  const s = setup(config);
  await s.host.onModuleInit();
  await s.host.onModuleDestroy();
  expect(listener.close).toHaveBeenCalledOnce();
  expect(s.detach).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledExactlyOnceWith('Device host unavailable');
  await expect(s.claim()).rejects.toThrow('unavailable');
});
it('requires a live assistant owned by the caller and uses only its persisted model for X2', async () => {
  const s = setup(config);
  const claim = vi
    .spyOn(DeviceHub.prototype, 'claim')
    .mockRejectedValue(new Error('invalid proof'));
  await s.host.onModuleInit();
  try {
    s.active.mockResolvedValueOnce(false);
    await expect(s.claim()).rejects.toThrow('unavailable');
    expect(s.findFirst).not.toHaveBeenCalled();
    s.findFirst.mockResolvedValueOnce(null);
    await expect(s.claim()).rejects.toThrow('unavailable');
    expect(claim).not.toHaveBeenCalled();
    await expect(s.claim()).rejects.toThrow('unavailable');
    expect(s.findFirst).toHaveBeenCalledWith({
      where: {
        id: s.request.assistantId,
        role: 'assistant',
        status: 'generating',
        conversationId: s.message.conversationId,
        clientMessageId: s.message.clientMessageId,
        conversation: { userId: s.login.userId, deletedAt: null },
      },
      select: { conversation: { select: { modelId: true } } },
    });
    expect(claim).toHaveBeenCalledExactlyOnceWith(
      s.login,
      'a'.repeat(43),
      { ...s.message, destination: s.modelId },
      s.request.assistantId,
      s.signal,
    );
  } finally {
    await s.host.onModuleDestroy();
  }
  expect(s.detach).toHaveBeenCalledOnce();
});
