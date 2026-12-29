import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  mcpToolAlias,
  type ChatActivityEntry,
} from '@best/contracts';
import type { Prisma } from '../../../../../src/generated/prisma/client.js';
import {
  admitMcp,
  requestedMcp,
  turnBinding,
} from '../../../../../src/modules/agent/conversation/mcp-turn.js';
import {
  historyReader,
  toolHistory,
  reusableCalls,
  type McpHistoryAccess,
  type RecordedCall,
} from '../../../../../src/modules/agent/conversation/tool-history.js';
import type { DeviceTurn } from '../../../../../src/modules/agent/mcp/device/index.js';

const login = { userId: 2, sessionId: randomUUID() };
const signal = new AbortController().signal;
const id = randomUUID();
const toolId = 'mcp.t' + id.replaceAll('-', '') + '@1';
const selection = { toolIds: [toolId] };
const connection = {
  id: randomUUID(),
  serviceId: randomUUID(),
  revision: 4,
  deviceId: randomUUID(),
};
const deviceTool = {
  id: toolId,
  transport: 'stdio',
  status: 'available',
  connectionId: connection.id,
  revision: 4,
  serviceId: connection.serviceId,
};
const invoke = vi.fn();
const device = {
  owner: { userId: login.userId, device: { deviceId: connection.deviceId } },
  directory: { tools: { list: [deviceTool] } },
  signal,
  resolve: vi.fn(),
  invoke,
  close: vi.fn(),
} as unknown as DeviceTurn;
const context = { login, signal, claim: vi.fn() };
const forbidden = { code: ErrorCode.FORBIDDEN };

describe('requested MCP tools', () => {
  it('keeps the original choice separate from activation and rejects damaged snapshots', () => {
    expect(requestedMcp(null)).toBeUndefined();
    const input = structuredClone(selection);
    const original = requestedMcp(input);
    input.toolIds.length = 0;
    expect(original).toEqual(selection);
    expect(() => requestedMcp(input)).toThrow();
    expect(() => requestedMcp({ ...selection, source: 'direct' })).toThrow();
  });
  it('requires the live login, owner, entire selection and exact definition before admission', async () => {
    const authSession = { findFirst: vi.fn() };
    const mcpTool = { findMany: vi.fn() };
    const tx = { authSession, mcpTool } as unknown as Prisma.TransactionClient;
    expect(await admitMcp(tx, 2, undefined)).toEqual([]);
    await expect(admitMcp(tx, 2, selection)).rejects.toMatchObject(forbidden);
    await expect(admitMcp(tx, 3, selection, context)).rejects.toMatchObject(
      forbidden,
    );
    expect(authSession.findFirst).not.toHaveBeenCalled();
    await expect(admitMcp(tx, 2, selection, context)).rejects.toMatchObject(
      forbidden,
    );
    expect(mcpTool.findMany).not.toHaveBeenCalled();
    authSession.findFirst.mockResolvedValue({ id: login.sessionId });
    mcpTool.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id, version: 2, connection }])
      .mockResolvedValueOnce([{ id, version: 1, connection }]);
    await expect(
      admitMcp(tx, 2, selection, { login, signal }),
    ).rejects.toMatchObject(forbidden);
    expect(mcpTool.findMany.mock.calls[0][0].where.connection).toMatchObject({
      userId: 2,
      OR: [{ deviceId: null }],
    });
    await expect(admitMcp(tx, 2, selection, context)).rejects.toMatchObject(
      forbidden,
    );
    expect(await admitMcp(tx, 2, selection, context)).toEqual([
      { toolId, connection },
    ]);
    expect(context.claim).not.toHaveBeenCalled();
  });
  it('binds once after claim and refuses a different session, device, directory or ordinary Web', () => {
    const selected = [{ toolId, connection }];
    const bound = turnBinding(2, context, selected);
    expect(bound.current()).toBeUndefined();
    expect(() =>
      bound.bindMcp({ ...login, sessionId: randomUUID() }, device, signal),
    ).toThrow();
    expect(() => bound.bindMcp(login, undefined, signal)).toThrow();
    expect(() =>
      turnBinding(2, { login, signal }, selected).bindMcp(
        login,
        device,
        signal,
      ),
    ).toThrow();
    for (const patch of [
      { revision: 5 },
      { deviceId: randomUUID() },
      { serviceId: randomUUID() },
    ]) {
      const other = turnBinding(2, context, [
        { toolId, connection: { ...connection, ...patch } },
      ]);
      expect(() => other.bindMcp(login, device, signal)).toThrow();
    }
    const lifetime = new AbortController();
    bound.bindMcp(login, device, lifetime.signal);
    expect(() => bound.bindMcp(login, device, signal)).toThrow();
    lifetime.abort();
    expect(bound.current()?.signal.aborted).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });
});

const identity = {
  userId: login.userId,
  conversationId: randomUUID(),
  assistantId: randomUUID(),
};
const modelId = randomUUID();
const call: RecordedCall = {
  id: toolId,
  name: mcpToolAlias(toolId),
  source: { kind: 'direct' },
  activityId: randomUUID(),
  args: { unit: 1 },
  result: '{"ok":true,"data":{"cm":100}}',
  status: 'ok',
  bindingKey: 'reviewed',
  callId: 'model-call',
};
const activity: ChatActivityEntry = {
  offset: 0,
  part: {
    type: 'data-activity',
    id: call.activityId!,
    data: {
      kind: 'mcp',
      status: 'completed',
      service: 'Units',
      name: 'Convert',
      connection: 'remote',
    },
  },
};
function fixture() {
  const original: { toolHistory: unknown; mcpHistoryHash: string | null } = {
    toolHistory: null,
    mcpHistoryHash: null,
  };
  const execute = vi.fn(
    (_sql: TemplateStringsArray, value: string, marker: string) => {
      original.toolHistory = JSON.parse(value);
      original.mcpHistoryHash = marker;
      return Promise.resolve(1);
    },
  );
  const tx = { $executeRaw: execute } as unknown as Prisma.TransactionClient;
  const check = vi.fn<McpHistoryAccess>().mockImplementation(async () => ({
    key: 'reviewed',
    name: 'Convert',
    service: 'Units',
    connection: 'remote',
    original,
  }));
  const skills = { canUseSkillTool: vi.fn().mockResolvedValue(true) };
  const reader = () =>
    historyReader(
      2,
      skills,
      undefined,
      undefined,
      { kind: 'display' },
      signal,
      check,
    );
  const history = toolHistory(tx, identity, reader, modelId);
  const read = (entries = [activity], marker = original.mcpHistoryHash) =>
    reader().read(
      identity.conversationId,
      identity.assistantId,
      original.toolHistory,
      entries,
      marker,
    );
  return { original, execute, history, check, skills, read, reader };
}

describe('MCP provenance and exact historical pairs', () => {
  it('does not synthesize a skill, replay, accept a missing marker or substitute a result', async () => {
    const { original, history, check, skills, read, reader } = fixture();
    await history.recordCall(call, signal);
    await history.refresh(signal);
    const proof = await read();
    assert(proof);
    expect(proof.sources[0].origin).toEqual({ kind: 'direct' });
    expect(skills.canUseSkillTool).not.toHaveBeenCalled();
    expect(JSON.stringify(original.toolHistory)).not.toMatch(
      /reviewed|unit|cm/,
    );
    const reuse = (result: string) =>
      reusableCalls(
        reader(),
        identity.conversationId,
        [{ ...call, result }],
        proof.calls,
      );
    expect(await reuse(call.result)).toEqual([call.callId]);
    expect(await reuse(call.result + ' ')).toBeUndefined();
    expect(await read([activity], null)).toBeUndefined();
    const wrong = structuredClone(activity);
    if (wrong.part.data.kind === 'mcp') wrong.part.data.service = 'Fake';
    expect(await read([wrong])).toBeUndefined();
    check.mockResolvedValue(null);
    await expect(history.refresh(signal)).rejects.toThrow();
    expect(await read()).toBeUndefined();
  });
  it('requires the original active skill and current authority for MCP failures too', async () => {
    const { history, skills, execute, check } = fixture();
    const skill = { id: randomUUID(), version: 1 };
    const failed: RecordedCall = {
      ...call,
      source: { kind: 'skill', skill },
      status: 'denied',
      result: '{"ok":false,"reason":"denied"}',
    };
    skills.canUseSkillTool.mockResolvedValueOnce(false);
    await expect(history.recordCall(failed, signal)).rejects.toThrow();
    expect(skills.canUseSkillTool).toHaveBeenCalledWith(
      identity,
      skill,
      toolId,
      'history',
    );
    expect(check).not.toHaveBeenCalled();
    check.mockResolvedValue(null);
    await expect(history.recordCall(failed, signal)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it('rejects fake aliases, missing activity, mixed skill provenance and stale keys before writing', async () => {
    const { history, execute } = fixture();
    const { source: _, ...base } = call;
    for (const invalid of [
      { ...call, name: 'skill_tool_wrong' },
      { ...call, activityId: undefined },
      { ...base, skill: { id: randomUUID(), version: 1 } },
      { ...call, bindingKey: 'changed' },
    ])
      await expect(history.recordCall(invalid, signal)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
