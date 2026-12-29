import { ErrorCode, type SkillToolList } from '@best/contracts';
import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import { loadMcpDefinition, type McpChatContext } from '../tool/mcp-run.js';
import { McpApprovalService } from './approval/index.js';
import { McpCatalogService } from './catalog/index.js';
import { DeviceHost } from './device-host/index.js';
import { McpManagementService } from './management/mcp-management.service.js';

function deny(): never {
  throw new BusinessException(ErrorCode.FORBIDDEN);
}

// Main uses the configured public HTTPS authority. The API may be behind
// TLS termination. Do not derive an authority from X-Forwarded-* or a body.
function requireDevicePost(request: Request, path: string) {
  const { origin, host, 'sec-fetch-site': site } = request.headers;
  for (const header of [
    'host',
    'origin',
    'authorization',
    'content-type',
    'content-encoding',
    'sec-fetch-site',
    'x-best-device-proof',
  ]) {
    if ((request.headersDistinct[header]?.length ?? 0) > 1) deny();
  }
  if (
    !host ||
    !origin ||
    (site !== undefined && site !== 'same-origin') ||
    (origin !== 'https://' + host &&
      !(
        request.protocol === 'http' &&
        /^127\.0\.0\.1:\d+$/.test(host) &&
        origin === 'http://' + host
      )) ||
    request.method !== 'POST' ||
    request.originalUrl !== path ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(
      request.headers['content-type'] ?? '',
    ) ||
    (request.headers['content-encoding'] ?? 'identity') !== 'identity'
  )
    deny();
}

function responseEnd(response: Response) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (response.destroyed || response.writableFinished) stop();
  else {
    response.once('close', () => {
      // Nest cancels the returned web stream on this same close event.
      // Let its cancel() mark a user stop before releasing the login watch,
      // which Chat treats as a permission failure. Admission has no reader yet.
      if (response.headersSent && !response.writableFinished)
        setImmediate(stop);
      else stop();
    });
    response.once('finish', stop);
    response.once('error', stop);
  }
  return controller.signal;
}

@Injectable()
export class McpHttpService implements OnModuleInit, OnModuleDestroy {
  private readonly detach: (() => void)[] = [];
  constructor(
    private readonly sessions: AuthSessionLifecycle,
    private readonly approvals: McpApprovalService,
    private readonly management: McpManagementService,
    private readonly catalog: McpCatalogService,
    private readonly devices: DeviceHost,
  ) {}

  onModuleInit() {
    this.detach.push(
      this.sessions.onInvalidated((login) => this.approvals.revoke(login)),
      this.sessions.onInvalidated((login) => this.management.revoke(login)),
    );
  }

  onModuleDestroy() {
    for (const remove of this.detach.splice(0)) remove();
  }

  async login(request: Request): Promise<AuthLogin | undefined> {
    return (await this.sessions.current(request)) ?? undefined;
  }

  async exchange(request: Request, response: Response, input: unknown) {
    try {
      requireDevicePost(request, '/api/agent/mcp/device-session');
      const login = await this.login(request);
      if (!login) deny();
      const signal = this.sessions.watch(login, responseEnd(response));
      signal.throwIfAborted();
      const result = await this.devices.exchange(login, input, signal);
      if (!(await this.sessions.active(login, signal))) deny();
      return result;
    } catch {
      deny();
    }
  }

  async context(
    request: RawBodyRequest<Request>,
    response: Response,
    conversationId: string,
    clientMessageId: string,
  ): Promise<McpChatContext | undefined> {
    const proof = request.headers['x-best-device-proof'];
    const login = await this.login(request);
    if (!login) {
      if (proof !== undefined) deny();
      return;
    }
    if (proof === undefined) {
      const end = responseEnd(response);
      if (end.aborted) throw new Error('response ended');
      const lifetime = new AbortController();
      const onResponseEnd = () => lifetime.abort();
      let detached = false;
      let closed = false;
      const signal = this.sessions.watch(login, lifetime.signal);
      try {
        end.addEventListener('abort', onResponseEnd);
        signal.throwIfAborted();
      } catch (error) {
        end.removeEventListener('abort', onResponseEnd);
        lifetime.abort();
        throw error;
      }
      const lifecycle = {
        detach(): boolean {
          if (detached || closed) return false;
          if (signal.aborted || lifetime.signal.aborted || end.aborted)
            return false;
          detached = true;
          end.removeEventListener('abort', onResponseEnd);
          return true;
        },
        close(): void {
          if (closed) return;
          closed = true;
          detached = true;
          end.removeEventListener('abort', onResponseEnd);
          lifetime.abort();
        },
      };
      return Object.freeze({ login, signal, lifecycle });
    }
    const signal = this.sessions.watch(login, responseEnd(response));
    signal.throwIfAborted();
    requireDevicePost(
      request,
      '/api/agent/conversations/' + conversationId + '/messages',
    );
    if (
      typeof proof !== 'string' ||
      !/^[\w-]{43}$/.test(proof) ||
      Buffer.from(proof, 'base64url').toString('base64url') !== proof ||
      !request.rawBody?.length
    )
      deny();
    const body = Buffer.from(request.rawBody);
    let consumed = false;
    const claim: NonNullable<McpChatContext['claim']> = async (
      assistantId,
      parent,
    ) => {
      if (consumed || response.destroyed) deny();
      consumed = true;
      const current = AbortSignal.any([signal, parent]);
      if (!(await this.sessions.active(login, current)) || response.destroyed)
        deny();
      return this.devices.claim(
        login,
        proof,
        { conversationId, clientMessageId, body },
        assistantId,
        current,
      );
    };
    return Object.freeze({ login, signal, claim });
  }

  async skillTools(
    login: AuthLogin,
    signal: AbortSignal,
  ): Promise<SkillToolList> {
    const list: SkillToolList['list'] = [];
    const owner = { userId: login.userId };
    const lifetime = new AbortController();
    const current = this.sessions.watch(
      login,
      AbortSignal.any([signal, lifetime.signal]),
    );
    try {
      for (const connection of await this.catalog.list(owner, current)) {
        if (
          connection.transport !== 'streamable-http' ||
          !connection.enabled ||
          connection.status !== 'available'
        )
          continue;
        const tools = await this.catalog.tools(
          owner,
          connection.connectionId,
          current,
        );
        for (const tool of tools.list) {
          if (tool.status !== 'available') continue;
          const binding = await this.catalog.resolve(owner, tool.id, current);
          if (!binding) continue;
          const {
            id,
            name,
            description,
            effect,
            status,
            transport,
            connectionId,
            serviceId,
            revision,
          } = binding.tool;
          if (
            transport === 'streamable-http' &&
            status === 'available' &&
            id === tool.id &&
            connectionId === connection.connectionId &&
            serviceId === connection.serviceId &&
            revision === connection.revision &&
            (await loadMcpDefinition(this.catalog, owner, binding, current))
          )
            list.push({ id, name, description, effect, status });
        }
      }
      if (!(await this.sessions.active(login, current))) deny();
      return { list };
    } finally {
      lifetime.abort();
    }
  }
}
