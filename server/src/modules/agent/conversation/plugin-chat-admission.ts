import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  conversationParamsSchema,
  readPluginToolDeclaration,
  sendPluginMessageSchema,
  type SendPluginMessage,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { originalModel, switchModel } from './turn-model.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type {
  ModelCatalogService,
  ModelReference,
} from '../../admin/model/model-catalog.service.js';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { checkAttempt } from '../mcp/catalog/catalog-selection.js';
import {
  McpCatalogError,
  turnSchema,
  type CatalogTurn,
} from '../mcp/catalog/catalog-policy.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import type {
  PluginReadAccess,
  PluginReadBindingService,
} from '../plugin/plugin-read-binding.service.js';
import type { PluginReadRegistry } from '../plugin/plugin-read-registry.js';
import { pluginReadRevision } from '../plugin/plugin-read-revision.js';
import {
  pluginReadSource,
  type PinnedRead,
  type ScopedRead,
} from '../plugin/plugin-read-source.js';
import { conflict, type Tx } from '../plugin/plugin-repository.js';
import type { PluginPackageStorage } from '../plugin/storage/plugin-package.storage.js';
import { parseMetadata } from '../skill/skill-package.js';
import { activatedVersion } from '../skill/skill-selection.js';
import type { SkillService } from '../skill/skill.service.js';
import { recoverStale } from './generation.js';
import { questionSnapshot } from './message-parts.js';
import {
  admitMcp,
  requestedMcp,
  turnBinding,
  type TurnContext,
} from './mcp-turn.js';
import {
  intentHash,
  loginHash,
  modelHash,
  pinHash,
  pluginProofFields,
  pluginToolPlan,
  readPluginProof,
} from './plugin-chat-proof.js';

export type PluginChatServices = {
  db: PrismaService;
  models: Pick<ModelCatalogService, 'resolveModel'>;
  skills: Pick<SkillService, 'bindSelection'>;
  bindings: Pick<PluginReadBindingService, 'prepare'>;
  storage: PluginPackageStorage;
  registry: PluginReadRegistry;
  beforeStart(reference: ModelReference): void;
  lockConversation(
    tx: Tx,
    userId: number,
    id: string,
  ): Promise<{
    id: string;
    modelId: string;
    creationModelId?: string | null;
    title: string;
    now: Date;
  }>;
};

function sameLogin(left: AuthLogin, right: AuthLogin) {
  return left.userId === right.userId && left.sessionId === right.sessionId;
}

function deny(): never {
  throw new BusinessException(ErrorCode.FORBIDDEN);
}

type Request = {
  login: AuthLogin;
  conversationId: string;
  input: SendPluginMessage;
};

// Use the same reconstruction before storage access, after waiting for the
// conversation lock, and under D2's transaction. Never return a duplicate body.
export async function originalPluginTurn(
  tx: Tx,
  locator: Request | (CatalogTurn & { login: AuthLogin }),
) {
  const { login, conversationId } = locator;
  const { userId } = login;
  const row = await tx.message.findFirst({
    where: {
      conversationId,
      ...('input' in locator
        ? { clientMessageId: locator.input.clientMessageId }
        : { id: locator.assistantId }),
      role: 'assistant',
      conversation: { userId, deletedAt: null },
    },
    select: {
      id: true,
      conversationId: true,
      clientMessageId: true,
      status: true,
      retryOf: true,
      toolHistory: true,
      mcpHistoryHash: true,
      modelId: true,
      conversation: { select: { modelId: true, creationModelId: true } },
      parent: {
        select: {
          id: true,
          role: true,
          status: true,
          content: true,
          clientMessageId: true,
          requestedMcp: true,
        },
      },
      skillUse: {
        select: {
          manual: true,
          activated: true,
          skillId: true,
          version: true,
        },
      },
    },
  });
  if (!row) return null;
  const proof = readPluginProof(row);
  const { parent, skillUse } = row;
  if (
    !proof ||
    ('input' in locator &&
      locator.input.modelId !== undefined &&
      locator.input.modelId.toLowerCase() !==
        (row.modelId ?? originalModel(row.conversation))) ||
    row.retryOf ||
    !parent ||
    parent.role !== 'user' ||
    parent.status !== 'completed' ||
    parent.clientMessageId !== row.clientMessageId
  )
    conflict();
  const identity = {
    userId,
    conversationId,
    questionId: parent.id,
    assistantId: row.id,
  };
  const { admission } = proof;
  const prior = sendPluginMessageSchema.safeParse({
    content: parent.content,
    clientMessageId: parent.clientMessageId,
    ...(parent.requestedMcp != null && {
      mcpSelection: requestedMcp(parent.requestedMcp),
    }),
    ...(skillUse?.manual && {
      skillId: skillUse.skillId,
      skillVersion: skillUse.version,
    }),
    pluginSelection: admission.selection,
  });
  if (
    !prior.success ||
    intentHash(identity, prior.data) !== admission.intentHash ||
    ('input' in locator &&
      intentHash(identity, locator.input) !== admission.intentHash)
  )
    conflict();
  return { row, admission, direct: prior.data.mcpSelection };
}

function chatScope(
  login: AuthLogin,
  turn: CatalogTurn,
  reference: ModelReference,
  pin: PinnedRead,
): ScopedRead {
  const { installationId, revisionId } = pin.at;
  return {
    login,
    use: { kind: 'chat', turn, reference },
    pin,
    origin: {
      kind: 'plugin',
      installationId,
      revisionId,
      ref: pin.ref,
      linkId: pin.linkId,
    },
  };
}

// Only inside D2's transaction, after the catalog, login and installation
// locks. Locators come from the original live attempt, never a proposed call.
// A later approval stage must independently prove its call and decisions.
export async function pluginChatEvidence(
  tx: Tx,
  models: PluginChatServices['models'],
  access: PluginReadAccess,
  login: AuthLogin,
  turn: CatalogTurn,
  linkId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  login = { userId: login.userId, sessionId: login.sessionId };
  turn = turnSchema.parse(turn);
  await checkAttempt(tx, { userId: login.userId }, turn, true);
  const stored = await originalPluginTurn(tx, { login, ...turn });
  if (
    !stored ||
    stored.row.id !== turn.assistantId ||
    stored.row.status !== 'generating' ||
    loginHash(login) !== stored.admission.loginHash
  )
    return null;
  const { row, admission, direct } = stored;
  if (
    (row.modelId ?? originalModel(row.conversation)) !==
    row.conversation.modelId
  )
    return null;
  const actual = await models.resolveModel(
    tx,
    login.userId,
    row.conversation.modelId,
  );
  if (
    actual.id !== row.conversation.modelId ||
    modelHash(actual) !== admission.modelHash
  )
    return null;
  const skill = row.skillUse;
  let metadata;
  if (skill?.activated) {
    const version = activatedVersion(
      { ...turn, userId: login.userId },
      { id: skill.skillId, version: skill.version },
      'generation',
    );
    const [active] = await tx.$queryRaw<{ metadata: unknown }[]>`
      SELECT v.package_metadata AS metadata
      ${version} FOR SHARE OF s,v,ms
    `;
    if (!active) return null;
    metadata = parseMetadata(active.metadata);
  }
  const plan = pluginToolPlan(
    admission.selection,
    direct,
    skill && metadata
      ? {
          id: skill.skillId,
          version: skill.version,
          requires: metadata.requires ?? [],
          optional: metadata.optional ?? [],
        }
      : undefined,
  );
  const index = plan.plugin.findIndex((link) => link.linkId === linkId);
  if (
    index < 0 ||
    !access.declaration.chatTools.includes(plan.plugin[index].ref)
  )
    return null;
  const latest = await access.current(tx, plan.plugin[index]);
  if (!latest || pinHash(latest.pin) !== admission.pinHashes[index])
    return null;
  const auth = await tx.authSession.findFirst({
    where: {
      id: login.sessionId,
      userId: login.userId,
      revokedAt: null,
    },
    select: { id: true, userId: true, expiresAt: true },
  });
  signal.throwIfAborted();
  if (!auth || auth.expiresAt.getTime() <= Date.now()) return null;
  return {
    scope: chatScope(
      { userId: auth.userId, sessionId: auth.id },
      { conversationId: row.conversationId, assistantId: row.id },
      actual,
      latest.pin,
    ),
    stage: 'selected' as const,
    validUntil: Math.min(auth.expiresAt.getTime(), Date.now() + 2000),
  };
}

type LiveTurn = {
  login: AuthLogin;
  session: PluginSession;
  access: PluginReadAccess;
  turn: CatalogTurn;
  reference: ModelReference;
  pins: readonly PinnedRead[];
  current: ReturnType<typeof turnBinding>['current'];
};

// The live selection handle exists only in the successful admission result.
// No read API turns a persisted proof (or a supplied scope) into an invocation.
function selectionHandle(services: PluginChatServices, live: LiveTurn) {
  const { session, login, access, turn, reference, pins, current } = live;
  const revisions = pluginReadRevision(
    services.db,
    services.storage,
    session,
    readPluginToolDeclaration,
  );
  return async (linkId: string, parent: AbortSignal) => {
    const bound = current();
    const chosen = pins.find((pin) => pin.linkId === linkId);
    if (!bound || !chosen || !sameLogin(bound.login, login)) deny();
    const registration = services.registry.register(
      login,
      chosen,
      AbortSignal.any([parent, bound.signal, session.signal]),
    );
    try {
      const scope = chatScope(login, turn, reference, registration.pin);
      const source = pluginReadSource(session, {
        ...revisions,
        async evidence(tx) {
          registration.assertLive();
          return pluginChatEvidence(
            tx,
            services.models,
            access,
            login,
            turn,
            linkId,
            registration.signal,
          );
        },
      });
      const binding = await source.check(scope, 'select', registration.signal);
      await session.assertCurrent();
      registration.assertLive();
      return { scope: structuredClone(scope), binding, registration };
    } catch (error) {
      registration.unregister();
      throw error;
    }
  };
}

async function admit(
  services: PluginChatServices,
  session: PluginSession,
  request: Request,
  context: TurnContext,
) {
  const { login, conversationId, input } = request;
  const { userId } = login;
  const { signal } = context;
  const { db, bindings, models, skills } = services;
  signal.throwIfAborted();
  await session.assertCurrent();
  if (!sameLogin(session, login)) deny();
  const existing = await originalPluginTurn(db, request);
  if (existing) {
    await session.assertCurrent();
    signal.throwIfAborted();
    return { kind: 'duplicate' as const, assistantId: existing.row.id };
  }
  signal.throwIfAborted();
  const { tools, ...at } = input.pluginSelection;
  if (!sameLogin(session, login)) deny();
  const access = await bindings.prepare(session, at, signal);
  const declaration = access.declaration;
  if (tools.some((link) => !declaration.chatTools.includes(link.ref))) deny();

  // L8 owns the only admission transaction. No package reads, nested catalog
  // transaction, device claim or callback into generation under these locks.
  return access.transaction(async (tx) => {
    const conversation = await services.lockConversation(
      tx,
      userId,
      conversationId,
    );
    if (conversation.id !== conversationId) deny();
    const duplicate = await originalPluginTurn(tx, request);
    if (duplicate)
      return { kind: 'duplicate' as const, assistantId: duplicate.row.id };
    await recoverStale(tx, conversationId);
    const latest = await tx.message.findFirst({
      where: { conversationId },
      orderBy: { sequence: 'desc' },
      select: { sequence: true, status: true },
    });
    if (latest?.status === 'generating') conflict();
    if (!conversation.modelId) deny();
    const modelId = input.modelId?.toLowerCase() ?? conversation.modelId;
    const reference = await models.resolveModel(tx, userId, modelId);
    if (reference.id !== modelId) deny();
    const local = await admitMcp(tx, userId, input.mcpSelection, context);
    const binding = turnBinding(userId, context, local);
    const pins: PinnedRead[] = [];
    for (const link of tools) {
      const selected = await access.current(tx, link);
      if (!selected) conflict();
      pins.push(selected.pin);
    }
    const previous = await tx.message.findFirst({
      where: { conversationId, role: 'assistant', status: 'completed' },
      orderBy: { sequence: 'desc' },
      select: { id: true },
    });
    signal.throwIfAborted();
    const sequence = (latest?.sequence ?? 0) + 1;
    const common = {
      conversationId,
      clientMessageId: input.clientMessageId,
      createdAt: conversation.now,
      updatedAt: conversation.now,
    };
    services.beforeStart(Object.freeze({ ...reference }));
    const question = await tx.message.create({
      data: {
        ...common,
        sequence,
        role: 'user',
        status: 'completed',
        ...questionSnapshot(input.content),
        ...(input.mcpSelection && { requestedMcp: input.mcpSelection }),
      },
      select: { id: true, content: true },
    });
    const turn = { conversationId, assistantId: randomUUID() };
    const fields = pluginProofFields(
      { ...turn, userId, questionId: question.id },
      input,
      login,
      reference,
      pins,
    );
    const answer = await tx.message.create({
      data: {
        ...common,
        ...fields,
        id: turn.assistantId,
        sequence: sequence + 1,
        role: 'assistant',
        modelId,
        status: 'generating',
        parentId: question.id,
        content: '',
        partsVersion: 1,
        parts: [],
      },
    });
    const skill =
      'skillId' in input
        ? { id: input.skillId.toLowerCase(), version: input.skillVersion }
        : null;
    if (skill) {
      const bound = await skills.bindSelection(tx, userId, answer.id, skill);
      if (!bound || bound.id !== skill.id || bound.version !== skill.version)
        conflict();
      const use = await tx.messageSkill.findUnique({
        where: { messageId: answer.id },
        select: { snapshot: { select: { packageMetadata: true } } },
      });
      if (!use) conflict();
      const { requires = [], optional = [] } = parseMetadata(
        use.snapshot.packageMetadata,
      );
      pluginToolPlan(input.pluginSelection, input.mcpSelection, {
        ...skill,
        requires,
        optional,
      });
    }
    await tx.conversation.update({
      where: { id: conversationId, userId, deletedAt: null },
      data: {
        ...switchModel(conversation, modelId),
        updatedAt: conversation.now,
        ...(!latest &&
          conversation.title === '新对话' && {
            title: Array.from(question.content.trim().replace(/\s+/gu, ' '))
              .slice(0, 32)
              .join('')
              .trimEnd(),
          }),
      },
    });
    signal.throwIfAborted();
    return {
      kind: 'started' as const,
      answer,
      question,
      reference: structuredClone(reference),
      previousAssistantId: previous?.id ?? null,
      selection: skill
        ? { mode: 'fixed' as const, skill, automatic: false as const }
        : { mode: 'auto' as const, content: question.content },
      ...(input.mcpSelection && {
        mcpSelection: structuredClone(input.mcpSelection),
      }),
      ...binding,
      select: selectionHandle(services, {
        login,
        session,
        access,
        turn,
        reference,
        pins,
        current: binding.current,
      }),
    };
  });
}

export async function admitPluginTurn(
  services: PluginChatServices,
  session: PluginSession,
  conversationId: string,
  raw: SendPluginMessage,
  trusted: TurnContext,
) {
  const parsed = sendPluginMessageSchema.safeParse(raw);
  if (
    !parsed.success ||
    !conversationParamsSchema.safeParse({ id: conversationId }).success
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  if (!trusted || !session || !sameLogin(trusted.login, session)) deny();
  const login = Object.freeze({
    userId: session.userId,
    sessionId: session.sessionId,
  });
  const signal = AbortSignal.any([session.signal, trusted.signal]);
  const request = {
    login,
    conversationId: conversationId.toLowerCase(),
    input: parsed.data,
  };
  try {
    const result = await admit(services, session, request, {
      login,
      signal,
      claim: trusted.claim,
    });
    signal.throwIfAborted();
    session.assertLive();
    if (!sameLogin(session, login)) deny();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof McpCatalogError) deny();
    throw error;
  }
}
