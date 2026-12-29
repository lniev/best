import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  aiModelSchema,
  mcpDecisionSchema,
  type McpApprovalList,
  type McpDecision,
  type McpFailure,
  type McpResult,
} from '@best/contracts';
import { McpClientError } from '@best/mcp-client';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import type { Request } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { waitForOperation } from '../../runtime/wait-for-operation.js';
import { McpCatalogError, McpCatalogService } from '../catalog/index.js';
import { ApprovalAttempt, type ApprovalLogin } from './approval-attempt.js';
import {
  activeLogin,
  invokeRemote,
  type RemoteApprovalRun,
} from './remote-invocation.js';

const claims = z.object({
  sub: z.string().regex(/^[1-9]\d{0,9}$/),
  sid: z.uuid(),
  exp: z.int(),
});

const referenceSchema = z.object({
  id: aiModelSchema.shape.id,
  providerId: aiModelSchema.shape.providerId,
  modelKey: aiModelSchema.shape.modelKey,
  maxOutputTokens: aiModelSchema.shape.maxOutputTokens,
});
const loginSchema = z.strictObject({
  userId: z.int().positive().max(2147483647),
  sessionId: z.uuid(),
});

@Injectable()
export class McpApprovalService implements OnModuleDestroy {
  // V2 personal calls share management revocations, never queues or decisions.
  private readonly listeners = new Set<
    (userId: number, connectionId: string) => void
  >();
  onConnectionRevoked(
    listener: (userId: number, connectionId: string) => void,
  ) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private readonly attempts = new Set<ApprovalAttempt>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: McpCatalogService,
    private readonly jwt: JwtService,
  ) {}

  async login(request: Request): Promise<ApprovalLogin> {
    // JwtAuthGuard currently projects only sub. Never trust an unsigned sid
    // header, a client-supplied session ID, or a hash of a rotating JWT.
    const token = /^Bearer (\S+)$/i.exec(
      request.headers.authorization ?? '',
    )?.[1];
    if (!token) throw new BusinessException(ErrorCode.UNAUTHORIZED);
    let login: ApprovalLogin;
    try {
      const { sub, sid } = claims.parse(await this.jwt.verifyAsync(token));
      const userId = Number(sub);
      if (
        userId > 2147483647 ||
        (request as Request & { user?: { sub: string } }).user?.sub !== sub
      )
        throw new BusinessException(ErrorCode.TOKEN_INVALID);
      login = Object.freeze({ userId, sessionId: sid });
    } catch (error) {
      throw new BusinessException(
        error instanceof TokenExpiredError
          ? ErrorCode.TOKEN_EXPIRED
          : ErrorCode.TOKEN_INVALID,
      );
    }
    if (!(await activeLogin(this.prisma, login)))
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    return login;
  }

  async list(login: ApprovalLogin): Promise<McpApprovalList> {
    const attempts = [...this.attempts].filter((attempt) =>
      attempt.belongsTo(login),
    );
    const previews = await Promise.all(
      attempts.map((attempt) => attempt.checkedPreview()),
    );
    return {
      list: previews.map((read) => read()).filter((item) => item !== undefined),
    };
  }

  async decide(login: ApprovalLogin, input: McpDecision): Promise<null> {
    const decision = mcpDecisionSchema.safeParse(input);
    if (!decision.success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    for (const attempt of this.attempts) {
      if (attempt.belongsTo(login) && (await attempt.decide(decision.data)))
        return null;
    }
    throw new BusinessException(ErrorCode.NOT_FOUND);
  }

  async invoke(input: RemoteApprovalRun): Promise<McpResult | McpFailure> {
    const callId = randomUUID();
    const { signal } = input;
    const login = loginSchema.safeParse(input.login);
    const reference = referenceSchema.safeParse(input.reference);
    if (!login.success || !reference.success)
      return { callId, reason: 'denied' };
    const attempt = new ApprovalAttempt(
      login.data,
      signal,
      input.waiting,
      input.autoForEnabledTool === true,
    );
    this.attempts.add(attempt);
    try {
      // Snapshot everything except the trusted callbacks and live signal
      // before yielding to the first authorization check.
      const run = {
        login: attempt.login,
        signal,
        turn: { ...input.turn },
        reference: reference.data,
        selection: { ...input.selection },
        source: structuredClone(input.source),
        arguments: structuredClone(input.arguments),
        pending: input.pending,
        running: input.running,
        authorize: input.authorize,
        ...(input.autoForEnabledTool === true &&
          { autoForEnabledTool: true as const }),
      };
      const result = await waitForOperation(attempt.signal, () =>
        invokeRemote(this.prisma, this.catalog, attempt, run, callId),
      );
      attempt.assertLive();
      return result;
    } catch (error) {
      const failure = attempt.signal.aborted ? attempt.signal.reason : error;
      if (signal.aborted) return { callId, reason: 'cancelled' };
      return {
        callId,
        reason:
          failure instanceof McpClientError ||
          failure instanceof McpCatalogError
            ? failure.reason
            : 'unavailable',
      };
    } finally {
      attempt.cancel();
      this.attempts.delete(attempt);
    }
  }

  revoke(login: ApprovalLogin) {
    for (const attempt of this.attempts)
      if (attempt.belongsTo(login)) attempt.cancel('denied');
  }
  revokeConnection(userId: number, connectionId: string) {
    for (const listener of this.listeners) listener(userId, connectionId);
    for (const attempt of this.attempts)
      if (
        attempt.login.userId === userId &&
        attempt.connectionId === connectionId
      )
        attempt.cancel('denied');
  }
  onModuleDestroy() {
    this.listeners.clear();
    for (const attempt of this.attempts) attempt.cancel();
  }
}
