import { randomUUID } from 'node:crypto';
import {
  type ChatActivityEntry,
  chatActivityPartSchema,
} from '@best/contracts';
import { Logger } from '@nestjs/common';
import type { Prisma } from '../../../../../src/generated/prisma/client.js';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import { generationWriter } from '../../../../../src/modules/agent/conversation/generation.js';
import {
  historyReader,
  toolHistory,
} from '../../../../../src/modules/agent/conversation/tool-history.js';
import { TURN_TIMEOUT_MS, type ModelStepEvent } from '../../../../../src/modules/agent/model/model.service.js';
import { DeepAgentService } from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import { ReadToolRegistry } from '../../../../../src/modules/agent/tool/read-gateway.js';
import { chatFixture } from '../../../../chat.fixture.js';
import {
  alias,
  answer,
  call,
  fixture,
  readFile,
  ref,
} from '../runtime/read-session.fixture.js';

const valid = call(alias, { sample: 'valid' }, 'model-private-id');
const delta = (text: string): ModelStepEvent => ({
  type: 'text-delta',
  delta: text,
});

// Use the real graph, gateway, projection, SQL writer and proof algorithms.
// The model, granted directory, skill storage and database I/O are synthetic.
function setup(...steps: ModelStepEvent[][]) {
  return attempt(randomUUID(), ...steps);
}

function attempt(conversationId: string, ...steps: ModelStepEvent[][]) {
  const f = fixture();
  const { skills, generation, model, conversations, checkpoints, zev, input } =
    chatFixture();
  const { userId } = f.input;
  generation.message.conversationId = conversationId;
  const { id: assistantId } = generation.message;
  generation.selection = { mode: 'fixed', skill: ref, automatic: false };
  skills.loadSkill.mockResolvedValue({
    ...ref,
    name: 'Hidden',
    instructions: 'private-guidance',
  });
  skills.getActivatedSkill.mockResolvedValue(f.activation);
  skills.readSkillResource.mockResolvedValue({
    path: f.activation.referencePaths[0],
    content: 'private-resource',
  });
  skills.canUseSkillTool.mockResolvedValue(true);
  model.streamStep.mockImplementation(async function* () {
    yield* steps.shift() ?? [];
  });
  let proof: unknown;
  const sql = vi.fn(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('SET tool_history'))
        proof = JSON.parse(String(values[0]));
      return 1;
    },
  );
  const db = { $executeRaw: sql } as unknown as Prisma.TransactionClient;
  const access = vi.fn(async () => f.bindingKey);
  const reader = (signal: AbortSignal) =>
    historyReader(
      userId,
      skills,
      access,
      f.registry,
      { kind: 'display' },
      signal,
    );
  const history = toolHistory(
    db,
    { userId, conversationId, assistantId },
    reader,
  );
  generation.history.recordCall.mockImplementation(history.recordCall);
  generation.history.refresh.mockImplementation(history.refresh);
  const writer = generationWriter(db, userId, assistantId);
  const checkpoint = vi.fn(writer.checkpoint.bind(writer));
  const finish = vi.fn(writer.finish.bind(writer));
  conversations.beginGeneration.mockResolvedValue({
    ...generation,
    checkpoint,
    finish,
  });
  async function send(retryOf?: string) {
    const agent = new DeepAgentService(model, [], checkpoints, f.registry);
    const chat = new ChatService(
      conversations as unknown as ConversationService,
      model,
      agent,
      skills,
      zev,
    );
    const response = await chat.send(
      userId,
      conversationId,
      retryOf
        ? { clientMessageId: randomUUID(), retryOf }
        : { ...input, skillId: ref.id, skillVersion: ref.version },
    );
    if (!(response instanceof Response)) throw Error('Missing response');
    return response;
  }
  return {
    ...f,
    skills,
    model,
    assistantId,
    generation,
    checkpoint,
    finish,
    send,
    proof: () => proof,
    read: (entries: readonly ChatActivityEntry[]) =>
      reader(new AbortController().signal).read(
        conversationId,
        assistantId,
        proof,
        entries,
      ),
  };
}

function parts(sse: string) {
  return sse
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: {"type":"data-activity"'))
    .map((frame) => chatActivityPartSchema.parse(JSON.parse(frame.slice(6))));
}

describe('ordered execution activities', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('orders two sibling calls and a later step, correlates proofs and round-trips UTF-16 offsets', async () => {
    const f = setup(
      [
        delta('🌿'),
        call(alias, { sample: 'adjust' }, 'adjust-id')[0],
        ...valid,
      ],
      [delta('next'), ...readFile()],
      answer('done'),
    );
    const body = await (await f.send()).text();
    expect(body).toContain('"type":"finish"');
    expect(body).not.toMatch(
      /private|Hidden|references|marker|sample|adjust|read_skill|skill_tool|reasoning|terminal|ticket|bindingKey/,
    );
    const frames = parts(body);
    expect(
      frames.map((p) => [p.data.kind === 'tool' && p.data.name, p.data.status]),
    ).toEqual([
      ['读取技能', 'running'],
      ['读取技能', 'completed'],
      ['Synthetic', 'running'],
      ['Synthetic', 'failed'],
      ['Synthetic', 'running'],
      ['Synthetic', 'completed'],
      ['读取技能参考资料', 'running'],
      ['读取技能参考资料', 'completed'],
    ]);
    expect(frames[3].data).toMatchObject({ error: 'invalid', inputCount: 1 });
    expect(frames[5].data).toMatchObject({
      resultBytes: Buffer.byteLength(
        JSON.stringify({ synthetic: 'restricted-marker' }),
      ),
      inputCount: 1,
    });
    const ids = frames.filter((_, i) => i % 2 === 0).map((p) => p.id);
    expect(new Set([...ids, f.assistantId]).size).toBe(5);
    expect(frames.filter((_, i) => i % 2).map((p) => p.id)).toEqual(ids);
    expect(
      f.generation.history.recordCall.mock.calls.map(([c]) => [
        c.callId,
        c.activityId,
        c.status,
      ]),
    ).toEqual([
      ['adjust-id', ids[1], 'invalid'],
      ['model-private-id', ids[2], 'ok'],
    ]);
    expect(f.query).toHaveBeenCalledTimes(2);
    const [status, text, snapshot] = f.finish.mock.calls[0];
    expect([status, text]).toEqual(['completed', '🌿nextdone']);
    expect(snapshot).toEqual(
      [0, 2, 2, 6].map((offset, i) => ({ offset, part: frames[i * 2 + 1] })),
    );
    expect(f.checkpoint.mock.calls[0][1]?.[0].part.data.status).toBe('running');
    for (const n of [1, 2, 3])
      expect(body).toContain('"id":"' + f.assistantId + ':' + n + '"');
    expect(JSON.stringify(f.proof())).not.toMatch(
      /restricted-marker|private-guidance|data-activity|"sample"/,
    );
    for (const id of ids) {
      expect(JSON.stringify(f.proof())).not.toContain(id);
      expect(JSON.stringify(f.model.streamStep.mock.calls)).not.toContain(id);
    }
    expect(await f.read(snapshot!)).toBeDefined();
    f.skills.canUseSkillTool.mockResolvedValue(false);
    expect(await f.read(snapshot!)).toBeUndefined();
    expect(f.query).toHaveBeenCalledTimes(2);
  });

  it('waits for proof before completing, then drops the whole result on a rejected write', async () => {
    const f = setup(valid, answer());
    let reject!: (e: Error) => void;
    f.generation.history.recordCall.mockImplementationOnce(
      () =>
        new Promise((_, r) => {
          reject = r;
        }),
    );
    const pending = (await f.send()).text();
    await vi.waitFor(() =>
      expect(f.generation.history.recordCall).toHaveBeenCalledOnce(),
    );
    expect(f.model.streamStep).toHaveBeenCalledOnce();
    expect(f.checkpoint.mock.calls.at(-1)?.[1]?.at(-1)?.part.data.status).toBe(
      'running',
    );
    reject(Error('private proof'));
    const body = await pending;
    expect(body).toContain('"type":"error"');
    expect(body).not.toMatch(/private|resultBytes|text-delta|finish/);
    expect(f.finish.mock.calls[0][2]?.at(-1)?.part.data.status).toBe('failed');
    expect(f.model.streamStep).toHaveBeenCalledOnce();
  });

  it.each(['before-dispatch', 'after-proof'] as const)(
    'rechecks a revoked provider after checkpoint %s',
    async (phase) => {
      const f = setup([delta('intro'), ...valid], answer('private-answer'));
      const original = f.checkpoint.getMockImplementation()!;
      f.checkpoint.mockImplementation(async (text, entries) => {
        const result = await original(text, entries);
        const data = entries?.at(-1)?.part.data;
        if (
          data?.kind === 'tool' &&
          data.name === 'Synthetic' &&
          data.status ===
            (phase === 'before-dispatch' ? 'running' : 'completed')
        )
          f.check.mockResolvedValue({ ok: false, reason: 'denied' });
        return result;
      });
      const body = await (await f.send()).text();
      expect(body).toContain('工具或历史数据暂不可用');
      expect(body).not.toMatch(/resultBytes|private|finish/);
      expect(f.query).toHaveBeenCalledTimes(
        phase === 'before-dispatch' ? 0 : 1,
      );
      expect(f.model.streamStep).toHaveBeenCalledOnce();
      expect(f.finish.mock.calls[0].slice(0, 2)).toEqual(['failed', 'intro']);
      expect(parts(body)).toHaveLength(phase === 'before-dispatch' ? 2 : 3);
    },
  );

  it('cancels an in-flight query, discards late data and allocates independent retry IDs', async () => {
    const f = setup(valid, answer());
    let release!: () => void;
    f.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, data: { synthetic: 'late' } });
        }),
    );
    const reader = (await f.send()).body!.getReader();
    const reading = (async () => {
      while (!(await reader.read()).done) {
        /* drain */
      }
    })();
    await vi.waitFor(() => expect(f.query).toHaveBeenCalledOnce());
    await reader.cancel();
    await reading;
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledOnce());
    const [status, , entries] = f.finish.mock.calls[0];
    expect(status).toBe('stopped');
    expect(entries?.at(-1)?.part.data.status).toBe('cancelled');
    expect(f.query.mock.calls[0][2].aborted).toBe(true);
    release();
    const retry = attempt(f.generation.message.conversationId, valid, answer());
    const body = await (await retry.send(f.assistantId)).text();
    expect(body).toContain('"type":"finish"');
    expect(retry.query).toHaveBeenCalledOnce();
    for (const { part } of entries!) expect(body).not.toContain(part.id);
    expect(f.generation.history.recordCall).not.toHaveBeenCalled();
    expect(f.model.streamStep).toHaveBeenCalledOnce();
  });

  it.each(['text-end', 'data-activity'])(
    'times out a reader paused at intermediate %s without starting the read',
    async (type) => {
      vi.useFakeTimers();
      const f = setup(answer());
      const reader = (await f.send()).body!.getReader();
      await reader.read();
      await reader.read();
      if (type === 'data-activity') await reader.read();
      await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS + 1);
      expect(f.finish).toHaveBeenCalledOnce();
      expect(f.finish.mock.calls[0][0]).toBe('failed');
      expect(f.finish.mock.calls[0][2]?.[0].part.data.status).toBe('failed');
      expect(f.skills.loadSkill).not.toHaveBeenCalled();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        '"type":"' + type + '"',
      );
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        '"type":"error"',
      );
      await reader.cancel();
    },
  );

  it('checks again between the intermediate text-end and activity even without a new checkpoint', async () => {
    const f = setup([delta('intro'), ...valid], answer());
    const original = f.checkpoint.getMockImplementation()!;
    f.checkpoint.mockImplementation(async (text, entries) => {
      const result = await original(text, entries);
      if (entries?.length === 2)
        f.generation.history.refresh
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(Error('revoked'));
      return result;
    });
    const body = await (await f.send()).text();
    expect(body).toContain('"type":"text-end","id":"' + f.assistantId + ':1"');
    expect(body).toContain('工具或历史数据暂不可用');
    expect(body).not.toMatch(/Synthetic|finish/);
    expect(f.query).not.toHaveBeenCalled();
    expect(f.finish.mock.calls[0][2]?.at(-1)?.part.data.status).toBe('failed');
  });

  it('retracts a delta after a post-checkpoint revocation while preserving the accepted activity offsets', async () => {
    const f = setup([delta('ok'), ...valid], answer('private-delta'));
    const original = f.checkpoint.getMockImplementation()!;
    f.checkpoint.mockImplementation(async (text, entries) => {
      const result = await original(text, entries);
      if (text === 'okprivate-delta')
        f.skills.canUseSkillTool.mockResolvedValue(false);
      return result;
    });
    const body = await (await f.send()).text();
    expect(body).toContain('工具或历史数据暂不可用');
    expect(body).not.toMatch(/private|finish/);
    expect(f.finish.mock.calls[0].slice(0, 2)).toEqual(['failed', 'ok']);
    expect(f.finish.mock.calls[0][2]?.map((item) => item.offset)).toEqual([
      0, 2,
    ]);
    expect(await f.finish.mock.results[0].value).toBe(true);
  });

  it('rejects a lost activity checkpoint before dispatch', async () => {
    const f = setup(valid, answer());
    f.checkpoint.mockResolvedValueOnce(false);
    const body = await (await f.send()).text();
    expect(body).toContain('"type":"error"');
    expect(body).not.toMatch(/data-activity|finish/);
    expect(f.skills.loadSkill).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
    expect(f.finish.mock.calls[0][0]).toBe('failed');
  });

  it.each(['denied', 'timeout'] as const)(
    'pairs %s without a result, raw failure or retry',
    async (reason) => {
      vi.useFakeTimers();
      const f = setup(valid, answer());
      if (reason === 'timeout')
        f.query.mockImplementationOnce(() => new Promise(() => {}));
      else f.query.mockResolvedValueOnce({ ok: false, reason });
      const pending = (await f.send()).text();
      await vi.advanceTimersByTimeAsync(5001);
      const body = await pending;
      const last = parts(body).at(-1)!;
      expect(last.data).toMatchObject(
        reason === 'timeout'
          ? { status: 'failed', error: 'timeout' }
          : { status: 'denied' },
      );
      expect(last.data).not.toHaveProperty('resultBytes');
      expect(f.generation.history.recordCall.mock.calls[0][0]).toMatchObject({
        activityId: last.id,
        status: reason,
      });
      expect(body).toContain('"type":"finish"');
      expect(f.query).toHaveBeenCalledOnce();
      if (reason === 'timeout')
        expect(f.query.mock.calls[0][2].aborted).toBe(true);
    },
  );

  it('does not admit a reserved skill label for a registered provider', async () => {
    const f = fixture(valid, answer());
    const registry = new ReadToolRegistry([
      { ...f.provider, name: '读取技能' },
    ]);
    const events = await f.run({ activities: true }, registry);
    expect(events.at(-1)?.type).toBe('finish');
    expect(events.filter((e) => e.type === 'activity')).toHaveLength(2);
    expect(f.recordCall.mock.calls[0][0]).not.toHaveProperty('activityId');
  });
});
