import {
  ErrorCode,
  mcpSelectionSchema,
  mcpToolIdSchema,
  pluginSelectionSchema,
  type McpSelection,
  type PluginSelection,
  type SendPluginMessage,
} from '@best/contracts';
import { z } from 'zod';
import { protectedHistorySchema } from './history-schema.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { ModelReference } from '../../admin/model/model-catalog.service.js';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import {
  digest,
  hash,
  turnSchema,
  type CatalogSource,
  type CatalogTurn,
} from '../mcp/catalog/catalog-policy.js';
import type { PinnedRead } from '../plugin/plugin-read-source.js';
import type { ActivatedSkill } from '../skill/skill-selection.js';

// Admission is not a call, an approval or a history grant. V2 readers must
// reject this envelope even when a turn has not yet produced an activity.
const proofSchema = z.strictObject({
  version: z.literal(3),
  assistantId: turnSchema.shape.assistantId,
  admission: z
    .strictObject({
      protocolVersion: z.literal(2),
      selection: pluginSelectionSchema,
      intentHash: digest,
      loginHash: digest,
      modelHash: digest,
      pinHashes: z.array(digest).min(1).max(16),
    })
    .refine(
      ({ selection, pinHashes }) => selection.tools.length === pinHashes.length,
    ),
});
export const envelopeSchema = proofSchema
  .extend({
    admission: proofSchema.shape.admission.optional(),
    history: protectedHistorySchema.optional(),
  })
  .refine(({ assistantId, admission, history }) => {
    if (!history) return !!admission;
    if (
      history.personal.assistantId !== assistantId ||
      history.inherited.some((r) => r.assistantId === assistantId)
    )
      return false;
    if (!admission)
      return !history.calls.length && history.inherited.length > 0;
    return (
      history.modelHash === admission.modelHash &&
      history.calls.every((call) => {
        const i = admission.selection.tools.findIndex(
          (t) => t.linkId === call.linkId && t.toolId === call.toolId,
        );
        return i >= 0 && admission.pinHashes[i] === call.pinHash;
      })
    );
  });
export type PluginEnvelope = z.infer<typeof envelopeSchema>;
export type PluginProof = PluginEnvelope & {
  admission: z.infer<typeof proofSchema>['admission'];
};
type Turn = CatalogTurn & { userId: number; questionId: string };

export function isPluginTurn(raw: unknown) {
  return (
    !!raw &&
    typeof raw === 'object' &&
    ('admission' in raw || ('version' in raw && raw.version === 3))
  );
}

export function pluginMarker(proof: PluginEnvelope) {
  return hash(['plugin-chat-history-v3', proof]);
}

export function readEnvelope(row: {
  id: string;
  toolHistory: unknown;
  mcpHistoryHash: string | null;
}) {
  const parsed = envelopeSchema.safeParse(row.toolHistory);
  if (
    !parsed.success ||
    parsed.data.assistantId !== row.id ||
    pluginMarker(parsed.data) !== row.mcpHistoryHash
  )
    return null;
  return parsed.data;
}

export function readPluginProof(
  row: Parameters<typeof readEnvelope>[0],
): PluginProof | null {
  const proof = readEnvelope(row);
  return proof?.admission ? { ...proof, admission: proof.admission } : null;
}

export function intentHash(turn: Turn, input: SendPluginMessage) {
  return hash([
    'plugin-chat-intent-v2',
    turn.userId,
    turn.conversationId,
    turn.questionId,
    turn.assistantId,
    input.clientMessageId.toLowerCase(),
    input.content,
    input.mcpSelection?.toolIds,
    'skillId' in input
      ? [input.skillId.toLowerCase(), input.skillVersion]
      : null,
    pluginSelectionSchema.parse(input.pluginSelection),
  ]);
}

export function loginHash(login: AuthLogin) {
  return hash(['plugin-chat-login-v2', login.userId, login.sessionId]);
}

export function modelHash(model: ModelReference) {
  return hash([
    'plugin-chat-model-v2',
    model.id,
    model.providerId,
    model.modelKey,
    model.maxOutputTokens,
  ]);
}

// Never persist the bearer context, raw binding key or directory payload.
export function pinHash(pin: PinnedRead) {
  const { at } = pin;
  return hash([
    'plugin-chat-pin-v2',
    at.userId,
    at.installationId,
    at.source,
    at.pluginId,
    at.version,
    at.revisionId,
    at.packageDigest,
    pin.linkId,
    pin.ref,
    pin.bindingRef,
    pin.connectionId,
    pin.serviceId,
    pin.revision,
    pin.toolId,
    pin.definitionHash,
    pin.bindingKey,
  ]);
}

export function pluginProofFields(
  turn: Turn,
  input: SendPluginMessage,
  login: AuthLogin,
  model: ModelReference,
  pins: readonly PinnedRead[],
) {
  const selection = input.pluginSelection;
  if (
    turn.userId !== login.userId ||
    pins.length !== selection.tools.length ||
    pins.some((pin, index) => {
      const expected = selection.tools[index];
      return (
        pin.at.userId !== turn.userId ||
        pin.at.installationId !== selection.installationId ||
        pin.at.version !== selection.expectedVersion ||
        pin.at.revisionId !== selection.expectedRevisionId ||
        pin.linkId !== expected.linkId ||
        pin.ref !== expected.ref ||
        pin.toolId !== expected.toolId ||
        pin.revision !== expected.revision
      );
    })
  )
    throw new BusinessException(ErrorCode.FORBIDDEN);
  const proof = proofSchema.parse({
    version: 3,
    assistantId: turn.assistantId,
    admission: {
      protocolVersion: 2,
      selection,
      intentHash: intentHash(turn, input),
      loginHash: loginHash(login),
      modelHash: modelHash(model),
      pinHashes: pins.map(pinHash),
    },
  });
  return { toolHistory: proof, mcpHistoryHash: pluginMarker(proof) };
}

// Only activated personal dependencies participate at runtime. Never merge a
// plugin into the direct set, even when the tool and connection are identical.
export function pluginToolPlan(
  selection: PluginSelection,
  direct: McpSelection | undefined,
  active?: Pick<ActivatedSkill, 'id' | 'version' | 'requires' | 'optional'>,
) {
  const plugin = pluginSelectionSchema.parse(selection).tools;
  const personal = new Map<string, CatalogSource>();
  if (direct) {
    for (const id of mcpSelectionSchema.parse(direct).toolIds)
      personal.set(id, { kind: 'direct' });
  }
  if (active) {
    const skill = { id: active.id, version: active.version };
    for (const id of [...active.requires, ...active.optional]) {
      if (mcpToolIdSchema.safeParse(id).success)
        personal.set(id, { kind: 'skill', skill });
    }
  }
  const toolIds = [...personal.keys(), ...plugin.map((link) => link.toolId)];
  if (!mcpSelectionSchema.safeParse({ toolIds }).success)
    throw new BusinessException(ErrorCode.CONFLICT);
  return {
    personal: Array.from(personal, ([toolId, source]) => ({ toolId, source })),
    plugin,
  };
}
