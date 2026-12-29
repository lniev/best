import { isPluginTurn } from './plugin-chat-proof.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  mcpToolIdSchema,
  type ChatActivityEntry,
  type McpSelection,
} from '@best/contracts';
import { z } from 'zod';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  ModelCatalogService,
  ModelReference,
} from '../../admin/model/model-catalog.service.js';
import type {
  AuthLogin,
  AuthSessionLifecycle,
} from '../../auth/auth-session-lifecycle.js';
import type { McpCatalogService, CatalogSource } from '../mcp/catalog/index.js';
import { loadMcpDefinition } from '../tool/mcp-run.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import { parseMetadata } from '../skill/skill-package.js';
import { availableVersion, withSkillUse } from '../skill/skill-selection.js';
import { parseActivities } from './activity-snapshot.js';
import { requestedMcp } from './mcp-turn.js';
import type { historyReader } from './tool-history.js';
import { originalModel } from './turn-model.js';

// This private terminal envelope deliberately cannot pass the history reader.
// It records a checkpoint boundary, never an invocation, result or approval.
const interruption = z.strictObject({
  interruptedMcp: z.string().regex(/^[0-9a-f]{64}$/),
  previous: z.json(),
  selectionCount: z.int().min(1).max(32),
});

type Request = {
  login: AuthLogin;
  conversationId: string;
  assistantId: string;
  question: { id: string; content: string };
  reference: ModelReference;
  selection?: McpSelection;
};

export function retryDigest(
  request: Request,
  activityId: string,
  status: string,
) {
  const { login, conversationId, assistantId, question, reference, selection } =
    request;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'mcp-before-dispatch-v1',
        login.userId,
        login.sessionId,
        conversationId,
        assistantId,
        question.id,
        question.content,
        selection?.toolIds,
        reference.id,
        reference.providerId,
        reference.modelKey,
        reference.maxOutputTokens,
        activityId,
        status,
      ]),
    )
    .digest('hex');
}

export function interruptedActivity(
  previous: readonly ChatActivityEntry[],
  next: readonly ChatActivityEntry[],
  status: string,
) {
  if (status !== 'failed' && status !== 'stopped') return;
  const mcp = previous.filter((entry) => entry.part.data.kind === 'mcp');
  if (mcp.length !== 1 || previous.at(-1) !== mcp[0]) return;
  const { part } = mcp[0];
  // B1 waits for the running checkpoint before calling the transport. A
  // final cancelled snapshot alone cannot distinguish the two approvals.
  if (
    part.data.kind !== 'mcp' ||
    part.data.connection !== 'remote' ||
    part.data.status !== 'pending'
  )
    return;
  const expected = structuredClone([...previous]);
  expected.at(-1)!.part.data.status =
    status === 'stopped' ? 'cancelled' : 'failed';
  if (isDeepStrictEqual(expected, next)) return part.id;
}

export const retryFields = {
  id: true,
  modelId: true,
  role: true,
  sequence: true,
  status: true,
  activities: true,
  content: true,
  toolHistory: true,
  mcpHistoryHash: true,
  parent: {
    select: {
      id: true,
      content: true,
      requestedMcp: true,
      attachmentMeta: true,
    },
  },
  mcpSelections: {
    select: { toolId: true, proof: true },
    orderBy: { toolId: 'asc' },
  },
  ...withSkillUse,
} as const satisfies Prisma.MessageSelect;

type Attempt = Prisma.MessageGetPayload<{ select: typeof retryFields }>;
type Revision = { id: string; revision: number; serviceId: string };
type Review = {
  row: Attempt;
  reference: ModelReference;
  revisions: Revision[];
  pending: boolean;
};

export function needsReview(row: Attempt) {
  const entries = parseActivities(
    row.id,
    row.activities,
    row.content,
    row.status,
  );
  return (
    !entries ||
    entries.some((entry) => entry.part.data.kind === 'mcp') ||
    interruption.safeParse(row.toolHistory).success ||
    !!row.mcpHistoryHash ||
    !!row.mcpSelections?.length
  );
}

type Dependencies = {
  db: PrismaService;
  models: ModelCatalogService;
  catalog: McpCatalogService;
  sessions: AuthSessionLifecycle;
  reader: ReturnType<typeof historyReader>;
};

// N.historyBinding takes a shared lock on the original conversation. Review
// outside admission's exclusive lock, then fence the reviewed snapshot below.
export async function reviewRetry(
  services: Dependencies,
  login: AuthLogin,
  conversationId: string,
  assistantId: string,
  parent = new AbortController().signal,
): Promise<Review | undefined> {
  const { db, models, catalog, sessions, reader } = services;
  const { userId } = login;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(2000)]);
  try {
    return await waitForOperation(signal, async () => {
      const latest = await db.message.findFirst({
        where: { conversationId, conversation: { userId, deletedAt: null } },
        orderBy: { sequence: 'desc' },
        select: {
          ...retryFields,
          conversation: { select: { modelId: true, creationModelId: true } },
        },
      });
      if (
        !latest ||
        latest.id !== assistantId ||
        latest.role !== 'assistant' ||
        (latest.status !== 'stopped' && latest.status !== 'failed') ||
        !latest.parent ||
        latest.parent.attachmentMeta != null ||
        isPluginTurn(latest.toolHistory) ||
        !needsReview(latest) ||
        !(await sessions.active(login, signal))
      )
        return;
      const { conversation, ...row } = latest;
      const question = latest.parent;
      const reference = await db.$transaction((tx) =>
        models.resolveModel(
          tx,
          userId,
          row.modelId ?? originalModel(conversation),
        ),
      );
      const selection = requestedMcp(question.requestedMcp);
      const entries = parseActivities(
        assistantId,
        row.activities,
        row.content,
        row.status,
      );
      if (!entries) return;
      const record = interruption.safeParse(row.toolHistory);
      const active = entries.filter((entry) => entry.part.data.kind === 'mcp');
      const last = active.at(-1)?.part;
      if (record.success) {
        if (
          row.mcpSelections.length !== record.data.selectionCount ||
          active.length !== 1 ||
          !last ||
          last !== entries.at(-1)?.part ||
          last.data.kind !== 'mcp' ||
          last.data.connection !== 'remote' ||
          last.data.status !==
            (row.status === 'stopped' ? 'cancelled' : 'failed') ||
          record.data.interruptedMcp !==
            retryDigest(
              {
                login,
                conversationId,
                assistantId,
                question,
                reference,
                selection,
              },
              last.id,
              row.status,
            )
        )
          return;
      }
      // A prior successful result can only use the existing fully verified
      // path. In-flight, invalid and unapproved results may never fall back.
      const prior = await reader.read(
        conversationId,
        assistantId,
        record.success ? record.data.previous : row.toolHistory,
        record.success ? entries.slice(0, -1) : entries,
        row.mcpHistoryHash,
      );
      if (
        !prior ||
        (record.success &&
          prior.calls.some(
            (call) => mcpToolIdSchema.safeParse(call.source.id).success,
          ))
      )
        return;
      const direct = selection?.toolIds ?? [];
      const skill = row.skillUse;
      const declared = new Set<string>();
      if (skill) {
        if (!skill.activated) return;
        const ref = { id: skill.skillId, version: skill.version };
        const [version] = await db.$queryRaw<{ metadata: unknown }[]>`
          SELECT v.package_metadata AS metadata ${availableVersion(userId, ref, !skill.manual)}
        `;
        if (!version) return;
        const { requires = [], optional = [] } = parseMetadata(
          version.metadata,
        );
        for (const id of [...requires, ...optional]) declared.add(id);
        if (
          requires.some(
            (id) =>
              mcpToolIdSchema.safeParse(id).success &&
              !row.mcpSelections.some((item) => item.toolId === id),
          )
        )
          return;
      }
      if (
        direct.some(
          (id) => !row.mcpSelections.some((item) => item.toolId === id),
        )
      )
        return;
      const revisions = new Map<string, Revision>();
      let matches = false;
      const owner = { userId };
      for (const { toolId } of row.mcpSelections) {
        signal.throwIfAborted();
        const source: CatalogSource | undefined =
          skill && declared.has(toolId)
            ? {
                kind: 'skill',
                skill: { id: skill.skillId, version: skill.version },
              }
            : direct.includes(toolId)
              ? { kind: 'direct' }
              : undefined;
        if (!source) return;
        const binding = await catalog.resolve(owner, toolId, signal);
        if (
          !binding ||
          binding.tool.transport !== 'streamable-http' ||
          binding.tool.id !== toolId ||
          !(await loadMcpDefinition(catalog, owner, binding, signal)) ||
          (await catalog.historyBinding(
            owner,
            { conversationId, assistantId },
            toolId,
            source,
            signal,
          )) !== binding.bindingKey
        )
          return;
        const { connectionId: id, revision, serviceId, name } = binding.tool;
        revisions.set(id, { id, revision, serviceId });
        if (
          record.success &&
          last?.data.kind === 'mcp' &&
          last.data.name === name &&
          (await db.mcpConnection.findFirst({
            where: {
              id,
              userId,
              revision,
              serviceId,
              label: last.data.service,
              enabled: true,
              deletedAt: null,
            },
            select: { id: true },
          }))
        )
          matches = true;
      }
      if (
        (record.success && !matches) ||
        !(await sessions.active(login, signal))
      )
        return;
      return {
        row,
        reference,
        revisions: [...revisions.values()],
        pending: record.success,
      };
    });
  } catch {
    return;
  }
}

// Admission holds the conversation and current model/user locks. N serializes
// all directory mutations on this user. Recheck the login under a row lock.
export async function retryStillCurrent(
  tx: Prisma.TransactionClient,
  row: Attempt,
  reference: ModelReference,
  login: AuthLogin | undefined,
  reviewed: Review | undefined,
) {
  if (
    !login ||
    !reviewed ||
    isPluginTurn(row.toolHistory) ||
    !isDeepStrictEqual(reviewed.row, row) ||
    !isDeepStrictEqual(reviewed.reference, reference)
  )
    return false;
  const [session] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM auth_sessions WHERE id=${login.sessionId}::uuid AND user_id=${login.userId}
      AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE
  `;
  if (session?.id !== login.sessionId) return false;
  const { revisions } = reviewed;
  return (
    !revisions.length ||
    (await tx.mcpConnection.count({
      where: {
        userId: login.userId,
        deletedAt: null,
        enabled: true,
        deviceId: null,
        OR: revisions,
      },
    })) === revisions.length
  );
}
