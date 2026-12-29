import { z } from 'zod';
import {
  createFrameworkTodos,
  WRITE_TODOS,
} from '../../../../../src/modules/agent/runtime/framework-todos.js';
import {
  type AgentTool,
  ToolPolicy,
} from '../../../../../src/modules/agent/runtime/tool-policy.js';
import {
  MAX_INPUT_BYTES,
  MAX_TOOL_BYTES,
  TurnBudget,
} from '../../../../../src/modules/agent/runtime/turn-budget.js';

const identity = { userId: 1, conversationId: 'chat', assistantId: 'answer' };

function setup() {
  const execute = vi.fn<AgentTool['execute']>().mockResolvedValue(false);
  const tool: AgentTool = {
    name: 'check',
    description: 'Check a value',
    inputSchema: z.object({
      filter: z.object({ id: z.coerce.number(), limit: z.number().default(1) }),
    }),
    enabled: true,
    readOnly: true,
    authorize: ({ userId }) => userId === identity.userId,
    execute,
  };
  const call = {
    type: 'tool_call' as const,
    id: 'check-1',
    name: tool.name,
    args: { filter: { id: 5, limit: 1 } },
  };
  return { call, execute, tool, policy: new ToolPolicy([tool], identity) };
}

describe('ToolPolicy', () => {
  it('only admits the native todoListMiddleware tool and charges its Command exactly once', async () => {
    const native = createFrameworkTodos();
    const policy = new ToolPolicy(
      [],
      identity,
      undefined,
      undefined,
      undefined,
      native,
    );
    const call = {
      type: 'tool_call' as const,
      name: WRITE_TODOS,
      id: 'list-1',
      args: { todos: [{ content: '复核日报', status: 'pending' as const }] },
    };
    expect(policy.bindings(new AbortController().signal)).toEqual([]);
    expect(policy.declarations).toEqual([native.declaration]);
    expect(policy.acceptsBindings([native.tool], [])).toBe(true);
    expect(policy.acceptsBindings([createFrameworkTodos().tool], [])).toBe(
      false,
    );
    expect(policy.acceptsBindings([], [])).toBe(false);
    expect(() => new ToolPolicy([], identity).prepare(call)).toThrow(
      'tool-denied',
    );
    expect(
      () => new ToolPolicy([{ ...setup().tool, name: WRITE_TODOS }], identity),
    ).toThrow('tool-denied');
    expect(() => policy.beforeNativeCall(call)).toThrow('tool-denied');
    policy.prepare(call);
    expect(() =>
      policy.prepare({ ...call, id: 'list-2', args: { todos: [] } }),
    ).toThrow('tool-duplicate');
    policy.beforeNativeCall(call);
    const command = await native.tool.invoke(call);
    policy.afterNativeCall(call, command);
    const result = 'Updated todo list to ' + JSON.stringify(call.args.todos);
    expect(command).toMatchObject({
      update: { todos: call.args.todos, messages: [{ content: result }] },
    });
    expect(policy.validTodoCall(call, result)).toBe(true);
    expect(policy.validTodoCall(call, 'forged')).toBe(false);
    expect(policy.budget.usage.bytes).toBeGreaterThan(
      Buffer.byteLength(JSON.stringify(call.args)),
    );
    expect(() => policy.beforeNativeCall(call)).toThrow('tool-duplicate');
  });

  it('rejects altered, sensitive or nonstandard framework TODO items before execution', () => {
    const native = createFrameworkTodos();
    for (const item of [
      { content: 'a', status: 'blocked' },
      { content: 'a', status: 'pending', hidden: true },
      { content: 'token=secret', status: 'pending' },
      { content: '  ', status: 'completed' },
    ]) {
      const policy = new ToolPolicy(
        [],
        identity,
        undefined,
        undefined,
        undefined,
        native,
      );
      expect(() =>
        policy.prepare({
          id: 'todo',
          name: WRITE_TODOS,
          args: { todos: [item] },
        }),
      ).toThrow('tool-invalid');
    }
  });
  it('rejects ambiguous and reserved names before declaring any tools', () => {
    const { tool } = setup();
    expect(() => new ToolPolicy([tool, tool], identity)).toThrow(
      'tool-invalid',
    );
    for (const name of ['bad name', 'constructor', '__proto__', '']) {
      expect(() => new ToolPolicy([{ ...tool, name }], identity)).toThrow(
        'tool-invalid',
      );
    }
  });

  it.each([{ id: 5 }, { id: '5', limit: 1 }, { id: 5, limit: 1, extra: true }])(
    'does not execute a schema-modified nested argument %j',
    (filter) => {
      const { call, policy, execute } = setup();
      expect(() => policy.prepare({ ...call, args: { filter } })).toThrow(
        'tool-invalid',
      );
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('only consumes the original validated call once and keeps its arguments intact', async () => {
    const { call, policy, execute } = setup();
    const signal = new AbortController().signal;
    policy.prepare(call);
    const [binding] = policy.bindings(signal);
    await expect(binding.invoke({ ...call, id: 'another' })).rejects.toThrow(
      'tool-duplicate',
    );
    execute.mockImplementation(async (args) => {
      args.filter = null;
      return false;
    });
    await expect(binding.invoke(call)).resolves.toMatchObject({
      content: 'false',
      tool_call_id: call.id,
    });
    expect(call.args.filter.id).toBe(5);
    await expect(binding.invoke(call)).rejects.toThrow('tool-duplicate');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('only admits the native task subagent through its dedicated constructor argument', () => {
    const { tool } = setup();
    const task: AgentTool = {
      ...tool,
      name: 'task',
      inputSchema: z.strictObject({ description: z.string() }),
      enabled: true,
      readOnly: true,
      reportsActivity: true,
    };
    // A plain static tool cannot impersonate the subagent tool.
    expect(() => new ToolPolicy([{ ...tool, name: 'task' }], identity)).toThrow(
      'tool-denied',
    );
    // The subagent tool is not offered when disabled or unauthorized.
    expect(
      () =>
        new ToolPolicy([], identity, undefined, undefined, undefined, undefined, {
          ...task,
          enabled: false,
        }),
    ).toThrow('tool-denied');
    expect(
      () =>
        new ToolPolicy([], identity, undefined, undefined, undefined, undefined, {
          ...task,
          authorize: () => false,
        }),
    ).toThrow('tool-denied');
    expect(new ToolPolicy([], identity).declarations).toEqual([]);
    expect(
      () =>
        new ToolPolicy(
          [],
          identity,
          undefined,
          undefined,
          undefined,
          undefined,
          { ...task, readOnly: false },
        ),
    ).toThrow('tool-denied');

    const policy = new ToolPolicy(
      [],
      identity,
      undefined,
      undefined,
      undefined,
      undefined,
      task,
    );
    const call = {
      type: 'tool_call' as const,
      name: 'task',
      id: 'task-1',
      args: { description: '调研' },
    };
    expect(policy.declarations.map((entry) => entry.name)).toEqual(['task']);
    expect(policy.parallelKey('task', 'task-1')).toBeDefined();
    expect(policy.parallelKey('task', 'task-2')).not.toBe(
      policy.parallelKey('task', 'task-1'),
    );
    policy.prepare(call);
    expect(() => policy.prepare(call)).toThrow('tool-duplicate');
    expect(() =>
      policy.prepare({ ...call, id: 'task-2', args: { ...call.args } }),
    ).toThrow('tool-duplicate');
    policy.prepare({ ...call, id: 'task-3', args: { description: '评审' } });
  });

  it('keeps the task subagent subject to budget and authorization', () => {
    const { tool } = setup();
    let allowed = true;
    const task: AgentTool = {
      ...tool,
      name: 'task',
      inputSchema: z.strictObject({ description: z.string() }),
      enabled: true,
      readOnly: true,
      reportsActivity: true,
      authorize: () => allowed,
    };
    const policy = new ToolPolicy(
      [],
      identity,
      undefined,
      undefined,
      undefined,
      undefined,
      task,
    );
    const call = {
      type: 'tool_call' as const,
      name: 'task',
      id: 'task-1',
      args: { description: '调研' },
    };
    const huge = { description: 'x'.repeat(MAX_INPUT_BYTES) };
    expect(() =>
      policy.prepare({ ...call, id: 'task-huge', args: huge }),
    ).toThrow('tool-limit');
    policy.prepare(call);
    allowed = false;
    expect(() =>
      policy.prepare({ ...call, id: 'task-2', args: { description: '评审' } }),
    ).toThrow('tool-denied');
    allowed = true;
    const budget = new TurnBudget();
    // Exhaust the per-turn byte budget with a single allowed charge.
    expect(budget.charge(MAX_TOOL_BYTES)).toBe(true);
    const exhausted = new ToolPolicy(
      [],
      identity,
      budget,
      undefined,
      undefined,
      undefined,
      task,
    );
    expect(() => exhausted.prepare(call)).toThrow('tool-limit');
  });
});
