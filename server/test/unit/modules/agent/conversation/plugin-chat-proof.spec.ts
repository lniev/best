import { randomUUID } from 'node:crypto';
import {
  intentHash,
  isPluginTurn,
  loginHash,
  modelHash,
  pinHash,
  pluginProofFields,
  pluginToolPlan,
  readPluginProof,
} from '../../../../../src/modules/agent/conversation/plugin-chat-proof.js';
import { historyReader } from '../../../../../src/modules/agent/conversation/tool-history.js';

const toolId = () => 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
const link = {
  linkId: randomUUID(),
  ref: 'days',
  toolId: toolId(),
  revision: 2,
};
const selection = {
  installationId: randomUUID(),
  expectedRevisionId: randomUUID(),
  expectedVersion: 4,
  tools: [link],
};
const direct = toolId();
const input = {
  pluginSelection: selection,
  clientMessageId: randomUUID(),
  content: 'private question',
  mcpSelection: { toolIds: [direct] },
};
const login = { userId: 2, sessionId: randomUUID() };
const model = {
  id: randomUUID(),
  modelKey: 'private-provider-model',
  providerId: 'provider',
  maxOutputTokens: null,
};
const turn = {
  userId: 2,
  conversationId: randomUUID(),
  questionId: randomUUID(),
  assistantId: randomUUID(),
};
const pin = {
  ...link,
  at: {
    source: 'directory' as const,
    installationId: selection.installationId,
    revisionId: selection.expectedRevisionId,
    userId: 2,
    version: 4,
    pluginId: 'calendar',
    packageDigest: 'a'.repeat(64),
  },
  bindingRef: 'calendar',
  serviceId: randomUUID(),
  connectionId: randomUUID(),
  bindingKey: 'b'.repeat(64),
  definitionHash: 'c'.repeat(64),
};
const row = {
  id: turn.assistantId,
  ...pluginProofFields(turn, input, login, model, [pin]),
};

describe('plugin chat origin', () => {
  it('round trips reordered JSONB keys without copying payloads or login details', () => {
    const { version, assistantId, admission } = row.toolHistory;
    const reverse = Object.fromEntries(Object.entries(admission).reverse());
    const reordered = {
      ...row,
      toolHistory: { admission: reverse, assistantId, version },
    };
    expect(readPluginProof(reordered)).toEqual(row.toolHistory);
    for (const value of [
      input.content,
      input.clientMessageId,
      pin.connectionId,
      pin.serviceId,
      pin.bindingKey,
      pin.definitionHash,
      model.modelKey,
      login.sessionId,
      direct,
    ])
      expect(JSON.stringify(row)).not.toContain(value);
    expect(Object.keys(admission).sort()).toEqual([
      'intentHash',
      'loginHash',
      'modelHash',
      'pinHashes',
      'protocolVersion',
      'selection',
    ]);
  });
  it('fails closed for anonymous, changed, incomplete and unrecognized evidence', () => {
    const { toolHistory } = row;
    for (const patch of [
      { id: randomUUID() },
      { mcpHistoryHash: null },
      { toolHistory: null },
      { toolHistory: { ...toolHistory, version: 2 } },
      { toolHistory: { ...toolHistory, extra: true } },
      {
        toolHistory: {
          ...toolHistory,
          admission: { ...toolHistory.admission, pinHashes: [] },
        },
      },
      {
        toolHistory: {
          ...toolHistory,
          admission: { ...toolHistory.admission, modelHash: 'd'.repeat(64) },
        },
      },
    ])
      expect(readPluginProof({ ...row, ...patch })).toBeNull();
    expect(isPluginTurn({ version: 3 })).toBe(true);
    expect(isPluginTurn({ admission: null })).toBe(true);
    expect(isPluginTurn({ version: 2 })).toBe(false);
    expect(isPluginTurn(null)).toBe(false);
  });
  it('cannot downgrade into an ordinary answer in the personal history reader', async () => {
    const reader = historyReader(2, { canUseSkillTool: vi.fn() });
    for (const marker of [null, row.mcpHistoryHash])
      expect(
        await reader.read(
          turn.conversationId,
          row.id,
          row.toolHistory,
          [],
          marker,
        ),
      ).toBeUndefined();
    expect(
      await reader.read(
        turn.conversationId,
        row.id,
        null,
        [],
        row.mcpHistoryHash,
      ),
    ).toBeUndefined();
  });
  it('binds the original question, installation, order, turn and explicit selection', () => {
    const base = intentHash(turn, input);
    for (const key of ['questionId', 'assistantId', 'conversationId'])
      expect(intentHash({ ...turn, [key]: randomUUID() }, input)).not.toBe(
        base,
      );
    expect(intentHash({ ...turn, userId: 3 }, input)).not.toBe(base);
    for (const patch of [
      { content: 'changed' },
      { skillId: randomUUID(), skillVersion: 1 },
      { mcpSelection: undefined },
      { pluginSelection: { ...selection, expectedVersion: 5 } },
      { clientMessageId: randomUUID() },
    ])
      expect(intentHash(turn, { ...input, ...patch })).not.toBe(base);
    const other = {
      ...link,
      linkId: randomUUID(),
      ref: 'other',
      toolId: toolId(),
    };
    const ordered = (tools: (typeof link)[]) =>
      intentHash(turn, { ...input, pluginSelection: { ...selection, tools } });
    expect(ordered([other, link])).not.toBe(ordered([link, other]));
  });
  it('cannot stamp a pin from a different installation, user, version or tool', () => {
    for (const patch of [
      { linkId: randomUUID() },
      { toolId: toolId() },
      { revision: 3 },
      { at: { ...pin.at, userId: 3 } },
      { at: { ...pin.at, installationId: randomUUID() } },
      { at: { ...pin.at, version: 5 } },
    ]) {
      expect(() =>
        pluginProofFields(turn, input, login, model, [{ ...pin, ...patch }]),
      ).toThrow();
    }
  });
  it('changes with each binding field, login and model dimension', () => {
    for (const key of Object.keys(pin).filter((k) => k !== 'at'))
      expect(pinHash({ ...pin, [key]: randomUUID() })).not.toEqual(
        pinHash(pin),
      );
    for (const key of Object.keys(pin.at))
      expect(
        pinHash({ ...pin, at: { ...pin.at, [key]: randomUUID() } }),
      ).not.toEqual(pinHash(pin));
    expect(loginHash({ ...login, sessionId: randomUUID() })).not.toEqual(
      loginHash(login),
    );
    for (const key of Object.keys(model))
      expect(modelHash({ ...model, [key]: randomUUID() })).not.toEqual(
        modelHash(model),
      );
  });
});

describe('one MCP origin per logical tool', () => {
  const skill = { id: randomUUID(), version: 1 };
  const active = {
    ...skill,
    requires: [direct],
    optional: ['personal.read@1'],
  };
  it('keeps activation stronger than direct without adding a plugin to personal tools', () => {
    expect(pluginToolPlan(selection, input.mcpSelection).personal).toEqual([
      { toolId: direct, source: { kind: 'direct' } },
    ]);
    expect(pluginToolPlan(selection, input.mcpSelection, active)).toEqual({
      plugin: [link],
      personal: [{ toolId: direct, source: { kind: 'skill', skill } }],
    });
  });
  it('rejects direct, required or optional collisions including other versions', () => {
    for (const id of [link.toolId, link.toolId.replace('@1', '@2')]) {
      expect(() => pluginToolPlan(selection, { toolIds: [id] })).toThrow();
      expect(() =>
        pluginToolPlan(selection, undefined, { ...active, requires: [id] }),
      ).toThrow();
      expect(() =>
        pluginToolPlan(selection, undefined, { ...active, optional: [id] }),
      ).toThrow();
    }
    expect(() =>
      pluginToolPlan(selection, input.mcpSelection, {
        ...active,
        requires: [direct.replace('@1', '@2')],
      }),
    ).toThrow();
  });
  it('counts a shared personal tool once and rechecks the 16 tool limit after activation', () => {
    const tools = { toolIds: [direct, ...Array.from({ length: 14 }, toolId)] };
    expect(pluginToolPlan(selection, tools, active).personal).toHaveLength(15);
    expect(() =>
      pluginToolPlan(selection, tools, { ...active, optional: [toolId()] }),
    ).toThrow();
  });
});
