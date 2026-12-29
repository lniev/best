import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { createAgent, tool as createTool } from 'langchain';
import { BoundChatModel } from '../../../../../src/modules/agent/model/bound-chat-model.js';
import type {
  ModelService,
  ModelStepEvent,
} from '../../../../../src/modules/agent/model/model.service.js';
import {
  createFrameworkSubagents,
  SUBAGENT_TASK,
} from '../../../../../src/modules/agent/runtime/framework-subagents.js';
import type { AgentIdentity } from '../../../../../src/modules/agent/runtime/tool-policy.js';
import { TurnBudget } from '../../../../../src/modules/agent/runtime/turn-budget.js';

const reference = {
  id: '00000000-0000-4000-8000-000000000001',
  modelKey: 'synthetic-model',
  providerId: 'synthetic',
  maxOutputTokens: 256,
};
const identity: AgentIdentity = {
  userId: 1,
  conversationId: 'conversation',
  assistantId: 'assistant',
};
const text = { type: 'text-delta', delta: 'REVIEW_OK 复核通过' } as const;
const stop = { type: 'finish', finishReason: 'stop' } as const;
const parentDone = { type: 'text-delta', delta: 'PARENT_DONE' } as const;
const tools = { type: 'finish', finishReason: 'tool-calls' } as const;

function stream(steps: ModelStepEvent[][]) {
  return vi
    .fn<ModelService['streamStep']>()
    .mockImplementation(async function* ({ signal }) {
      const events = steps.shift();
      if (!events) throw new Error('unexpected extra step');
      for (const event of events) {
        signal.throwIfAborted();
        yield event;
      }
    });
}

function fixture(parentSteps: ModelStepEvent[][]) {
  const child = stream([[text, stop]]);
  const parent = stream(parentSteps);
  const order: string[] = [];
  const finish = vi.fn(async (_result: { status: string }) => {
    order.push('finished');
  });
  const start = vi.fn(async () => ({
    id: 'activity-1',
    running: async () => {},
    finish,
  }));
  const refresh = vi.fn(async () => {});
  const signal = new AbortController().signal;
  const tool = createFrameworkSubagents({
    service: { streamStep: child },
    reference,
    identity,
    signal,
    refresh,
    budget: new TurnBudget(),
  });
  const parentTask = createTool(
    (args: Parameters<typeof tool.execute>[0]) =>
      tool
        .execute(
          args,
          identity,
          signal,
          () => {},
          async () => {
            order.push('running');
            return start();
          },
        )
        .then((x) => JSON.stringify(x)),
    {
      name: tool.name,
      schema: tool.inputSchema,
      description: tool.description,
    },
  );
  const parentModel = new BoundChatModel(
    { streamStep: parent },
    reference,
    [tool],
    signal,
  );
  const graph = createAgent({
    model: parentModel,
    tools: [parentTask],
    checkpointer: false,
  });
  return { child, parent, start, finish, refresh, tool, graph, order, signal };
}

describe('framework subagents', () => {
  it('isolates the parent message stream from subagent text', async () => {
    const f = fixture([
      [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: SUBAGENT_TASK,
          input: { description: '核对一条状态', subagent_type: 'reviewer' },
        },
        tools,
      ],
      [parentDone, stop],
    ]);
    let text = '';
    const streamed = await f.graph.stream(
      { messages: [new HumanMessage('parent-only')] },
      { signal: f.signal, streamMode: 'messages', callbacks: [] },
    );
    for await (const [chunk, metadata] of streamed) {
      if (
        AIMessageChunk.isInstance(chunk) &&
        typeof chunk.content === 'string' &&
        metadata.langgraph_node === 'model_request'
      ) {
        text += chunk.content;
      }
    }
    expect(text).toBe('PARENT_DONE');
    expect(text).not.toContain('REVIEW_OK');
  });

  it('runs the native task tool in a real graph and normalizes the result', async () => {
    const f = fixture([
      [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: SUBAGENT_TASK,
          input: { description: '核对一条状态', subagent_type: 'reviewer' },
        },
        tools,
      ],
      [parentDone, stop],
    ]);
    const result = await f.graph.invoke(
      { messages: [new HumanMessage('parent-only')] },
      { signal: f.signal },
    );
    expect(f.child).toHaveBeenCalledTimes(1);
    const childStep = f.child.mock.calls[0][0];
    expect(childStep.tools).toEqual([]);
    expect(JSON.stringify(childStep.messages)).not.toContain('parent-only');
    expect(JSON.stringify(childStep.messages)).toContain('核对一条状态');
    expect(JSON.stringify(f.parent.mock.calls[1][0].messages)).toContain(
      'parent-only',
    );
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.order).toEqual(['running', 'finished']);
    expect(f.refresh).toHaveBeenCalled();
    expect(f.finish).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', result: text.delta }),
    );
    expect(f.tool.authorize(identity)).toBe(true);
    expect(f.tool.authorize({ ...identity, userId: 2 })).toBe(false);
    expect(JSON.stringify(f.parent.mock.calls[1][0].messages)).toContain(
      'REVIEW_OK 复核通过',
    );
    expect(result.messages.at(-1)?.content).toBe('PARENT_DONE');
  });

  it('denies bad identity, arbitrary input, missing start and abort without a model call', async () => {
    const service = { streamStep: vi.fn<ModelService['streamStep']>() };
    const start = vi.fn(async () => ({
      id: 'a',
      running: async () => {},
      finish: vi.fn(async () => {}),
    }));
    const make = (signal: AbortSignal) =>
      createFrameworkSubagents({
        service,
        reference,
        identity,
        signal,
        refresh: async () => {},
        budget: new TurnBudget(),
      });
    const run = (
      input: Record<string, unknown>,
      who = identity,
      withStart = true,
      signal = new AbortController().signal,
    ) =>
      make(signal).execute(
        input,
        who,
        new AbortController().signal,
        () => {},
        withStart ? start : undefined,
      );
    await expect(
      run(
        { description: '核对', subagent_type: 'analyst' },
        { ...identity, userId: 2 },
      ),
    ).rejects.toThrow();
    const badInputs: Record<string, unknown>[] = [
      { description: '核对', subagent_type: '__proto__' },
      { description: '核对', subagent_type: 'reviewer', extra: true },
      {},
    ];
    for (const input of badInputs) {
      await expect(run(input)).rejects.toThrow();
    }
    await expect(
      run({ description: '核对', subagent_type: 'analyst' }, identity, false),
    ).rejects.toThrow();
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      run(
        { description: '核对', subagent_type: 'analyst' },
        identity,
        true,
        aborted.signal,
      ),
    ).rejects.toThrow();
    expect(service.streamStep).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('reports failure without leaking the upstream error', async () => {
    const f = fixture([
      [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: SUBAGENT_TASK,
          input: { description: '核对', subagent_type: 'reviewer' },
        },
        tools,
      ],
      [parentDone, stop],
    ]);
    f.child.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'incomplete' } as const;
      throw new Error('RAW_UPSTREAM_SECRET');
    });
    const result = await f.graph.invoke(
      { messages: [new HumanMessage('parent-only')] },
      { signal: f.signal },
    );
    const parentSecond = JSON.stringify(f.parent.mock.calls[1][0].messages);
    expect(parentSecond).toContain('subagent_failed');
    expect(parentSecond).not.toContain('RAW_UPSTREAM_SECRET');
    expect(f.finish).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
    expect(result.messages.at(-1)?.content).toBe('PARENT_DONE');
  });
});
