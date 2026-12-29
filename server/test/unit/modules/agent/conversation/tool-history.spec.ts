import { randomUUID } from 'node:crypto';
import {
  messageListSchema,
  mcpToolAlias,
  type ChatActivityEntry,
} from '@best/contracts';
import { z } from 'zod';
import { settleInterruptedParts } from '../../../../../src/modules/agent/conversation/message-parts.js';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type { ModelCatalogService } from '../../../../../src/modules/admin/model/model-catalog.service.js';
import type { CheckpointService } from '../../../../../src/modules/agent/checkpoint/checkpoint.service.js';
import { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import {
  loadHistory,
  recoverStale,
} from '../../../../../src/modules/agent/conversation/generation.js';
import {
  type HistoryAccess,
  type RecordedCall,
  historyReader,
  toolHistory,
} from '../../../../../src/modules/agent/conversation/tool-history.js';
import type { SkillService } from '../../../../../src/modules/agent/skill/skill.service.js';
import { ToolPolicy } from '../../../../../src/modules/agent/runtime/tool-policy.js';
import {
  ReadToolRegistry,
  type ReadProvider,
} from '../../../../../src/modules/agent/tool/read-gateway.js';

const signal = new AbortController().signal;
const owner = 22;
const conversationId = randomUUID();
const now = new Date();
const scope = 'synthetic-binding-key';
const call = {
  name: 'skill_tool_fixture_echo_v1',
  id: 'fixture.echo@1',
  callId: 'call-1',
  skill: { id: randomUUID(), version: 3 },
  bindingKey: scope,
  args: { synthetic: 'input-marker' },
  result: JSON.stringify({ ok: true, data: { synthetic: 'data-marker' } }),
  status: 'ok',
} satisfies RecordedCall;
function provider(id = call.id, alias = call.name): ReadProvider {
  return {
    id,
    alias,
    effect: 'read',
    name: 'Echo',
    description: 'Synthetic echo',
    input: z.strictObject({ synthetic: z.string() }),
    output: z.strictObject({ synthetic: z.string() }),
    inspect: async () => 'available',
    check: async () => ({ ok: true, grant: {}, bindingKey: scope }),
    query: async () => ({ ok: true, data: { synthetic: 'data-marker' } }),
  };
}
const rejected: RecordedCall = {
  ...call,
  callId: 'bad-value',
  status: 'invalid',
  result: JSON.stringify({
    ok: false,
    reason: 'invalid',
    hint: 'correct input',
  }),
};
const conversation = {
  id: conversationId,
  title: 'ordinary',
  modelId: randomUUID(),
  pinnedAt: null,
  createdAt: now,
  updatedAt: now,
  now,
};
const input = { clientMessageId: randomUUID(), content: 'my question' };
function row(
  content: string,
  toolHistory: unknown = null,
  id: string = randomUUID(),
) {
  return {
    id,
    conversationId,
    content,
    toolHistory,
    parent: { id: randomUUID(), content: input.content },
    status: 'completed',
    role: 'assistant',
    createdAt: now,
    updatedAt: now,
    sequence: 2,
    parentId: randomUUID(),
    retryOf: null,
    clientMessageId: input.clientMessageId,
  };
}
type Row = ReturnType<typeof row>;

function fixture(registry = new ReadToolRegistry([provider()])) {
  const writes = new Map<string, unknown>();
  const message = {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
  };
  const db = {
    message,
    conversation: { update: vi.fn() },
    $queryRaw: vi.fn().mockResolvedValue([conversation]),
    $executeRaw: vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
      if (sql.join('?').includes('SET tool_history')) {
        const [value, marker, id, thread, userId, expected] = values;
        expect(marker).toBeNull();
        expect([thread, userId]).toEqual([conversationId, owner]);
        expect(JSON.parse(String(expected))).toEqual(
          writes.get(String(id)) ?? null,
        );
        writes.set(String(id), JSON.parse(String(value)));
      }
      return Promise.resolve(1);
    }),
    $transaction: vi.fn((work) => work(db)),
  };
  const access = vi.fn<HistoryAccess>().mockResolvedValue(scope);
  const skills = {
    canUseSkillTool: vi.fn().mockResolvedValue(true),
    bindSelection: vi.fn(),
  };
  const reference = {
    id: conversation.modelId,
    modelKey: 'local',
    providerId: 'fixture',
    maxOutputTokens: 128,
  };
  const catalog = { resolveModel: vi.fn().mockResolvedValue(reference) };
  const service = new ConversationService(
    db as unknown as PrismaService,
    catalog as unknown as ModelCatalogService,
    skills as unknown as SkillService,
    {} as CheckpointService,
    access,
    registry,
  );
  async function start(previous?: Row, retry?: Row) {
    const answer = { ...row(''), sequence: 100, status: 'generating' };
    message.findFirst.mockResolvedValueOnce(retry ?? previous ?? null);
    if (retry) message.findFirst.mockResolvedValueOnce(previous ?? null);
    else
      message.create.mockResolvedValueOnce({
        id: answer.parentId,
        content: input.content,
      });
    message.create.mockResolvedValueOnce(answer);
    const result = await service.beginGeneration(
      owner,
      conversationId,
      retry ? { clientMessageId: randomUUID(), retryOf: retry.id } : input,
      () => {},
    );
    assert(result.kind === 'started');
    return result;
  }
  async function direct() {
    const run = await start();
    await run.history.recordCall(call, signal);
    return row('private answer', writes.get(run.message.id), run.message.id);
  }
  return {
    start,
    registry,
    direct,
    service,
    db,
    access,
    skills,
    writes,
    message,
    reference,
  };
}

describe('registered read provenance', () => {
  it('records an actual registry result via ToolPolicy and never queries it again during restore', async () => {
    const definition = provider(
      'fixture.secondary@2',
      'skill_tool_secondary_v2',
    );
    const query = vi.spyOn(definition, 'query');
    const registry = new ReadToolRegistry([definition]);
    const { start, writes, message, access } = fixture(registry);
    const run = await start();
    const identity = Object.freeze({
      userId: owner,
      conversationId,
      assistantId: run.message.id,
    });
    const session = registry.session(
      identity,
      run.reference,
      {
        mode: 'fixed',
        skill: call.skill,
        load: vi.fn(),
        onUse: vi.fn(),
        canUseTool: async () => true,
      },
      run.history,
    );
    await session.activate(
      { ...call.skill, requires: [definition.id], optional: [] },
      signal,
    );
    const policy = new ToolPolicy(session.tools, identity);
    const request = {
      id: 'model-pair',
      name: definition.alias,
      args: call.args,
      type: 'tool_call' as const,
    };
    policy.prepare(request);
    const result = await policy.bindings(signal)[0].invoke(request);
    expect(result).toMatchObject({
      tool_call_id: request.id,
      content: call.result,
    });
    const stored = row('echo', writes.get(run.message.id), run.message.id);
    expect(stored.toolHistory).toMatchObject({
      calls: [
        {
          callId: request.id,
          source: { id: definition.id, name: definition.alias },
        },
      ],
    });
    const followUp = await start(stored);
    message.findMany.mockResolvedValue([stored]);
    const turn = {
      assistantId: stored.id,
      question: input.content,
      answer: stored.content,
      calls: [
        {
          name: request.name,
          args: request.args,
          result: call.result,
          callId: request.id,
        },
      ],
    };
    expect(await followUp.history.restore([turn], signal)).toMatchObject([
      { callIds: [request.id] },
    ]);
    access.mockResolvedValue(null);
    await expect(followUp.history.refresh(signal)).rejects.toThrow(
      'History unavailable',
    );
    expect(await followUp.history.restore([turn], signal)).toEqual([]);
    expect(query).toHaveBeenCalledOnce();
  });

  it('refuses plausible strings, crossed aliases, a direct origin and mixed source claims before writing', async () => {
    const other = provider('fixture.other@1', 'skill_tool_other');
    const { start, writes, access, skills } = fixture(
      new ReadToolRegistry([provider(), other]),
    );
    const run = await start();
    const { skill, ...base } = call;
    const forged = [
      { ...call, name: other.alias },
      { ...call, id: other.id },
      { ...call, name: 'read_skill' },
      { ...call, id: 'fixture.echo@2' },
      { ...call, id: 'fixture.echo' },
      { ...call, name: 'skill_tool_unlisted' },
      { ...rejected, id: 'fixture.unknown@1' },
      { ...base, source: { kind: 'direct' } },
      { ...base, source: { kind: 'direct', skill } },
      { ...call, source: { kind: 'skill', skill } },
    ];
    for (const attempt of forged) {
      await expect(
        run.history.recordCall(attempt as typeof call, signal),
      ).rejects.toThrow('Invalid tool history');
    }
    expect(writes.size).toBe(0);
    expect(access).not.toHaveBeenCalled();
    expect(skills.canUseSkillTool).not.toHaveBeenCalled();
  });

  it('blocks an unregistered source in all projections and leaves plain questions and answers intact', async () => {
    const origin = await fixture().direct();
    const plain = row('open');
    const { start, message, service, access, skills, db } = fixture(
      new ReadToolRegistry(),
    );
    const run = await start(origin);
    await expect(run.history.recordCall(call, signal)).rejects.toThrow(
      'Invalid tool history',
    );
    message.findMany.mockResolvedValue([origin, plain]);
    expect(await run.history.restore(undefined, signal)).toEqual([
      {
        assistantId: plain.id,
        question: input.content,
        answer: plain.content,
        callIds: [],
      },
    ]);
    expect((await run.loadHistory()).map((m) => m.content)).toEqual([
      input.content,
      plain.content,
    ]);
    expect(
      (await service.listMessages(owner, conversationId, {})).list.map(
        (m) => m.content,
      ),
    ).toEqual([plain.content, '当前无权查看此回答']);
    message.findUnique.mockResolvedValue(origin);
    expect(
      await service.beginGeneration(owner, conversationId, input, vi.fn()),
    ).toMatchObject({
      kind: 'duplicate',
      message: { content: '当前无权查看此回答' },
    });
    db.$queryRaw.mockResolvedValueOnce([
      {
        ...conversation,
        proofs: [{ id: origin.id, proof: origin.toolHistory, matched: true }],
      },
    ]);
    expect(
      await service.listConversations(owner, { search: 'private' }),
    ).toEqual({ list: [], nextCursor: null });
    expect(access).not.toHaveBeenCalled();
    expect(skills.canUseSkillTool).not.toHaveBeenCalled();
  });

  it('rejects a renamed or substituted definition and a modified proof despite the same synthetic grant', async () => {
    const { direct, access, skills } = fixture();
    const stored = await direct();
    const other = provider('fixture.other@2', 'skill_tool_other_v2');
    const registry = new ReadToolRegistry([provider(), other]);
    for (const current of [
      new ReadToolRegistry([provider(call.id, other.alias)]),
      new ReadToolRegistry([provider(other.id, call.name)]),
    ]) {
      expect(
        await historyReader(owner, skills, access, current).read(
          conversationId,
          stored.id,
          stored.toolHistory,
        ),
      ).toBeUndefined();
    }
    const proof = stored.toolHistory as {
      version: number;
      calls: {
        source: {
          id: string;
          name: string;
          origin: { kind: string; skill: typeof call.skill };
        };
      }[];
    };
    const source = proof.calls[0].source;
    const reader = historyReader(owner, skills, access, registry);
    expect(
      await reader.read(conversationId, stored.id, { ...proof, version: 1 }),
    ).toBeUndefined();
    for (const replacement of [
      { ...source, id: other.id, name: other.alias },
      { ...source, origin: { kind: 'direct' } },
      {
        ...source,
        origin: { kind: 'skill', skill: { ...call.skill, version: 4 } },
      },
      {
        ...source,
        origin: { kind: 'skill', skill: { ...call.skill, id: randomUUID() } },
      },
    ]) {
      const tampered = {
        ...proof,
        calls: [{ ...proof.calls[0], source: replacement }],
      };
      expect(
        await reader.read(conversationId, stored.id, tampered),
      ).toBeUndefined();
    }
    expect(await reader.read(randomUUID(), stored.id, proof)).toBeUndefined();
    expect(
      await historyReader(owner + 1, skills, access, registry).read(
        conversationId,
        stored.id,
        proof,
      ),
    ).toBeUndefined();
    expect(await reader.read(conversationId, stored.id, proof)).toBeDefined();
  });

  it('requires exact approval to reuse a safe error pair while permitting its plain answer', async () => {
    const { start, writes, access, message } = fixture();
    const first = await start();
    await first.history.recordCall(rejected, signal);
    const failed = row(
      'please clarify',
      writes.get(first.message.id),
      first.message.id,
    );
    const second = await start(failed);
    message.findMany.mockResolvedValue([failed]);
    const turn = {
      assistantId: failed.id,
      question: input.content,
      answer: failed.content,
      calls: [rejected],
    };
    expect(await second.history.restore([turn], signal)).toMatchObject([
      { callIds: [rejected.callId] },
    ]);
    access.mockResolvedValue(null);
    expect(await second.history.restore([turn], signal)).toMatchObject([
      { callIds: [], answer: failed.content },
    ]);
    expect(writes.has(second.message.id)).toBe(false);
  });

  it('registers before data delivery and preserves the same origin through throttling and stale recovery', async () => {
    const { start, writes, db } = fixture();
    const run = await start();
    await run.checkpoint('early');
    await run.history.recordCall(call, signal);
    const proof = writes.get(run.message.id);
    expect(proof).toMatchObject({
      version: 2,
      assistantId: run.message.id,
      inherited: [],
      calls: [
        {
          callId: call.callId,
          status: 'ok',
          source: {
            assistantId: run.message.id,
            origin: { kind: 'skill', skill: call.skill },
            name: call.name,
            id: call.id,
          },
          pairHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ],
    });
    expect(JSON.stringify(proof)).not.toMatch(
      /synthetic-binding-key|input-marker|data-marker|private answer/,
    );
    await run.checkpoint('early + private answer');
    await recoverStale(db as unknown as PrismaService, conversationId);
    const sql = db.$executeRaw.mock.calls.map(([query]) => query.join('?'));
    expect(sql.filter((query) => query.includes('tool_history'))).toHaveLength(
      1,
    );
    expect(sql.find((query) => query.includes('SET tool_history'))).toMatch(
      /generating[\s\S]+user_id[\s\S]+deleted_at[\s\S]+IS NOT DISTINCT FROM/,
    );
    expect(sql.at(-1)).toContain("status = 'failed'");
  });

  it.each(['completed', 'stopped', 'failed'] as const)(
    'protects %s and generating text in both message and idempotent projections',
    async (status) => {
      const { start, service, message, writes, access } = fixture();
      const run = await start();
      await run.history.recordCall(call, signal);
      const direct = row(
        'private partial',
        writes.get(run.message.id),
        run.message.id,
      );
      const question = {
        ...row(input.content),
        role: 'user',
        sequence: 1,
        parentId: null,
      };
      for (const state of ['generating', status]) {
        if (state !== 'generating')
          expect(await run.finish(status, direct.content)).toBe(true);
        const stored = { ...direct, status: state };
        message.findMany.mockResolvedValue([stored, question]);
        message.findUnique.mockResolvedValue(stored);
        access.mockResolvedValue(scope);
        const visible = messageListSchema.parse(
          await service.listMessages(owner, conversationId, {}),
        );
        expect(visible.list.map((m) => m.content)).toEqual([
          input.content,
          direct.content,
        ]);
        access.mockResolvedValue(null);
        const hidden = await service.listMessages(owner, conversationId, {});
        expect(hidden.list[0].content).toEqual(input.content);
        expect(hidden.list[1]).toMatchObject({
          id: stored.id,
          status: state,
          content: '当前无权查看此回答',
        });
        const replay = await service.beginGeneration(
          owner,
          conversationId,
          input,
          () => {
            throw new Error('replayed');
          },
        );
        expect(replay).toEqual({ kind: 'duplicate', message: hidden.list[1] });
        expect(JSON.stringify([hidden, replay])).not.toMatch(
          /private partial|toolHistory|bindingHash/,
        );
      }
    },
  );

  it('keeps a corrected and a failed pair by exact attempt, call, arguments and serialized result only', async () => {
    const { start, writes, message, access, reference } = fixture();
    const first = await start();
    await first.history.recordCall(rejected, signal);
    await first.history.recordCall(call, signal);
    const source = row(
      'prefix + answer',
      writes.get(first.message.id),
      first.message.id,
    );
    const run = await start(source);
    message.findMany.mockResolvedValue([source]);
    const turn = {
      assistantId: source.id,
      question: input.content,
      answer: source.content,
      calls: [rejected, call],
    };
    const restored = await run.history.restore([turn], signal);
    expect(restored).toEqual([
      {
        assistantId: source.id,
        question: input.content,
        answer: source.content,
        callIds: [rejected.callId, call.callId],
      },
    ]);
    expect(access).toHaveBeenLastCalledWith(
      expect.objectContaining({
        identity: { userId: owner, conversationId, assistantId: source.id },
        id: call.id,
        name: call.name,
        source: { kind: 'skill', skill: call.skill },
        destination: { kind: 'model', reference },
      }),
      expect.any(AbortSignal),
    );
    for (const altered of [
      [{ ...call, result: 'changed' }],
      [{ ...call, args: {} }],
      [call, call],
      [{ ...call, callId: 'other' }],
    ]) {
      expect(
        await run.history.restore([{ ...turn, calls: altered }], signal),
      ).toEqual([]);
    }
    for (const changed of [
      { ...turn, assistantId: randomUUID() },
      { ...turn, answer: 'forged' },
      { ...turn, question: 'forged' },
    ]) {
      expect(await run.history.restore([changed], signal)).toEqual([]);
    }
    expect(await run.history.restore([turn, turn], signal)).toEqual([]);
    access.mockResolvedValue('remapped');
    expect(await run.history.restore([turn], signal)).toEqual([]);
    await expect(run.history.refresh(signal)).rejects.toThrow(
      'History unavailable',
    );
  });

  it('propagates SQL and graph dependencies beyond the original context, retaining unrelated ordinary pairs and user retry input', async () => {
    const { start, direct, writes, message, access, skills } = fixture();
    const original = await direct();
    const second = await start(original);
    message.findMany.mockResolvedValue([original]);
    expect(await second.loadHistory()).toEqual([
      { role: 'user', content: input.content },
      { role: 'assistant', content: original.content },
    ]);
    const derived = row(
      'derived',
      writes.get(second.message.id),
      second.message.id,
    );
    const third = await start(derived);
    message.findMany.mockResolvedValue([derived]);
    expect(
      await third.history.restore(
        [
          {
            assistantId: derived.id,
            question: input.content,
            answer: derived.content,
            calls: [],
          },
        ],
        signal,
      ),
    ).toHaveLength(1);
    const indirect = row(
      'indirect',
      writes.get(third.message.id),
      third.message.id,
    );
    expect(indirect.toolHistory).toMatchObject({
      calls: [],
      inherited: [{ assistantId: original.id }],
    });
    const failed = {
      ...row('partial', indirect.toolHistory),
      status: 'failed',
    };
    const retry = await start(indirect, failed);
    expect(retry.question).toBe(input.content);
    expect(retry.selection).toEqual({ mode: 'none' });
    const ordinary = row('ordinary answer');
    message.findMany.mockResolvedValue([indirect, derived, ordinary, original]);
    access.mockResolvedValue(null);
    skills.canUseSkillTool.mockClear();
    expect(await retry.loadHistory()).toEqual([
      { role: 'user', content: input.content },
      { role: 'assistant', content: ordinary.content },
    ]);
    expect(skills.canUseSkillTool).toHaveBeenCalledExactlyOnceWith(
      { userId: owner, conversationId, assistantId: original.id },
      call.skill,
      call.id,
      'history',
    );
    expect(writes.has(retry.message.id)).toBe(false);
    expect(
      await loadHistory(
        { message } as unknown as PrismaService,
        owner,
        { id: retry.message.id, conversationId, sequence: 100 },
        { id: randomUUID(), content: input.content },
        indirect.id,
      ),
    ).toEqual([
      { role: 'user', content: input.content },
      { role: 'assistant', content: ordinary.content },
    ]);
  });

  it('drops the entire checkpoint turn if registered calls contradict a plain SQL row', async () => {
    const { start, message, writes } = fixture();
    const ordinary = row('ordinary');
    const unproved = row('unproved');
    const run = await start(unproved);
    message.findMany.mockResolvedValue([unproved, ordinary]);
    const turns = [unproved, ordinary].map((item) => ({
      assistantId: item.id,
      question: input.content,
      answer: item.content,
      calls: item === ordinary ? [] : [call],
    }));
    expect(await run.history.restore(turns, signal)).toEqual([
      {
        assistantId: ordinary.id,
        question: input.content,
        answer: ordinary.content,
        callIds: [],
      },
    ]);
    expect(writes.size).toBe(0);
  });

  it('requires every original grant even if the latest answer also made its own call', async () => {
    const { direct, start, access, message, writes, service } = fixture();
    const a = await direct();
    const b = await start(a);
    message.findMany.mockResolvedValue([a]);
    await b.loadHistory();
    await b.history.recordCall(call, signal);
    const combined = row('mixed', writes.get(b.message.id), b.message.id);
    const independent = await direct();
    const next = await start(combined);
    message.findMany.mockResolvedValue([combined, independent]);
    access.mockImplementation(async ({ identity, destination }) =>
      destination.kind === 'model' && identity.assistantId === a.id
        ? null
        : scope,
    );
    expect((await next.loadHistory()).map((m) => m.content)).toEqual([
      input.content,
      independent.content,
    ]);
    expect(
      (await service.listMessages(owner, conversationId, {})).list.at(-1)
        ?.content,
    ).toBe('mixed');
    access.mockImplementation(async ({ identity }) =>
      identity.assistantId === a.id ? null : scope,
    );
    expect(
      (await service.listMessages(owner, conversationId, {})).list.map(
        (item) => item.content,
      ),
    ).toEqual([independent.content, '当前无权查看此回答']);
  });

  it('abandons an uncooperative permission callback on cancellation without persisting a source', async () => {
    const { direct, start, access, message, writes } = fixture();
    const source = await direct();
    const run = await start(source);
    message.findMany.mockResolvedValue([source]);
    const abort = new AbortController();
    access.mockImplementation(async () => {
      abort.abort();
      return new Promise<null>(() => {});
    });
    await expect(run.loadHistory(abort.signal)).rejects.toThrow();
    expect(writes.has(run.message.id)).toBe(false);
  });

  it('never treats a declaration, safe failure or skipped tool as a data dependency', async () => {
    const { start, message, writes, access, skills } = fixture();
    const first = await start();
    expect(writes.size).toBe(0);
    await first.history.recordCall(rejected, signal);
    const denied = row(
      'please correct',
      writes.get(first.message.id),
      first.message.id,
    );
    const plain = {
      ...row('no tool'),
      skillUse: { activated: true, skillId: call.skill.id, version: 3 },
    };
    const run = await start(denied);
    message.findMany.mockResolvedValue([denied, plain]);
    access.mockResolvedValue(null);
    expect((await run.loadHistory()).map((m) => m.content)).toEqual([
      input.content,
      plain.content,
      input.content,
      denied.content,
    ]);
    expect(access).not.toHaveBeenCalled();
    expect(skills.canUseSkillTool).not.toHaveBeenCalled();
    expect(writes.has(run.message.id)).toBe(false);
  });

  it('fails closed on corrupt, copied, unknown or disconnected proofs and on revoked skill permissions', async () => {
    const { direct, access, skills, registry } = fixture();
    const source = await direct();
    const reader = historyReader(owner, skills, access, registry);
    for (const raw of [
      {},
      'bad',
      { version: 2 },
      [],
      { ...(source.toolHistory as object), extra: 'ignored' },
    ])
      expect(await reader.read(conversationId, source.id, raw)).toBeUndefined();
    expect(
      await reader.read(conversationId, randomUUID(), source.toolHistory),
    ).toBeUndefined();
    expect(
      await historyReader(owner, skills, undefined, registry).read(
        conversationId,
        source.id,
        source.toolHistory,
      ),
    ).toBeUndefined();
    skills.canUseSkillTool.mockResolvedValue(false);
    access.mockClear();
    expect(
      await reader.read(conversationId, source.id, source.toolHistory),
    ).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
    skills.canUseSkillTool.mockResolvedValue(true);
    access.mockRejectedValue(new Error('credential'));
    expect(
      await historyReader(owner + 1, skills, access, registry).read(
        randomUUID(),
        source.id,
        source.toolHistory,
      ),
    ).toBeUndefined();
  });

  it('verifies a resumable proof, rejects missing, tampered, duplicate and revoked calls, and keeps the CAS proof on append', async () => {
    const { direct, db, access, skills, registry, reference } = fixture();
    const stored = await direct();
    const identity = { userId: owner, conversationId, assistantId: stored.id };
    const resumed = () =>
      toolHistory(
        db as unknown as PrismaService,
        identity,
        (abort) =>
          historyReader(
            owner,
            skills,
            access,
            registry,
            { kind: 'display' },
            abort,
          ),
        reference.id,
        {
          question: input.content,
          reference,
          signal,
          resume: {
            toolHistory: stored.toolHistory,
            mcpHistoryHash: null,
            activities: [],
          },
        },
      );
    const history = resumed();
    await expect(
      history.verifyResumeCalls([call], signal),
    ).resolves.toBeUndefined();
    await expect(history.verifyResumeCalls([], signal)).rejects.toThrow(
      'History unavailable',
    );
    await expect(
      history.verifyResumeCalls(
        [{ ...call, result: '{"ok":true,"data":{}}' }],
        signal,
      ),
    ).rejects.toThrow('History unavailable');
    await expect(
      history.verifyResumeCalls([call, call], signal),
    ).rejects.toThrow('History unavailable');
    access.mockResolvedValue(null);
    await expect(history.verifyResumeCalls([call], signal)).rejects.toThrow(
      'History unavailable',
    );
    access.mockResolvedValue(scope);
    await expect(
      history.verifyResumeCalls([call], signal),
    ).resolves.toBeUndefined();

    const next = { ...call, callId: 'call-2' };
    await history.recordCall(next, signal);
    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    expect(db.$executeRaw.mock.calls[2][6]).toBe(
      JSON.stringify(stored.toolHistory),
    );
    const appended = JSON.parse(String(db.$executeRaw.mock.calls[2][1]));
    expect(appended.calls.map((c: { callId: string }) => c.callId)).toEqual([
      call.callId,
      next.callId,
    ]);
    expect(appended.calls[0]).toEqual(
      (stored.toolHistory as { calls: unknown[] }).calls[0],
    );
  });

  it('rejects untrusted results, failed writes, duplicates and cancellation before delivery', async () => {
    const { start, db, access } = fixture();
    const run = await start();
    await expect(
      run.history.recordCall({ ...call, status: 'denied' }, signal),
    ).rejects.toThrow();
    await expect(
      run.history.recordCall(
        {
          ...rejected,
          result: '{"ok":false,"reason":"invalid","data":"private"}',
        },
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      run.history.recordCall({ ...call, result: 'private' }, signal),
    ).rejects.toThrow('Invalid tool history');
    await expect(
      run.history.recordCall(call, AbortSignal.abort()),
    ).rejects.toThrow();
    access.mockResolvedValueOnce(null);
    await expect(run.history.recordCall(call, signal)).rejects.toThrow(
      'History unavailable',
    );
    db.$executeRaw.mockResolvedValueOnce(0);
    await expect(run.history.recordCall(call, signal)).rejects.toThrow(
      'Generation history changed',
    );
    await run.history.recordCall(call, signal);
    await expect(run.history.recordCall(call, signal)).rejects.toThrow(
      'Invalid tool history',
    );
  });

  it('does not mark a pair that cannot fit the current text budget', async () => {
    const { direct, start, message, writes } = fixture();
    const source = await direct();
    const run = await start(source);
    message.findMany.mockResolvedValue([
      { ...source, content: 'x'.repeat(300_000) },
    ]);
    expect(await run.loadHistory()).toEqual([]);
    expect(writes.has(run.message.id)).toBe(false);
  });

  it('filters protected search matches before pagination without leaking raw matches through nextCursor', async () => {
    const { direct, access, service, db } = fixture();
    const source = await direct();
    const hidden = {
      ...conversation,
      proofs: [{ id: source.id, proof: source.toolHistory, matched: true }],
    };
    const first = { ...conversation, id: randomUUID(), proofs: null };
    const second = { ...conversation, id: randomUUID(), proofs: null };
    access.mockResolvedValue(null);
    db.$queryRaw
      .mockResolvedValueOnce([hidden, first])
      .mockResolvedValueOnce([second]);
    const page = await service.listConversations(owner, {
      search: 'answer',
      limit: 1,
    });
    expect(page.list.map((c) => c.id)).toEqual([first.id]);
    assert(page.nextCursor);
    expect(Buffer.from(page.nextCursor, 'base64url').toString()).toContain(
      first.id,
    );
    db.$queryRaw.mockResolvedValueOnce([hidden]);
    expect(
      await service.listConversations(owner, { search: 'answer', limit: 1 }),
    ).toEqual({ list: [], nextCursor: null });
    access.mockResolvedValue(scope);
    db.$queryRaw.mockResolvedValueOnce([hidden]);
    expect(
      (await service.listConversations(owner, { search: 'answer' })).list[0].id,
    ).toBe(conversation.id);
    access.mockClear();
    db.$queryRaw.mockResolvedValueOnce([
      { ...hidden, proofs: [{ ...hidden.proofs[0], matched: false }] },
    ]);
    expect(
      await service.listConversations(owner, { search: 'absent' }),
    ).toEqual({ list: [], nextCursor: null });
    expect(access).toHaveBeenCalledOnce();
  });
});

describe('activity authorization', () => {
  function activity(
    name: string,
    id: string = randomUUID(),
  ): ChatActivityEntry {
    return {
      offset: 0,
      part: {
        type: 'data-activity',
        id,
        data: { kind: 'tool', status: 'completed', name },
      },
    };
  }
  const skillStep = activity('读取技能');
  const read = activity('Clock');

  it.each(['failed', 'stopped'] as const)(
    'keeps interrupted TODO state aligned with the %s message and never accepts a label as proof',
    async (status) => {
      const { message, service } = fixture();
      const running = { kind: 'todo-list', name: '更新任务清单', status: 'running' };
      const task = {
        offset: 0,
        part: { id: randomUUID(), type: 'data-activity', data: running },
      };
      const forged = { ...row('forged'), activities: [activity('更新任务清单')] };
      const real = { ...row('actual'), status, activities: [task] };
      message.findMany.mockResolvedValue([forged, real]);
      const page = await service.listMessages(owner, conversationId, { partsVersion: '1' });
      const expected = status === 'failed' ? 'failed' : 'cancelled';
      expect(page.list[0].parts?.[0]).toMatchObject({
        type: 'todo-list', activity: { data: { ...running, status: expected } },
      });
      expect(page.list[1].redacted).toBe(true);
      const query = settleInterruptedParts(status);
      expect(query.sql).toContain("'todo-list'");
      expect(query.values).toContain(expected);
    },
  );

  it('rechecks empty and ordinary responses, preserving only trusted no-data steps without proof', async () => {
    const { message, service, access } = fixture();
    const simple = {
      ...row('plain'),
      activities: [skillStep, activity('读取技能参考资料')],
    };
    const empty = { ...row(''), status: 'failed', activities: [read] };
    const other = { ...row('restricted'), activities: [skillStep, read] };
    const invalid = {
      ...row('invalid'),
      activities: [{ ...skillStep, raw: 'hidden' }],
    };
    message.findMany.mockResolvedValue([invalid, other, empty, simple]);
    const page = messageListSchema.parse(
      await service.listMessages(owner, conversationId, {}),
    );
    expect(page.list[0]).toMatchObject({
      content: 'plain',
      activities: simple.activities,
    });
    expect(
      page.list
        .slice(1)
        .map((item) => [item.content, item.redacted, item.activities]),
    ).toEqual([
      ['', true, undefined],
      ['当前无权查看此回答', true, undefined],
      ['当前无权查看此回答', true, undefined],
    ]);
    expect(access).not.toHaveBeenCalled();
  });

  it('protects the complete group on paging, duplicate, search and SQL restore, including a missing link', async () => {
    const { start, message, service, access, writes, db } = fixture();
    const run = await start();
    const linked = { ...call, activityId: read.part.id };
    await run.history.recordCall(linked, signal);
    const proof = writes.get(run.message.id);
    expect(JSON.stringify(proof)).not.toContain(read.part.id);
    expect(JSON.stringify(proof)).not.toContain('Clock');
    const visible = {
      ...row('restricted', proof, run.message.id),
      activities: [skillStep, read],
    };
    const mismatch = { ...visible, activities: [skillStep, activity('Clock')] };
    const readPage = async (stored: typeof visible) => {
      message.findMany.mockResolvedValue([stored]);
      message.findUnique.mockResolvedValueOnce(stored);
      const { list } = await service.listMessages(owner, conversationId, {});
      const duplicate = await service.beginGeneration(
        owner,
        conversationId,
        input,
        () => {
          throw new Error('replayed');
        },
      );
      expect(duplicate.kind).toBe('duplicate');
      expect(duplicate.message).toEqual(list[0]);
      return list[0];
    };
    expect(await readPage(visible)).toMatchObject({
      content: 'restricted',
      activities: visible.activities,
    });
    const next = await start(visible);
    expect(await next.loadHistory()).toEqual([
      { role: 'user', content: input.content },
      { role: 'assistant', content: 'restricted' },
    ]);
    for (const stored of [mismatch, visible]) {
      if (stored === visible) access.mockResolvedValue(null);
      const denied = await readPage(stored);
      expect(denied).toMatchObject({
        redacted: true,
        content: '当前无权查看此回答',
      });
      expect(denied).not.toHaveProperty('activities');
      expect(await next.loadHistory()).toEqual([]);
      db.$queryRaw.mockResolvedValueOnce([
        {
          ...conversation,
          proofs: [
            {
              id: stored.id,
              proof,
              matched: true,
              activities: stored.activities,
            },
          ],
        },
      ]);
      expect(
        await service.listConversations(owner, { search: 'restricted' }),
      ).toEqual({ list: [], nextCursor: null });
    }
    expect(JSON.stringify(access.mock.calls)).not.toContain(read.part.id);
  });

  it('links simultaneous calls individually and rejects reused or non-display IDs', async () => {
    const { start, writes, message, service } = fixture();
    const run = await start();
    const second = activity('Clock');
    const one = { ...call, activityId: read.part.id };
    const two = { ...call, callId: 'second', activityId: second.part.id };
    await Promise.all([
      run.history.recordCall(two, signal),
      run.history.recordCall(one, signal),
    ]);
    const proof = writes.get(run.message.id);
    expect(proof).toMatchObject({
      calls: [{ callId: 'second' }, { callId: call.callId }],
    });
    for (const activityId of [one.activityId, run.message.id, 'provider-id']) {
      const duplicate = { ...call, callId: 'third', activityId };
      await expect(run.history.recordCall(duplicate, signal)).rejects.toThrow(
        'Invalid tool history',
      );
    }
    const stored = {
      ...row('ok', proof, run.message.id),
      activities: [read, second],
    };
    message.findMany.mockResolvedValue([stored]);
    const result = await service.listMessages(owner, conversationId, {});
    expect(result.list[0].activities).toEqual(stored.activities);
  });

  it('requires current rights for a linked failure without accepting a forged completion', async () => {
    const { start, writes, message, service, access } = fixture();
    const run = await start();
    const failure = {
      ...call,
      status: 'denied' as const,
      result: JSON.stringify({ ok: false, reason: 'denied' }),
      activityId: read.part.id,
    };
    await run.history.recordCall(failure, signal);
    const stored = {
      ...row('denied', writes.get(run.message.id), run.message.id),
      activities: [read],
    };
    message.findMany.mockResolvedValue([stored]);
    const get = async () =>
      (await service.listMessages(owner, conversationId, {})).list[0];
    expect((await get()).redacted).toBe(true);
    const actual = structuredClone(read);
    actual.part.data.status = 'denied';
    message.findMany.mockResolvedValue([{ ...stored, activities: [actual] }]);
    expect((await get()).activities).toEqual([actual]);
    access.mockResolvedValue(null);
    expect((await get()).redacted).toBe(true);
    await expect(run.history.refresh(signal)).rejects.toThrow(
      'History unavailable',
    );
  });

  it('keeps approved public summaries and terminal output display-only and protects them on a derived turn', async () => {
    const { start, direct, writes, message, service, access } = fixture();
    const activities: ChatActivityEntry[] = [
      {
        offset: 0,
        part: {
          type: 'data-activity',
          id: randomUUID(),
          data: {
            kind: 'reasoning-summary',
            summary: 'Public progress',
            status: 'completed',
          },
        },
      },
      {
        offset: 1,
        part: {
          type: 'data-activity',
          id: randomUUID(),
          data: {
            kind: 'terminal',
            operation: 'check',
            status: 'completed',
            exitCode: 0,
            output: 'Fixture OK',
          },
        },
      },
    ];
    const plain = { ...row('public'), activities };
    const origin = await direct();
    const next = await start(origin);
    message.findMany.mockResolvedValue([origin, plain]);
    const history = await next.loadHistory();
    expect(history.map((m) => m.content)).toEqual([
      input.content,
      'public',
      input.content,
      origin.content,
    ]);
    expect(JSON.stringify(history)).not.toMatch(/Public progress|Fixture OK/);
    const derived = {
      ...row('derived', writes.get(next.message.id), next.message.id),
      activities,
    };
    message.findMany.mockResolvedValue([derived, plain]);
    const page = async () =>
      (await service.listMessages(owner, conversationId, {})).list;
    expect((await page()).map((m) => m.activities)).toEqual([
      activities,
      activities,
    ]);
    access.mockResolvedValue(null);
    const [visible, hidden] = await page();
    expect(visible.activities).toEqual(activities);
    expect(hidden.redacted).toBe(true);
    expect(hidden.activities).toBeUndefined();
  });

  it('requires an exact MCP source even for matching activity IDs and never invokes a provider', async () => {
    const id = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
    const name = mcpToolAlias(id);
    const mcp = provider(id, name);
    const query = vi.spyOn(mcp, 'query');
    expect(() => new ReadToolRegistry([mcp])).toThrow('tool-invalid');
    const { start, writes, message, service, access } = fixture();
    const run = await start();
    const linked = { ...call, id, name, activityId: read.part.id };
    await expect(run.history.recordCall(linked, signal)).rejects.toThrow();
    expect(writes.size).toBe(0);
    const stored = row('result', null, run.message.id);
    const item: ChatActivityEntry = {
      offset: 0,
      part: {
        ...read.part,
        data: {
          kind: 'mcp',
          connection: 'local',
          service: 'Station',
          name: 'Clock',
          status: 'completed',
        },
      },
    };
    const get = async (entry: ChatActivityEntry) => {
      message.findMany.mockResolvedValue([{ ...stored, activities: [entry] }]);
      return (await service.listMessages(owner, conversationId, {})).list[0];
    };
    expect((await get(read)).redacted).toBe(true);
    expect((await get(item)).redacted).toBe(true);
    access.mockResolvedValue('different-device');
    expect((await get(item)).redacted).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });
});
