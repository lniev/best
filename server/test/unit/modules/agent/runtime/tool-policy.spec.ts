import { z } from 'zod';
import {
  type AgentTool,
  ToolPolicy,
} from '../../../../../src/modules/agent/runtime/tool-policy.js';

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
});
