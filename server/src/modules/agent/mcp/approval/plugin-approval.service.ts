import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  mcpApprovalListV2Schema,
  mcpDecisionSchema,
  type McpDecision,
  type McpResult,
} from '@best/contracts';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { ModelCatalogService } from '../../../admin/model/model-catalog.service.js';
import { AuthSessionLifecycle } from '../../../auth/auth-session-lifecycle.js';
import type { PluginTurnAuthority } from '../../conversation/plugin-history.js';
import type { HistoryCall } from '../../conversation/tool-history.js';
import {
  TOTAL_TIMEOUT_MS,
  type ModelReference,
} from '../../model/model.service.js';
import type { PluginSession } from '../../plugin/plugin-http.js';
import { PluginReadBindingService } from '../../plugin/plugin-read-binding.service.js';
import { PluginPackageStorage } from '../../plugin/storage/plugin-package.storage.js';
import { waitForOperation } from '../../runtime/wait-for-operation.js';
import {
  allow,
  checked,
  sourceSchema,
  turnSchema,
  type CatalogTurn,
} from '../catalog/catalog-policy.js';
import { McpCatalogService, McpCatalogError } from '../catalog/index.js';
import type {
  ApprovalSelection,
  ApprovalServices,
  ChatTurn,
  Route,
} from './chat-approval-access.js';
import {
  executeApproved,
  newCall,
  type ChatApprovalRun,
  type ChatWait,
  type PersonalRun,
} from './chat-approval-run.js';
import { deliveries } from './chat-delivery.js';
import { McpApprovalService } from './mcp-approval.service.js';

export type { ApprovalSelection, ChatApprovalRun };
export type ChatApprovals = PluginTurnAuthority & {
  bind(turn: CatalogTurn, reference: ModelReference): void;
  invokePlugin(
    selection: ApprovalSelection,
    run: ChatApprovalRun,
  ): Promise<{ ticket: object; result: McpResult }>;
  invokePersonal(run: PersonalRun): Promise<McpResult>;
  beforeModel(
    reference: ModelReference,
    calls: readonly HistoryCall[],
    signal: AbortSignal,
  ): Promise<() => void>;
  close(): void;
};

@Injectable()
export class PluginApprovalService implements OnModuleDestroy {
  private readonly attempts = new Set<ChatWait>();
  private readonly turns = new Set<string>();
  private readonly shutdown = new AbortController();
  private readonly services: ApprovalServices;

  constructor(
    @Inject(PrismaService) db: PrismaService,
    @Inject(ModelCatalogService) models: ModelCatalogService,
    @Inject(PluginPackageStorage) storage: PluginPackageStorage,
    @Inject(PluginReadBindingService) bindings: PluginReadBindingService,
    @Inject(McpCatalogService) catalog: McpCatalogService,
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
    @Inject(McpApprovalService) private readonly legacy: McpApprovalService,
  ) {
    this.services = { db, models, storage, bindings, catalog };
  }

  onModuleDestroy() {
    this.shutdown.abort();
  }

  async list(session: PluginSession) {
    await session.assertCurrent();
    const attempts = [...this.attempts].filter((item) =>
      item.belongsTo(session),
    );
    const previews = await Promise.all(
      attempts.map((item) => item.checkedPreview()),
    );
    await session.assertCurrent();
    session.assertLive();
    const parsed = mcpApprovalListV2Schema.safeParse({
      protocolVersion: 2,
      list: previews.map((read) => read()).filter((item) => item !== undefined),
    });
    if (!parsed.success) throw new BusinessException(ErrorCode.INTERNAL_ERROR);
    return parsed.data;
  }

  async decide(session: PluginSession, input: McpDecision): Promise<null> {
    const parsed = mcpDecisionSchema.safeParse(input);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    await session.assertCurrent();
    for (const attempt of this.attempts) {
      if (
        attempt.belongsTo(session) &&
        (await attempt.decide(parsed.data, () => session.assertLive()))
      )
        return null;
    }
    throw new BusinessException(ErrorCode.NOT_FOUND);
  }

  open(session: PluginSession, parent: AbortSignal): ChatApprovals {
    const login = { userId: session.userId, sessionId: session.sessionId };
    const stop = new AbortController();
    const validUntil = Date.now() + TOTAL_TIMEOUT_MS;
    const deadline = performance.now() + TOTAL_TIMEOUT_MS;
    const lifetime = AbortSignal.any([
      parent,
      stop.signal,
      this.shutdown.signal,
      session.signal,
      AbortSignal.timeout(TOTAL_TIMEOUT_MS),
    ]);
    const signal = this.sessions.watch(login, lifetime);
    const delivery = deliveries(this.services);
    const used = new Set<string>();
    // Keep personal revocation attached through the final synchronous send.
    // Plugin sources use the registration for their exact original pin.
    const personalConnections = new Set<string>();
    const detach = this.legacy.onConnectionRevoked((userId, connectionId) => {
      if (userId === login.userId && personalConnections.has(connectionId))
        stop.abort();
    });
    let owner: ChatTurn | undefined;
    const assertLive = () => {
      allow(
        !signal.aborted &&
          Date.now() < validUntil &&
          performance.now() < deadline &&
          session.userId === login.userId &&
          session.sessionId === login.sessionId,
      );
      session.assertLive();
    };
    const close = () => {
      if (owner) this.turns.delete(owner.turn.assistantId);
      owner = undefined;
      detach();
      delivery.close();
      stop.abort();
    };
    if (signal.aborted) {
      close();
      throw new McpCatalogError('denied');
    }
    signal.addEventListener('abort', close, { once: true });

    const invoke = async (route: Route, input: ChatApprovalRun) => {
      assertLive();
      allow(owner);
      const run = { ...input, arguments: structuredClone(input.arguments) };
      const state = newCall(owner, route, run, used);
      const { attempt } = state;
      this.attempts.add(attempt);
      try {
        const live = owner;
        const { call, result } = await waitForOperation(attempt.signal, () =>
          executeApproved(
            this.services,
            live,
            route,
            run,
            state,
            personalConnections,
          ),
        );
        attempt.assertLive();
        return { ticket: delivery.add(call), result };
      } finally {
        this.attempts.delete(attempt);
        attempt.cancel();
      }
    };
    return Object.freeze({
      bind: (turn: CatalogTurn, reference: ModelReference) => {
        assertLive();
        const parsed = checked(turnSchema, turn);
        allow(!owner && !this.turns.has(parsed.assistantId));
        owner = {
          turn: parsed,
          reference: structuredClone(reference),
          session,
          login,
          signal,
          assertLive,
          validUntil,
        };
        used.add(parsed.assistantId);
        this.turns.add(parsed.assistantId);
      },
      async invokePlugin(
        { scope, binding, registration }: ApprovalSelection,
        run: ChatApprovalRun,
      ) {
        try {
          const plugin = {
            scope: structuredClone(scope),
            binding: structuredClone(binding),
            registration,
          };
          const { ticket, result } = await invoke({ plugin }, run);
          allow(ticket);
          return { ticket, result };
        } catch {
          throw new McpCatalogError('denied');
        }
      },
      async invokePersonal(run: PersonalRun) {
        try {
          allow(
            owner &&
              isDeepStrictEqual(run.login, login) &&
              isDeepStrictEqual(run.turn, owner.turn) &&
              isDeepStrictEqual(run.reference, owner.reference),
          );
          const { result } = await invoke(
            {
              personal: checked(sourceSchema, run.source),
              selection: { ...run.selection },
            },
            run,
          );
          return result;
        } catch {
          throw new McpCatalogError('denied');
        }
      },
      take: (ticket: object) => delivery.take(ticket),
      async beforeModel(
        reference: ModelReference,
        calls: readonly HistoryCall[],
        active: AbortSignal,
      ) {
        try {
          allow(owner);
          return await delivery.prepare(owner, reference, calls, active);
        } catch {
          close();
          throw new McpCatalogError('denied');
        }
      },
      close,
    });
  }
}
