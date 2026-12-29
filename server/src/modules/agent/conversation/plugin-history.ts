import { isDeepStrictEqual } from 'node:util';
import {
  chatActivityPartSchema,
  mcpToolAlias,
  mcpResultSchema,
  mcpInvocationSchema,
  readPluginToolDeclaration,
  type ChatActivityEntry,
} from '@best/contracts';
import type { ModelReference } from '../../admin/model/model-catalog.service.js';
import type {
  AuthLogin,
  AuthSessionLifecycle,
} from '../../auth/auth-session-lifecycle.js';
import { hash, id, type CatalogTurn } from '../mcp/catalog/catalog-policy.js';
import { checkAttempt } from '../mcp/catalog/catalog-selection.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import { pluginReadRevision } from '../plugin/plugin-read-revision.js';
import {
  pluginReadSource,
  type ScopedRead,
} from '../plugin/plugin-read-source.js';
import type { Tx } from '../plugin/plugin-repository.js';
import { parseActivities } from './activity-snapshot.js';
import {
  originalPluginTurn,
  pluginChatEvidence,
  type PluginChatServices,
} from './plugin-chat-admission.js';
import {
  modelHash,
  pinHash,
  readEnvelope,
  type PluginEnvelope,
} from './plugin-chat-proof.js';
import {
  releasedCallSchema,
  successSchema,
  textHash,
  type ProtectedRef,
  type ProtectedHistory,
  type ReleasedRecord,
} from './history-schema.js';
import type { HistoryCall } from './tool-history.js';
import { originalModel } from './turn-model.js';

export type PluginTextAccess = (
  scope: {
    login: AuthLogin;
    target: CatalogTurn;
    reference: ModelReference;
    original: CatalogTurn;
    marker: string;
    textHash: string;
  },
  signal: AbortSignal,
) => Promise<boolean>;
export type ReleasedPluginCall = {
  scope: ScopedRead;
  invokeApprovalId: string;
  releaseApprovalId: string;
  activityId: string;
  modelCallId: string;
  validUntil: number;
  signal: AbortSignal;
  assertLive(): void;
};
export type PluginTurnAuthority = {
  take(ticket: object): ReleasedPluginCall | null;
  allowsText?: PluginTextAccess;
};
export type PluginCallInput = HistoryCall & { activityId: string };
export type HistoryServices = Pick<
  PluginChatServices,
  'db' | 'models' | 'bindings' | 'storage' | 'registry'
> & { sessions: AuthSessionLifecycle };
export type ModelTarget = {
  turn: CatalogTurn;
  reference: ModelReference;
  allowsText?: PluginTextAccess;
};
type PersonalCheck = (
  turn: CatalogTurn,
  personal: ProtectedHistory['personal'],
  activities: ChatActivityEntry[],
) => Promise<boolean>;

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new Error('Plugin history unavailable');
}

export function snapshotSeal(
  userId: number,
  turn: CatalogTurn,
  question: string,
  answer: string,
  entries: readonly ChatActivityEntry[],
) {
  return hash([
    'plugin-answer-v3',
    userId,
    turn.conversationId,
    turn.assistantId,
    textHash(question, answer),
    entries,
  ]);
}
function correlation(callId: string, activityId: string) {
  return hash(['plugin-activity-v3', callId, activityId]);
}
export function pluginPair(
  call: HistoryCall,
  record: Pick<ReleasedRecord, 'callId' | 'pinHash'>,
) {
  return hash([
    'plugin-pair-v3',
    record.pinHash,
    record.callId,
    call.name,
    call.callId,
    call.args,
    call.result,
  ]);
}

// Only the turn's approval owner can consume the ticket. Do not expose the
// candidate call to that owner as evidence of what was actually approved.
export function releasedRecord(
  release: ReleasedPluginCall,
  call: PluginCallInput,
) {
  const {
    scope,
    invokeApprovalId,
    releaseApprovalId,
    activityId,
    modelCallId,
  } = release;
  const { pin, call: remote } = scope;
  requireProof(
    remote?.outputHash &&
      scope.use.kind === 'chat' &&
      modelCallId === call.callId &&
      activityId === call.activityId &&
      call.name === mcpToolAlias(pin.toolId) &&
      chatActivityPartSchema.shape.id.safeParse(activityId).success &&
      id.safeParse(invokeApprovalId).success &&
      id.safeParse(releaseApprovalId).success &&
      new Set([
        invokeApprovalId,
        releaseApprovalId,
        remote.callId,
        activityId,
        modelCallId,
        scope.use.turn.assistantId,
      ]).size === 6,
  );
  let value: unknown;
  try {
    value = JSON.parse(call.result);
  } catch {
    throw new Error('Invalid plugin result');
  }
  const result = successSchema.safeParse(value);
  requireProof(
    result.success &&
      mcpResultSchema.safeParse({
        callId: remote.callId,
        output: result.data.data,
      }).success &&
      mcpInvocationSchema.shape.arguments.safeParse(call.args).success &&
      hash([call.args]) === remote.argumentsHash &&
      hash([result.data.data]) === remote.outputHash &&
      JSON.stringify(result.data) === call.result,
  );
  const key = pinHash(pin);
  return releasedCallSchema.parse({
    ...remote,
    linkId: pin.linkId,
    toolId: pin.toolId,
    pinHash: key,
    modelCallId,
    invokeHash: hash([invokeApprovalId]),
    releaseHash: hash([releaseApprovalId]),
    activityHash: correlation(remote.callId, activityId),
    pairHash: pluginPair(call, { callId: remote.callId, pinHash: key }),
    inputCount: Object.keys(call.args).length,
    resultBytes: Buffer.byteLength(JSON.stringify(result.data.data)),
  });
}

function assertReleased(receipt: ReleasedPluginCall) {
  receipt.signal.throwIfAborted();
  receipt.assertLive();
  requireProof(
    Number.isSafeInteger(receipt.validUntil) && receipt.validUntil > Date.now(),
  );
}

export async function verifyRelease(
  services: HistoryServices,
  session: PluginSession,
  target: ModelTarget,
  receipt: ReleasedPluginCall,
  parent: AbortSignal,
  input?: PluginCallInput,
) {
  assertReleased(receipt);
  const { scope } = receipt;
  const { pin, use, call } = scope;
  const login = { userId: session.userId, sessionId: session.sessionId };
  requireProof(
    use.kind === 'chat' &&
      isDeepStrictEqual(use.turn, target.turn) &&
      isDeepStrictEqual(use.reference, target.reference) &&
      isDeepStrictEqual(login, scope.login) &&
      call?.outputHash,
  );
  const reg = services.registry.register(
    login,
    pin,
    AbortSignal.any([parent, session.signal, receipt.signal]),
  );
  try {
    const { installationId, revisionId, version } = pin.at;
    const access = await services.bindings.prepare(
      session,
      {
        installationId,
        expectedRevisionId: revisionId,
        expectedVersion: version,
      },
      reg.signal,
    );
    const source = pluginReadSource(session, {
      ...pluginReadRevision(
        services.db,
        services.storage,
        session,
        readPluginToolDeclaration,
      ),
      async evidence(tx, _proposed, signal) {
        const selected = await pluginChatEvidence(
          tx,
          services.models,
          access,
          login,
          target.turn,
          pin.linkId,
          signal,
        );
        assertReleased(receipt);
        if (!selected) return null;
        if (input) {
          const { ref, linkId, toolId, revision } = selected.scope.pin;
          const current = await access.current(tx, {
            ref,
            linkId,
            toolId,
            revision,
          });
          if (!current) return null;
          const args = current.definition.input.strict().safeParse(input.args);
          const output: unknown = JSON.parse(input.result);
          const result = successSchema.safeParse(output);
          if (
            !result.success ||
            !args.success ||
            !isDeepStrictEqual(args.data, input.args)
          )
            return null;
          const data = current.definition.output
            .strict()
            .safeParse(result.data.data);
          if (!data.success || !isDeepStrictEqual(data.data, result.data.data))
            return null;
        }
        return {
          scope: { ...selected.scope, call },
          stage: 'released',
          validUntil: Math.min(selected.validUntil, receipt.validUntil),
        };
      },
    });
    await source.check(scope, 'model', reg.signal);
    reg.assertLive();
    assertReleased(receipt);
  } finally {
    reg.unregister();
  }
}

// GET already supplies the verified JWT login. This read-only session cannot
// bind a device, grant a link or create an approval.
export function pluginHistory(
  services: HistoryServices,
  owner: AuthLogin,
  parent: AbortSignal,
  target?: ModelTarget,
) {
  const { db, models, sessions, bindings, storage, registry } = services;
  if (target)
    target = {
      ...target,
      turn: { ...target.turn },
      reference: { ...target.reference },
    };
  const login = Object.freeze({
    userId: owner.userId,
    sessionId: owner.sessionId,
  });
  const { userId } = login;
  const session: PluginSession = {
    ...login,
    domains: [],
    signal: parent,
    assertLive: () => parent.throwIfAborted(),
    async assertCurrent() {
      requireProof(await sessions.active(login, parent));
      parent.throwIfAborted();
    },
  };
  const revisions = pluginReadRevision(
    db,
    storage,
    session,
    readPluginToolDeclaration,
  );
  const destination = target
    ? { kind: 'model' as const, reference: target.reference }
    : { kind: 'display' as const };

  async function checkModel(tx: Tx, turn: CatalogTurn, expected: string) {
    const message = await tx.message.findFirst({
      where: {
        id: turn.assistantId,
        role: 'assistant',
        conversationId: turn.conversationId,
        conversation: { userId, deletedAt: null },
      },
      select: {
        modelId: true,
        conversation: { select: { creationModelId: true, modelId: true } },
      },
    });
    requireProof(message);
    const actual = await models.resolveModel(
      tx,
      userId,
      message.modelId ?? originalModel(message.conversation),
    );
    requireProof(
      modelHash(actual) === expected &&
        (!target || isDeepStrictEqual(actual, target.reference)),
    );
    return actual;
  }

  type Fence = {
    access: Awaited<ReturnType<HistoryServices['bindings']['prepare']>>;
    check(tx: Tx): Promise<void>;
  };
  async function checkOrigin(
    fences: Fence[],
    turn: CatalogTurn,
    marker: string,
    proof: PluginEnvelope,
    entries: ChatActivityEntry[],
  ) {
    const { admission, history } = proof;
    requireProof(history);
    if (!admission) return entries;
    const { tools, ...at } = admission.selection;
    const access = await bindings.prepare(session, at, parent);
    const remaining = new Set(entries);
    const current = async (tx: Tx, index: number) => {
      await checkAttempt(tx, { userId }, turn, false);
      const stored = await originalPluginTurn(tx, { login, ...turn });
      requireProof(
        stored?.row.status === 'completed' &&
          stored.row.mcpHistoryHash === marker,
      );
      const link = stored.admission.selection.tools[index];
      requireProof(link && access.declaration.chatTools.includes(link.ref));
      const latest = await access.current(tx, link);
      requireProof(
        latest && pinHash(latest.pin) === stored.admission.pinHashes[index],
      );
      const actual = await checkModel(tx, turn, stored.admission.modelHash);
      return { latest, actual, stored };
    };
    fences.push({
      access,
      async check(tx) {
        const used = new Set(history.calls.map((c) => c.linkId));
        for (const [index, link] of tools.entries()) {
          if (!used.size || used.has(link.linkId)) await current(tx, index);
        }
      },
    });
    // A declaration-only answer is never a recorded tool result.
    for (const record of history.calls) {
      const index = tools.findIndex((item) => item.linkId === record.linkId);
      requireProof(index >= 0);
      const { latest } = await access.transaction((tx) => current(tx, index));
      const reg = registry.register(login, latest.pin, parent);
      try {
        const { pin } = reg;
        const scope: ScopedRead = {
          login,
          pin,
          origin: {
            kind: 'plugin',
            installationId: pin.at.installationId,
            revisionId: pin.at.revisionId,
            linkId: pin.linkId,
            ref: pin.ref,
          },
          use: { kind: 'history', turn, destination },
          call: {
            callId: record.callId,
            argumentsHash: record.argumentsHash,
            outputHash: record.outputHash,
          },
        };
        const source = pluginReadSource(session, {
          ...revisions,
          async evidence(tx) {
            const { stored, actual, latest: fresh } = await current(tx, index);
            const original = readEnvelope(stored.row)?.history?.calls.find(
              (c) => c.callId === record.callId,
            );
            if (!original || !isDeepStrictEqual(original, record)) return null;
            const { at, linkId, ref } = fresh.pin;
            return {
              stage: 'recorded',
              validUntil: Date.now() + 2000,
              scope: {
                login,
                pin: fresh.pin,
                origin: {
                  kind: 'plugin',
                  installationId: at.installationId,
                  revisionId: at.revisionId,
                  linkId,
                  ref,
                },
                use: {
                  kind: 'history',
                  turn: {
                    conversationId: stored.row.conversationId,
                    assistantId: stored.row.id,
                  },
                  destination: target
                    ? { kind: 'model', reference: actual }
                    : { kind: 'display' },
                },
                call: {
                  callId: original.callId,
                  argumentsHash: original.argumentsHash,
                  outputHash: original.outputHash,
                },
              },
            };
          },
        });
        const binding = await source.check(scope, destination.kind, reg.signal);
        reg.assertLive();
        const activity = entries.find(
          (e) => correlation(record.callId, e.part.id) === record.activityHash,
        );
        const data = activity?.part.data;
        requireProof(
          activity &&
            remaining.delete(activity) &&
            data?.kind === 'mcp' &&
            data.status === 'completed' &&
            data.connection === 'remote' &&
            data.name === binding.tool.name &&
            data.service === latest.service &&
            (data.inputCount === undefined ||
              data.inputCount === record.inputCount) &&
            (data.resultBytes === undefined ||
              data.resultBytes === record.resultBytes),
        );
      } finally {
        reg.unregister();
      }
    }
    return [...remaining];
  }

  const projected = new Map<string, () => Promise<void>>();
  async function verify(
    conversationId: string,
    ref: ProtectedRef,
    personal: PersonalCheck,
    expected?: {
      content: string;
      entries: readonly ChatActivityEntry[];
      question?: string;
    },
  ) {
    const seen = new Map<string, number>();
    const fences: Fence[] = [];
    async function visit(source: ProtectedRef, before: number, root: boolean) {
      parent.throwIfAborted();
      const { assistantId, marker } = source;
      const key = assistantId + marker;
      const prior = seen.get(key);
      if (prior !== undefined) {
        requireProof(prior < before);
        return;
      }
      const turn = { conversationId, assistantId };
      const row = await db.message.findFirst({
        where: {
          id: assistantId,
          conversationId,
          role: 'assistant',
          status: 'completed',
          conversation: { userId, deletedAt: null },
          parent: { role: 'user', status: 'completed' },
        },
        select: {
          id: true,
          sequence: true,
          content: true,
          activities: true,
          toolHistory: true,
          mcpHistoryHash: true,
          parent: { select: { content: true } },
        },
      });
      requireProof(
        row?.parent && row.sequence < before && row.mcpHistoryHash === marker,
      );
      const proof = readEnvelope(row);
      const entries = parseActivities(
        row.id,
        row.activities,
        row.content,
        'completed',
      );
      requireProof(
        proof?.history &&
          entries &&
          proof.history.seal ===
            snapshotSeal(
              userId,
              turn,
              row.parent.content,
              row.content,
              entries,
            ),
      );
      if (root && expected)
        requireProof(
          (expected.question === undefined ||
            expected.question === row.parent.content) &&
            expected.content === row.content &&
            isDeepStrictEqual(entries, expected.entries),
        );
      if (target) {
        requireProof(
          target.turn.conversationId === conversationId &&
            target.turn.assistantId !== assistantId &&
            target.allowsText,
        );
        const allowed = await target.allowsText(
          structuredClone({
            login,
            target: target.turn,
            reference: target.reference,
            original: turn,
            marker,
            textHash: textHash(row.parent.content, row.content),
          }),
          parent,
        );
        requireProof(allowed === true);
      }
      await db.$transaction(async (tx) => {
        await checkModel(tx, turn, proof.history!.modelHash);
        if (target) await checkAttempt(tx, { userId }, target.turn, true);
      });
      const rest = await checkOrigin(fences, turn, marker, proof, entries);
      requireProof(await personal(turn, proof.history.personal, rest));
      for (const dependency of proof.history.inherited)
        await visit(dependency, row.sequence, false);
      seen.set(key, row.sequence);
      return proof.history;
    }
    await session.assertCurrent();
    const result = await visit(ref, Number.POSITIVE_INFINITY, true);
    requireProof(result && fences.length);
    // A slow personal check or another branch may outlive an earlier proof.
    // Re-fence every used link under the same owner's catalog lock, after all
    // package I/O and callbacks. No nested transactions or notification trust.
    const confirm = () =>
      fences[0].access.transaction(async (tx) => {
        for (const fence of fences) await fence.check(tx);
        if (target) await checkAttempt(tx, { userId }, target.turn, true);
      });
    await confirm();
    parent.throwIfAborted();
    if (!target) projected.set(ref.assistantId, confirm);
    return result;
  }
  // A fast item can be revoked while a sibling is still reading storage.
  // Recheck only SQL here. Keep unrelated sources independently visible.
  async function revoked() {
    const hidden = new Set<string>();
    await Promise.all(
      Array.from(projected, async ([assistantId, confirm]) => {
        try {
          await confirm();
        } catch {
          hidden.add(assistantId);
        }
      }),
    );
    projected.clear();
    return hidden;
  }
  return { verify, revoked, userId, destination };
}
export type PluginHistory = ReturnType<typeof pluginHistory>;
