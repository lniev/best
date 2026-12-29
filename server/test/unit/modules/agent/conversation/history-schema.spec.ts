import { randomUUID } from 'node:crypto';
import {
  protectedHistorySchema,
  type ProtectedHistory,
} from '../../../../../src/modules/agent/conversation/history-schema.js';
import {
  envelopeSchema,
  pluginMarker,
  readEnvelope,
  readPluginProof,
} from '../../../../../src/modules/agent/conversation/plugin-chat-proof.js';
import { historyReader } from '../../../../../src/modules/agent/conversation/tool-history.js';

const assistantId = randomUUID();
const digest = 'a'.repeat(64),
  other = 'b'.repeat(64);
const link = {
  linkId: randomUUID(),
  ref: 'days',
  toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@3',
  revision: 5,
};
const admission = {
  protocolVersion: 2 as const,
  selection: {
    installationId: randomUUID(),
    expectedVersion: 2,
    expectedRevisionId: randomUUID(),
    tools: [link],
  },
  pinHashes: [digest],
  loginHash: digest,
  modelHash: digest,
  intentHash: other,
};
const personal = { version: 2 as const, assistantId, calls: [], inherited: [] };
const record = {
  linkId: link.linkId,
  toolId: link.toolId,
  pinHash: digest,
  callId: randomUUID(),
  modelCallId: 'graph-1',
  argumentsHash: digest,
  outputHash: digest,
  invokeHash: digest,
  releaseHash: other,
  activityHash: digest,
  pairHash: other,
  inputCount: 1,
  resultBytes: 5,
};
const history: ProtectedHistory = {
  personal,
  calls: [record],
  inherited: [],
  modelHash: digest,
  seal: digest,
};
const proof = { version: 3 as const, assistantId, admission, history };
const row = {
  id: assistantId,
  toolHistory: proof,
  mcpHistoryHash: pluginMarker(envelopeSchema.parse(proof)),
};
const ref = { assistantId: randomUUID(), marker: digest };

describe('protected history envelope', () => {
  it('keeps the v2 personal schema and v3 admission together across JSONB ordering', () => {
    const reordered = Object.fromEntries(Object.entries(history).reverse());
    expect(
      readPluginProof({
        ...row,
        toolHistory: { ...proof, history: reordered },
      }),
    ).toEqual(proof);
  });
  it('allows a legacy turn to acquire inherited protection without a new admission', () => {
    const inherited = { ...history, calls: [], inherited: [ref] };
    const toolHistory = envelopeSchema.parse({
      version: 3,
      assistantId,
      history: inherited,
    });
    const projected = {
      id: assistantId,
      toolHistory,
      mcpHistoryHash: pluginMarker(toolHistory),
    };
    expect(readEnvelope(projected)).toEqual(toolHistory);
    expect(readPluginProof(projected)).toBeNull();
    expect(
      envelopeSchema.safeParse({
        ...toolHistory,
        history: { ...inherited, inherited: [] },
      }).success,
    ).toBe(false);
    expect(
      envelopeSchema.safeParse({
        ...toolHistory,
        history: { ...inherited, calls: [record] },
      }).success,
    ).toBe(false);
  });
  it('rejects duplicate, circular or anonymous dependencies and mismatched attempts', () => {
    for (const patch of [
      { inherited: [ref, ref] },
      { inherited: [{ assistantId, marker: other }] },
      { inherited: [{ assistantId: ref.assistantId }] },
      { personal: { ...personal, assistantId: randomUUID() } },
      { modelHash: other },
    ]) {
      expect(
        envelopeSchema.safeParse({
          ...proof,
          history: { ...history, ...patch },
        }).success,
      ).toBe(false);
    }
  });
  it('rejects an aliased call, activity, model pair or approval between records', () => {
    const second = {
      ...record,
      callId: randomUUID(),
      modelCallId: 'graph-2',
      activityHash: other,
      invokeHash: 'c'.repeat(64),
      releaseHash: 'd'.repeat(64),
    };
    expect(
      protectedHistorySchema.safeParse({ ...history, calls: [record, second] })
        .success,
    ).toBe(true);
    for (const key of [
      'callId',
      'modelCallId',
      'activityHash',
      'invokeHash',
      'releaseHash',
    ] as const)
      expect(
        protectedHistorySchema.safeParse({
          ...history,
          calls: [record, { ...second, [key]: record[key] }],
        }).success,
      ).toBe(false);
  });
  it('rejects substituted links, tool versions, pins, partial releases and raw fields', () => {
    for (const patch of [
      { linkId: randomUUID() },
      { toolId: link.toolId.replace('@3', '@4') },
      { pinHash: other },
      { invokeHash: other },
      { releaseHash: undefined },
      { arguments: {} },
      { output: {} },
    ]) {
      expect(
        envelopeSchema.safeParse({
          ...proof,
          history: { ...history, calls: [{ ...record, ...patch }] },
        }).success,
      ).toBe(false);
    }
  });
  it('rejects a display adapter for a model read and a different owner for either purpose', async () => {
    const verify = vi.fn().mockResolvedValue(history);
    const adapter = {
      userId: 2,
      destination: { kind: 'display' as const },
      verify,
      revoked: vi.fn(),
    };
    const signal = new AbortController().signal;
    const reference = {
      id: randomUUID(),
      providerId: 'fixture',
      modelKey: 'm',
      maxOutputTokens: null,
    };
    const skills = { canUseSkillTool: vi.fn() };
    const modelReader = historyReader(
      2,
      skills,
      undefined,
      undefined,
      { kind: 'model', reference },
      signal,
      undefined,
      adapter,
    );
    const otherReader = historyReader(
      3,
      skills,
      undefined,
      undefined,
      { kind: 'display' },
      signal,
      undefined,
      adapter,
    );
    for (const reader of [modelReader, otherReader]) {
      expect(
        await reader.read(
          randomUUID(),
          assistantId,
          row.toolHistory,
          [],
          row.mcpHistoryHash,
          'text',
        ),
      ).toBeUndefined();
    }
    expect(verify).not.toHaveBeenCalled();
  });
  it('never treats an absent, broken or unverified v3 as ordinary display permission', async () => {
    const reader = historyReader(2, { canUseSkillTool: vi.fn() });
    for (const marker of [null, other, row.mcpHistoryHash]) {
      expect(
        await reader.read(
          randomUUID(),
          assistantId,
          row.toolHistory,
          [],
          marker,
          'answer',
        ),
      ).toBeUndefined();
    }
    expect(readEnvelope({ ...row, mcpHistoryHash: other })).toBeNull();
    expect(readEnvelope({ ...row, id: randomUUID() })).toBeNull();
  });
});
