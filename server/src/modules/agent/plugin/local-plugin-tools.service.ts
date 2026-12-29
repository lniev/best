import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  localPluginDirectorySchema,
  localPluginOutputSchema,
  localPluginRequestSchema,
  mcpResultSchema,
  pluginAppInvocationSchema,
  type LocalPluginRequest,
  type LocalPluginDirectory,
  type PluginReadLink,
} from '@best/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { lockLocalDevice } from '../../devices/local-device.js';
import { protect } from '../mcp/approval/remote-invocation.js';
import { allow, checked, McpCatalogError } from '../mcp/catalog/catalog-policy.js';
import { McpCatalogService } from '../mcp/catalog/index.js';
import { RemoteAppReadTransport } from '../mcp/remote/app-read-transport.js';
import type { PluginSession } from './plugin-http.js';
import type { CurrentPluginTool, PluginReadAccess } from './plugin-read-binding.service.js';
import { PluginReadBindingService } from './plugin-read-binding.service.js';
import { PluginReadRegistry } from './plugin-read-registry.js';
import { PluginService } from './plugin.service.js';

@Injectable()
export class LocalPluginToolsService {
  private readonly transport: RemoteAppReadTransport;

  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(AuthSessionLifecycle) private readonly sessions: AuthSessionLifecycle,
    @Inject(PluginService) private readonly plugins: PluginService,
    @Inject(PluginReadBindingService) private readonly bindings: PluginReadBindingService,
    @Inject(PluginReadRegistry) private readonly registry: PluginReadRegistry,
    @Inject(McpCatalogService) private readonly catalog: McpCatalogService,
  ) {
    this.transport = new RemoteAppReadTransport(this.catalog, this.sessions);
  }

  private async device(session: PluginSession, input: LocalPluginRequest, op: 'start' | 'check') {
    session.signal.throwIfAborted();
    await session.assertCurrent();
    const { deviceId, deviceSecret } = input;
    await this.db.$transaction((tx) =>
      lockLocalDevice(tx, session.userId, { deviceId, deviceSecret, op }),
    );
    await session.assertCurrent();
    session.signal.throwIfAborted();
  }

  private async current(access: PluginReadAccess, link: PluginReadLink) {
    const tool = await access.transaction((tx) => access.current(tx, link));
    if (
      !tool ||
      tool.binding.tool.effect !== 'read' ||
      tool.binding.tool.status !== 'available' ||
      tool.binding.tool.transport !== 'streamable-http'
    )
      throw new McpCatalogError('denied');
    return tool;
  }

  private async remote(tool: CurrentPluginTool, value: unknown, signal: AbortSignal) {
    const { pin, origin, hasCredential } = tool;
    const remote = await this.catalog.remoteBinding(
      pin.at.userId,
      { connectionId: pin.connectionId, expectedRevision: pin.revision },
      signal,
    );
    allow(
      remote.ownerId === pin.at.userId &&
        remote.connectionId === pin.connectionId &&
        remote.revision === pin.revision &&
        remote.serviceId === pin.serviceId &&
        new URL(remote.endpoint).origin === origin &&
        (remote.credential !== undefined) === hasCredential,
    );
    signal.throwIfAborted();
    protect(value, remote.credential);
  }

  async handle(session: PluginSession, raw: LocalPluginRequest, signal: AbortSignal) {
    const scoped = { ...session, signal };
    try {
      const input = checked(localPluginRequestSchema, raw);
      await this.device(scoped, input, input.op === 'list' ? 'start' : 'check');
      if (input.op === 'list') return await this.list(session, scoped, input);
      const { at, link } = input;
      const access = await this.bindings.prepare(scoped, at, signal);
      if (!access.declaration.chatTools.includes(link.ref))
        throw new BusinessException(ErrorCode.FORBIDDEN);
      const tool = await this.current(access, link);
      const { definition, pin } = tool;
      const login = { userId: session.userId, sessionId: session.sessionId };
      const registration = this.registry.register(login, pin, signal);
      const combined = AbortSignal.any([signal, registration.signal]);
      const check = async (scope: AbortSignal) => {
        try {
          scope.throwIfAborted();
          registration.assertLive();
          await session.assertCurrent();
          await this.device(scoped, input, 'check');
          const live = await this.current(access, link);
          allow(
            isDeepStrictEqual(live.pin, registration.pin) &&
              isDeepStrictEqual(live.pin, pin) &&
              isDeepStrictEqual(live.binding, tool.binding),
          );
          scope.throwIfAborted();
          registration.assertLive();
        } catch {
          throw new BusinessException(ErrorCode.FORBIDDEN);
        }
      };
      try {
        const parsed = definition.input.strict().safeParse(input.args);
        if (!parsed.success || !isDeepStrictEqual(parsed.data, input.args))
          throw new McpCatalogError('invalid');
        const invocation = pluginAppInvocationSchema.parse({
          kind: 'app',
          callId: randomUUID(),
          connectionId: pin.connectionId,
          serviceId: pin.serviceId,
          revision: pin.revision,
          toolId: pin.toolId,
          arguments: parsed.data,
        });
        await check(combined);
        await this.remote(tool, input.args, combined);
        const gate = { claimed: false, dispatched: false };
        const beforeCall = async (parent: AbortSignal) => {
          allow(!gate.claimed);
          gate.claimed = true;
          await check(AbortSignal.any([combined, parent]));
          gate.dispatched = true;
        };
        const answer = await this.transport.dispatch({
          login,
          pin: registration.pin,
          binding: tool.binding,
          invocation,
          signal: combined,
          check,
          beforeCall,
        });
        allow(gate.dispatched);
        await check(combined);
        const result = checked(mcpResultSchema, answer);
        if (result.callId !== invocation.callId || !isDeepStrictEqual(result, answer))
          throw new McpCatalogError('invalid');
        const output = definition.output.strict().safeParse(result.output);
        if (!output.success || !isDeepStrictEqual(output.data, result.output))
          throw new McpCatalogError('invalid');
        await this.remote(tool, result.output, combined);
        await check(combined);
        combined.throwIfAborted();
        return localPluginOutputSchema.parse({ output: result.output });
      } finally {
        registration.unregister();
      }
    } catch (error) {
      if (error instanceof BusinessException) throw error;
      if (error instanceof McpCatalogError && error.reason === 'invalid')
        throw new BusinessException(ErrorCode.INVALID_PARAMS);
      throw new BusinessException(ErrorCode.FORBIDDEN);
    }
  }

  private async list(
    session: PluginSession,
    scoped: PluginSession,
    input: LocalPluginRequest,
  ) {
    const { list } = await this.plugins.listPluginCatalogV2(scoped);
    const tools: LocalPluginDirectory['tools'] = [];
    let checkedPlugins = 0;
    for (const item of list) {
      if (checkedPlugins >= 64 || tools.length >= 64) break;
      if (
        !('readDeclaration' in item) ||
        !item.readDeclaration ||
        !item.enabled ||
        item.source !== 'directory' ||
        item.removing
      )
        continue;
      checkedPlugins += 1;
      try {
        const options = await this.bindings.listPluginReadOptions(
          scoped,
          item.installationId,
          { expectedVersion: item.version, expectedRevisionId: item.revisionId },
        );
        const access = await this.bindings.prepare(scoped, options.at, scoped.signal);
        for (const link of options.links) {
          if (tools.length >= 64) break;
          if (!access.declaration.chatTools.includes(link.ref)) continue;
          try {
            const tool = await this.current(access, link);
            tools.push({
              at: options.at,
              link,
              pluginName: item.name,
              name: tool.definition.wireName,
              inputSchema: tool.definition.declaration.inputSchema,
            });
          } catch {
            scoped.signal.throwIfAborted();
            await session.assertCurrent();
            continue;
          }
        }
      } catch {
        scoped.signal.throwIfAborted();
        await session.assertCurrent();
        continue;
      }
    }
    await this.device(scoped, input, 'check');
    scoped.signal.throwIfAborted();
    return localPluginDirectorySchema.parse({ tools });
  }
}
