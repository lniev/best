import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import { ModelError, TURN_TIMEOUT_MS } from '../../../../../src/modules/agent/model/model.service.js';
import {
  DeepAgentService,
  type AgentTool,
} from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import { chatFixture } from '../../../../chat.fixture.js';

function setup(tools: AgentTool[] = []) {
  const {
    model,
    generation,
    conversations,
    input,
    conversation,
    checkpoints,
    saver,
    skills,
    zev,
    shortlist,
  } = chatFixture();
  const agent = new DeepAgentService(model, tools, checkpoints);
  const chat = new ChatService(
    conversations as unknown as ConversationService,
    model,
    agent,
    skills,
    zev,
  );
  async function send() {
    const response = await chat.send(42, conversation.id, input);
    if (!(response instanceof Response)) throw new Error('Expected a stream');
    return response;
  }
  return { model, generation, send, agent, skills, shortlist, saver };
}

function setupWithTool() {
  const execute = vi.fn<AgentTool['execute']>().mockResolvedValue({
    value: 'private result',
  });
  const tool: AgentTool = {
    name: 'lookup',
    description: 'Read a fixture value',
    enabled: true,
    readOnly: true,
    inputSchema: z.strictObject({ key: z.string() }),
    authorize: ({ userId }) => userId === 42,
    execute,
  };
  const fixture = setup([tool]);
  fixture.model.streamStep.mockImplementationOnce(async function* () {
    yield {
      type: 'tool-call',
      toolCallId: 'private-call',
      toolName: tool.name,
      input: { key: 'private argument' },
    } as const;
    yield { type: 'finish', finishReason: 'tool-calls' } as const;
  });
  return { ...fixture, execute };
}

describe('ChatService', () => {
  afterEach(() => vi.useRealTimers());

  it('binds text attachments to the question rather than the skill and sums reported step usage', async () => {
    const { model, generation, skills, send, saver } = setup();
    const skill = { id: randomUUID(), version: 1 };
    const path = 'references/example.md';
    const secret = 'private text attachment';
    Object.assign(generation, {
      attachments: [{ kind: 'text', name: 'readme.md', text: secret }],
      selection: { mode: 'fixed', skill, automatic: false },
    });
    skills.loadSkill.mockResolvedValue({
      ...skill,
      name: 'Notes',
      instructions: 'private instruction',
    });
    skills.getActivatedSkill.mockResolvedValue({
      ...skill,
      requires: [],
      optional: [],
      referencePaths: [path],
    });
    skills.readSkillResource.mockResolvedValue({
      path,
      content: 'private resource',
    });
    model.streamStep
      .mockImplementationOnce(async function* ({ report }) {
        report?.usage({ input: 10, output: 1, total: 11, cached: 2 });
        yield {
          type: 'tool-call',
          toolName: 'read_skill_resource',
          toolCallId: 'read',
          input: { path },
        } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      })
      .mockImplementationOnce(async function* ({ report }) {
        report?.usage({ input: 20, output: 2, total: 22 });
        yield { type: 'text-delta', delta: 'done' } as const;
        yield { type: 'finish', finishReason: 'stop' } as const;
      });
    const output = await (await send()).text();
    expect(output).toContain('"type":"finish"');
    const reports = output
      .split('\n')
      .filter((line) => /^data: \{"type":"data-(usage|output-speed)"/.test(line))
      .map((line) => JSON.parse(line.slice(6)));
    expect(reports).toEqual([
      { type: 'data-output-speed', data: expect.any(Number) },
      {
        type: 'data-usage',
        data: {
          input: 30,
          output: 3,
          total: 33,
          used: 20,
          window: expect.any(Number),
        },
      },
    ]);
    expect(reports[0].data).toBeGreaterThan(0);
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    for (const [step] of model.streamStep.mock.calls) {
      const only = step.messages.filter((m) =>
        JSON.stringify(m).includes(secret),
      );
      expect(only).toEqual([
        { role: 'user', content: expect.stringContaining(generation.question) },
      ]);
    }
    const stored = [];
    for await (const tuple of saver.list({})) stored.push(tuple);
    expect(JSON.stringify([stored, output])).not.toContain(secret);
  });

  it('ranks every eligible summary with only this question and activates the model choice on this attempt', async () => {
    const { generation, model, agent, skills, shortlist, send } = setup();
    const run = vi.spyOn(agent, 'run');
    const catalog = Array.from({ length: 17 }, (_, index) => ({
      id: randomUUID(),
      version: index + 1,
      name: '技能' + index,
      description: '',
    }));
    const ranked = catalog.slice(-10).reverse();
    const { id, version, name } = ranked[1];
    skills.listCandidates.mockResolvedValue(catalog);
    shortlist.mockResolvedValue(ranked);
    skills.loadSkill.mockResolvedValue({
      id,
      version,
      name,
      instructions: 'private document',
    });
    model.streamStep.mockImplementationOnce(async function* () {
      yield {
        type: 'tool-call',
        toolCallId: 'synthetic-choice',
        toolName: 'read_skill',
        input: { file_path: '/skills/2/SKILL.md' },
      } as const;
      yield { type: 'finish', finishReason: 'tool-calls' } as const;
    });
    const output = await (await send()).text();
    expect(skills.listCandidates).toHaveBeenCalledExactlyOnceWith(42);
    expect(shortlist).toHaveBeenCalledExactlyOnceWith(
      catalog,
      '  hello  ',
      run.mock.calls[0][0].signal,
    );
    expect(run.mock.calls[0][0].skills).toMatchObject({
      mode: 'auto',
      candidates: ranked,
    });
    expect(skills.loadSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      { id, version },
      true,
      expect.any(AbortSignal),
    );
    expect(skills.activateSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      generation.message.id,
      { id, version },
    );
    expect(skills.loadSkill).toHaveBeenCalledBefore(skills.activateSkill);
    expect(skills.activateSkill).toHaveBeenCalledBefore(
      skills.getActivatedSkill,
    );
    const owner = {
      userId: 42,
      conversationId: generation.message.conversationId,
      assistantId: generation.message.id,
    };
    expect(skills.getActivatedSkill.mock.calls.length).toBeGreaterThan(1);
    for (const args of skills.getActivatedSkill.mock.calls)
      expect(args).toEqual([owner, { id, version }]);
    expect(skills.readSkillResource).not.toHaveBeenCalled();
    expect(skills.canUseSkillTool).not.toHaveBeenCalled();
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    expect(output).not.toMatch(/private|技能\d|read_skill|SKILL.md/);
    expect(output.match(/"name":"读取技能"/g)).toHaveLength(2);
    expect(output).toContain('"type":"finish"');
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'completed',
      '第一段\n第二段',
      [
        expect.objectContaining({
          offset: 0,
          part: expect.objectContaining({
            data: expect.objectContaining({
              name: '读取技能',
              status: 'completed',
            }),
          }),
        }),
      ],
    );
  });

  it.each(['fixed', 'auto'] as const)(
    'loads only the requested reference after %s activation, scoped to this attempt',
    async (mode) => {
      const { generation, model, skills, shortlist, send } = setup();
      const skill = { id: randomUUID(), version: 4 };
      const path = 'references/notes.md';
      if (mode === 'auto') {
        const candidate = {
          ...skill,
          name: 'Notes',
          description: 'Read notes',
        };
        skills.listCandidates.mockResolvedValue([candidate]);
        shortlist.mockResolvedValue([candidate]);
        model.streamStep.mockImplementationOnce(async function* () {
          yield {
            type: 'tool-call',
            toolCallId: 'select',
            toolName: 'read_skill',
            input: { file_path: '/skills/1/SKILL.md' },
          } as const;
          yield { type: 'finish', finishReason: 'tool-calls' } as const;
        });
      } else {
        generation.selection = { mode, skill, automatic: false };
      }
      skills.loadSkill.mockResolvedValue({
        ...skill,
        name: 'Notes',
        instructions: 'private instruction',
      });
      skills.getActivatedSkill.mockResolvedValue({
        ...skill,
        requires: [],
        optional: [],
        referencePaths: [path, 'references/unused.txt'],
      });
      skills.readSkillResource.mockResolvedValue({
        path,
        content: 'private notes',
      });
      model.streamStep.mockImplementationOnce(async function* () {
        yield {
          type: 'tool-call',
          toolName: 'read_skill_resource',
          toolCallId: 'read-notes',
          input: { path },
        } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      });
      const body = await (await send()).text();
      expect(body).toContain('"type":"finish"');
      expect(body).not.toMatch(/private|references|read_skill|read-notes/);
      const identity = {
        userId: 42,
        conversationId: generation.message.conversationId,
        assistantId: generation.message.id,
      };
      expect(skills.loadSkill).toHaveBeenCalledExactlyOnceWith(
        42,
        skill,
        mode === 'auto',
        expect.any(AbortSignal),
      );
      expect(skills.activateSkill).toHaveBeenCalledBefore(
        skills.getActivatedSkill,
      );
      expect(skills.getActivatedSkill).toHaveBeenCalledBefore(
        skills.readSkillResource,
      );
      expect(skills.getActivatedSkill.mock.calls.length).toBeGreaterThan(2);
      for (const args of skills.getActivatedSkill.mock.calls)
        expect(args).toEqual([identity, skill]);
      expect(body.match(/"name":"读取技能参考资料"/g)).toHaveLength(2);
      expect(skills.readSkillResource).toHaveBeenCalledExactlyOnceWith(
        identity,
        skill,
        path,
        expect.any(AbortSignal),
      );
      const steps = model.streamStep.mock.calls.map(([request]) =>
        JSON.stringify(request.messages),
      );
      expect(steps.at(-2)).not.toContain('private notes');
      expect(steps.at(-1)).toContain('private notes');
      expect(generation.history.recordCall).not.toHaveBeenCalled();
      expect(skills.canUseSkillTool).not.toHaveBeenCalled();
    },
  );

  it('rechecks inherited access after activation before sending the skill to the model', async () => {
    const { generation, model, skills, send } = setup();
    const skill = { id: randomUUID(), version: 4 };
    generation.selection = { mode: 'fixed', skill, automatic: false };
    skills.loadSkill.mockResolvedValue({
      ...skill,
      name: 'Notes',
      instructions: 'private instruction',
    });
    skills.getActivatedSkill.mockImplementationOnce(async () => {
      generation.history.refresh.mockRejectedValue(new Error('private grant'));
      return { ...skill, requires: [], optional: [], referencePaths: [] };
    });
    const body = await (await send()).text();
    expect(body).toContain('工具或历史数据暂不可用，请重新确认权限');
    expect(body).not.toMatch(/private|text-delta|finish/);
    expect(model.streamStep).not.toHaveBeenCalled();
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '', [
      expect.objectContaining({ offset: 0 }),
    ]);
  });

  it('binds generation permissions to the admitted attempt and ignores cancelled checks', async () => {
    const { generation, skills, agent, send } = setup();
    const skill = { id: randomUUID(), version: 7 };
    generation.selection = { mode: 'fixed', skill, automatic: true };
    const tool = 'fixture.lookup@1';
    const run = vi
      .spyOn(agent, 'run')
      .mockImplementationOnce(async function* (request) {
        const callbacks = request.skills!;
        const controller = new AbortController();
        const allowed = await callbacks.canUseTool!(
          skill,
          tool,
          request.signal,
        );
        controller.abort();
        await expect(
          callbacks.canUseTool!(skill, tool, controller.signal),
        ).rejects.toThrow();
        if (!allowed) yield { type: 'error', reason: 'tool-denied' } as const;
      });
    const output = await (await send()).text();
    expect(output).toContain('工具或历史数据暂不可用，请重新确认权限');
    expect(run.mock.calls[0][0].history).toBe(generation.history);
    expect(skills.canUseSkillTool).toHaveBeenCalledExactlyOnceWith(
      {
        userId: 42,
        conversationId: generation.message.conversationId,
        assistantId: generation.message.id,
      },
      skill,
      tool,
      'generation',
    );
  });

  it('drops a revoked delta before checkpointing and cancels before graph cleanup', async () => {
    const { generation, agent, send } = setup();
    const closed = vi.fn();
    const run = vi.spyOn(agent, 'run').mockImplementationOnce(async function* ({
      signal,
    }) {
      try {
        yield { type: 'text-delta', delta: 'allowed' } as const;
        generation.history.refresh.mockRejectedValue(
          new Error('private evidence'),
        );
        yield { type: 'text-delta', delta: 'private text' } as const;
        yield { type: 'finish', finishReason: 'stop' } as const;
      } finally {
        closed(signal.aborted);
      }
    });
    const body = await (await send()).text();
    expect(body).toContain('"delta":"allowed"');
    expect(body).toContain('工具或历史数据暂不可用，请重新确认权限');
    expect(body).not.toMatch(/private|finish|text-end/);
    expect(generation.checkpoint).toHaveBeenCalledExactlyOnceWith('allowed');
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      'allowed',
    );
    expect(closed).toHaveBeenCalledExactlyOnceWith(true);
    expect(run).toHaveBeenCalledOnce();
    for (const [signal] of generation.history.refresh.mock.calls) {
      expect(signal).toBe(run.mock.calls[0][0].signal);
    }
  });

  it('cancels a pending history check without resuming work on its late result', async () => {
    const { generation, agent, send } = setup();
    vi.spyOn(agent, 'run').mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'private text' } as const;
    });
    let release!: () => void;
    generation.history.refresh.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.read();
    const pending = reader.read();
    await vi.waitFor(() =>
      expect(generation.history.refresh).toHaveBeenCalledOnce(),
    );
    await reader.cancel();
    await pending;
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', ''),
    );
    expect(generation.history.refresh.mock.calls[0][0].aborted).toBe(true);
    release();
    await Promise.resolve();
    expect(generation.checkpoint).not.toHaveBeenCalled();
  });

  it('does not confirm completion when access changes during the final graph write', async () => {
    const { generation, agent, send } = setup();
    vi.spyOn(agent, 'run').mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'allowed' } as const;
      generation.history.refresh.mockRejectedValue(new Error('private detail'));
      yield { type: 'finish', finishReason: 'stop' } as const;
    });
    const output = await (await send()).text();
    expect(output).toContain('"type":"error"');
    expect(output).not.toMatch(/private|finish|text-end/);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      'allowed',
    );
  });

  it('keeps an automatic retry fixed and rejects revoked use before the model sees it', async () => {
    const { generation, model, skills, shortlist, send } = setup();
    const skill = { id: randomUUID(), version: 5 };
    generation.selection = { mode: 'fixed', skill, automatic: true };
    skills.loadSkill.mockResolvedValue({
      ...skill,
      name: '原名',
      instructions: 'private document',
    });
    skills.activateSkill.mockRejectedValue(new Error('private failure'));
    const output = await (await send()).text();
    expect(skills.listCandidates).not.toHaveBeenCalled();
    expect(shortlist).not.toHaveBeenCalled();
    expect(skills.loadSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      skill,
      true,
      expect.any(AbortSignal),
    );
    expect(skills.activateSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      generation.message.id,
      skill,
    );
    expect(model.streamStep).not.toHaveBeenCalled();
    expect(output).toContain('"errorText":"技能不可用或已变更，请重新选择"');
    expect(output).not.toMatch(/private|原名|finish/);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '', [
      expect.objectContaining({ offset: 0 }),
    ]);
  });

  it('does not expose an unranked catalog when shortlisting returns nothing', async () => {
    const { model, skills, agent, send } = setup();
    skills.listCandidates.mockResolvedValue([
      { id: randomUUID(), name: 'private', version: 3, description: '' },
    ]);
    const run = vi.spyOn(agent, 'run');
    expect(await (await send()).text()).toContain('"type":"finish"');
    expect(run.mock.calls[0][0]).not.toHaveProperty('skills');
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(skills.loadSkill).not.toHaveBeenCalled();
    expect(skills.activateSkill).not.toHaveBeenCalled();
  });

  it('releases a cancelled reservation while the directory read is pending and ignores late rows', async () => {
    const { generation, model, skills, shortlist, send } = setup();
    let release!: () => void;
    skills.listCandidates.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.read();
    const pending = reader.read();
    await vi.waitFor(() =>
      expect(skills.listCandidates).toHaveBeenCalledOnce(),
    );
    await reader.cancel();
    await pending;
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', ''),
    );
    release();
    await Promise.resolve();
    expect(shortlist).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('charges shortlisting time to the model deadline and classifies timeout as failed', async () => {
    vi.useFakeTimers();
    const { generation, model, shortlist, send } = setup();
    shortlist.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 7_000));
      return [];
    });
    model.streamStep.mockImplementationOnce(async function* ({ signal }) {
      yield { type: 'text-delta', delta: 'partial' } as const;
      await once(signal, 'abort');
      throw new ModelError('aborted');
    });
    const pending = (await send()).text();
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS - 1);
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(generation.finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toContain('"type":"error"');
    expect(shortlist.mock.calls[0][2].aborted).toBe(true);
    expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      'partial',
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('publishes and persists only answer text across a read-only tool round trip', async () => {
    const { generation, model, execute, send } = setupWithTool();
    model.streamStep.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'answer' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    });
    const output = await (await send()).text();
    const { id, conversationId } = generation.message;
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      { key: 'private argument' },
      { userId: 42, conversationId, assistantId: id },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    expect(
      model.streamStep.mock.calls.map(([request]) =>
        request.tools.map(({ name }) => name),
      ),
    ).toEqual([['lookup', 'task'], ['lookup', 'task']]);
    expect(output).not.toMatch(/private|lookup|tool-|step-/);
    expect(output.match(/"type":"start"/g)).toHaveLength(1);
    expect(output).toContain('"delta":"answer"');
    expect(output).toContain('"finishReason":"stop"');
    expect(generation.checkpoint).toHaveBeenCalledExactlyOnceWith('answer');
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'completed',
      'answer',
    );
  });

  it('keeps tool failures out of public errors and stored content', async () => {
    const { generation, model, execute, send } = setupWithTool();
    execute.mockRejectedValueOnce(new Error('private failure'));
    const output = await (await send()).text();
    expect(output).toContain('"errorText":"工具执行失败，请稍后重试或更换方式"');
    expect(output).not.toMatch(/private|lookup|tool-|step-|text-delta|finish/);
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(generation.checkpoint).not.toHaveBeenCalled();
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '');
  });

  it('stops a pending tool on disconnect without requesting another model step', async () => {
    const { generation, model, execute, send } = setupWithTool();
    execute.mockImplementationOnce(async (_, _identity, signal) => {
      await once(signal, 'abort');
      return null;
    });
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.read();
    const pending = reader.read();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await reader.cancel();
    await pending;
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', ''),
    );
    expect(execute.mock.calls[0][2].aborted).toBe(true);
    expect(generation.checkpoint).not.toHaveBeenCalled();
    expect(model.streamStep).toHaveBeenCalledOnce();
  });

  it('fails closed if the run ends after a delta without a terminal event', async () => {
    const { generation, agent, send } = setup();
    vi.spyOn(agent, 'run').mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'partial' } as const;
    });
    const output = await (await send()).text();
    expect(output).toContain('"type":"error"');
    expect(output).not.toContain('"type":"finish"');
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      'partial',
    );
  });

  it('never confirms business success when the graph write fails', async () => {
    const { saver, generation, send, model } = setup();
    vi.spyOn(saver, 'put').mockRejectedValueOnce(
      new Error('private storage failure'),
    );
    const output = await (await send()).text();
    expect(output).toContain('"type":"error"');
    expect(output).not.toMatch(/private|finish/);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '');
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('awaits each cumulative checkpoint and the terminal write before publishing success', async () => {
    const { generation, send } = setup();
    let checkpoint!: (result: boolean) => void;
    let finish!: (result: boolean) => void;
    generation.checkpoint.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          checkpoint = resolve;
        }),
    );
    generation.finish.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const reader = (await send())
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let output = '';
    const reading = (async () => {
      while (true) {
        const item = await reader.read();
        if (item.done) return;
        output += item.value;
      }
    })();
    await vi.waitFor(() =>
      expect(generation.checkpoint).toHaveBeenCalledExactlyOnceWith('第一段'),
    );
    expect(output).not.toContain('text-delta');
    expect(generation.finish).not.toHaveBeenCalled();
    checkpoint(true);
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        'completed',
        '第一段\n第二段',
      ),
    );
    expect(generation.checkpoint.mock.calls).toEqual([
      ['第一段'],
      ['第一段\n第二段'],
    ]);
    expect(output).not.toContain('finish');
    finish(true);
    await reading;
    expect(output).toContain('"type":"finish"');
    expect(output.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it.each(['timeout', 'upstream', 'unavailable', 'aborted'] as const)(
    'closes a partial response on %s',
    async (kind) => {
      const { generation, model, send } = setup();
      model.streamStep.mockImplementation(async function* () {
        yield { type: 'text-delta', delta: 'partial' } as const;
        throw new ModelError(kind);
      });
      const output = await (await send()).text();
      const aborted = kind === 'aborted';
      expect(output).toContain(aborted ? '"type":"abort"' : '"type":"error"');
      expect(output).not.toContain('"type":"finish"');
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        aborted ? 'stopped' : 'failed',
        'partial',
      );
    },
  );

  it.each([
    'checkpoint lost',
    'checkpoint threw',
    'finish lost',
    'finish threw',
    'model threw',
  ])('never reports success or leaks errors when %s', async (reason) => {
    const { generation, model, send } = setup();
    const error = new Error('sensitive value');
    switch (reason) {
      case 'checkpoint lost':
        generation.checkpoint.mockResolvedValueOnce(false);
        break;
      case 'checkpoint threw':
        generation.checkpoint.mockRejectedValueOnce(error);
        break;
      case 'finish lost':
        generation.finish.mockResolvedValueOnce(false);
        break;
      case 'finish threw':
        generation.finish.mockRejectedValueOnce(error);
        break;
      case 'model threw':
        model.streamStep.mockImplementation(() => {
          throw error;
        });
        break;
    }
    const output = await (await send()).text();
    expect(output).toContain('"type":"error"');
    expect(output).not.toMatch(/sensitive value|"type":"finish"/);
    if (reason.startsWith('checkpoint')) {
      expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
      expect(generation.checkpoint).toHaveBeenCalledOnce();
      expect(output).not.toContain('text-delta');
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        'failed',
        '第一段',
      );
    } else if (reason === 'model threw') {
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '');
    } else if (reason === 'finish threw') {
      expect(generation.finish.mock.calls).toEqual([
        ['completed', '第一段\n第二段'],
        ['failed', '第一段\n第二段'],
      ]);
    } else {
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        'completed',
        '第一段\n第二段',
      );
    }
  });

  it('honors cancellation during an in-flight checkpoint without racing its terminal write', async () => {
    const { generation, send, model } = setup();
    let release!: (result: boolean) => void;
    generation.checkpoint.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.read();
    const delta = reader.read();
    await vi.waitFor(() =>
      expect(generation.checkpoint).toHaveBeenCalledOnce(),
    );
    await reader.cancel();
    await delta;
    await vi.waitFor(() =>
      expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true),
    );
    expect(generation.finish).not.toHaveBeenCalled();
    release(true);
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        'stopped',
        '第一段',
      ),
    );
  });

  it('does not drain the model for a blocked reader and releases the reservation on timeout', async () => {
    vi.useFakeTimers();
    const { generation, model, send } = setup();
    const reader = (await send()).body!.getReader();
    await reader.read();
    await reader.read();
    // The SDK can hold one more frame while the downstream reader is paused.
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS + 1);
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(generation.checkpoint).toHaveBeenCalledExactlyOnceWith('第一段');
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      '第一段',
    );
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      '第一段',
    );
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      '"type":"error"',
    );
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
});
