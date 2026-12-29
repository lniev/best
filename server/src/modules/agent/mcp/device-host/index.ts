import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../../../database/prisma.service.js';
import type {
  AuthSessionLifecycle,
  AuthLogin,
} from '../../../auth/auth-session-lifecycle.js';
import type { McpCatalogService } from '../catalog/index.js';
import {
  DeviceHub,
  type DeviceMessage,
  type DeviceTurn,
} from '../device/index.js';
import { loginSchema, requireDevice, ticket } from '../device/channel.js';
import { DeviceExchange, type Challenge, type Result } from './exchange.js';
import { DeviceListener, settings, type DeviceHostConfig } from './listener.js';

export type { DeviceHostConfig, Challenge, Result };

type Runtime = {
  hub: DeviceHub;
  exchange: DeviceExchange;
  listener: DeviceListener;
  detach: () => void;
};

export class DeviceHost {
  private readonly logger = new Logger(DeviceHost.name);
  private runtime?: Runtime;
  private stopped?: Promise<void>;
  private initialized = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: McpCatalogService,
    private readonly lifecycle: AuthSessionLifecycle,
    private readonly config?: DeviceHostConfig | null,
  ) {}

  async onModuleInit() {
    if (this.initialized || this.stopped) return;
    this.initialized = true;
    if (this.config === null || (!this.config && !process.env.MCP_DEVICE_HOST))
      return;
    try {
      const config = settings(this.config);
      const exchange = new DeviceExchange(
        this.prisma,
        this.lifecycle,
        config.endpoint,
        config.trusted,
      );
      const catalog = this.catalog;
      const hub = new DeviceHub(
        config.endpoint,
        {
          bindDevice: (userId, deviceId, keyHash, signal) =>
            exchange.bind(userId, keyHash, signal, () =>
              catalog.bindDevice(userId, deviceId, keyHash, signal),
            ),
          rotateDevice: catalog.rotateDevice.bind(catalog),
          unbindDevice: catalog.unbindDevice.bind(catalog),
          createLocal: catalog.createLocal.bind(catalog),
          publish: catalog.publish.bind(catalog),
          setToolEnabled: catalog.setToolEnabled.bind(catalog),
          resolve: catalog.resolve.bind(catalog),
        },
        exchange.sessions,
      );
      const listener = new DeviceListener(
        config,
        (socket, credential, spki, deviceId) => {
          const { login, keyHash, action } = exchange.consume(
            credential,
            spki,
            deviceId,
          );
          const life = new AbortController();
          socket.once('close', () => life.abort());
          exchange.track(keyHash, life);
          const signal = this.lifecycle.watch(login, life.signal);
          signal.throwIfAborted();
          signal.addEventListener('abort', () => socket.destroy(), {
            once: true,
          });
          if (action === 'pair') hub.approvePair(login, keyHash);
          hub.accept(socket);
        },
      );
      const detach = this.lifecycle.onInvalidated(async (login) => {
        exchange.discard(login);
        await hub.logout(login);
      });
      this.runtime = { hub, exchange, listener, detach };
      await listener.listen(() => {
        this.logger.error('Device listener stopped');
        void this.onModuleDestroy();
      });
    } catch {
      this.logger.error('Device host unavailable');
      await this.onModuleDestroy();
    }
  }

  async exchange(
    login: AuthLogin,
    input: unknown,
    signal: AbortSignal,
  ): Promise<Challenge | Result> {
    try {
      const runtime = this.runtime;
      requireDevice(runtime);
      return await runtime.exchange.exchange(runtime.hub, login, input, signal);
    } catch {
      throw new Error('unavailable');
    }
  }

  async claim(
    authenticated: AuthLogin,
    proof: string,
    message: Omit<DeviceMessage, 'destination'>,
    assistantId: string,
    signal: AbortSignal,
  ): Promise<DeviceTurn> {
    try {
      const runtime = this.runtime;
      requireDevice(runtime && ticket.safeParse(proof).success);
      const login = loginSchema.parse(authenticated);
      const { conversationId, clientMessageId } = message;
      const body = Buffer.from(message.body);
      requireDevice(await this.lifecycle.active(login, signal));
      const row = await this.prisma.message.findFirst({
        where: {
          id: assistantId,
          role: 'assistant',
          status: 'generating',
          conversationId,
          clientMessageId,
          conversation: { userId: login.userId, deletedAt: null },
        },
        select: { conversation: { select: { modelId: true } } },
      });
      requireDevice(row && !signal.aborted && runtime === this.runtime);
      return await runtime.hub.claim(
        login,
        proof,
        {
          conversationId,
          clientMessageId,
          body,
          destination: row.conversation.modelId,
        },
        assistantId,
        signal,
      );
    } catch {
      throw new Error('unavailable');
    }
  }

  onModuleDestroy(): Promise<void> {
    return (this.stopped ??= this.shutdown());
  }

  private async shutdown() {
    const runtime = this.runtime;
    this.runtime = undefined;
    if (!runtime) return;
    runtime.detach();
    runtime.exchange.close();
    const stopped = await Promise.allSettled([
      runtime.hub.close(),
      runtime.listener.close(),
    ]);
    if (stopped.some((item) => item.status === 'rejected'))
      this.logger.error('Device shutdown incomplete');
  }
}
