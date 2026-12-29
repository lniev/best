import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { vi } from 'vitest';
import { z } from 'zod';
import type {
  ModelService,
  ModelStepEvent,
} from '../../../../../src/modules/agent/model/model.service.js';
import {
  DeepAgentService,
  type AgentInput,
  type AgentHistory,
  type AgentSkills,
  type AgentEvent,
} from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import {
  ReadToolRegistry,
  type ReadProvider,
} from '../../../../../src/modules/agent/tool/read-gateway.js';
import { checkpoints } from './checkpoints.js';

// Synthetic values only. No provider or sample definition is installed by the app.
export const id = 'test.read@1';
export const alias = 'skill_tool_test_read_v1';
export const path = 'references/one.md';
export const ref = { id: randomUUID(), version: 3 };
export const readSkill = call(
  'read_skill',
  { file_path: '/skills/1/SKILL.md' },
  's1',
);
export function call(
  toolName: string,
  input: unknown,
  toolCallId = 'q1',
): ModelStepEvent[] {
  return [
    { type: 'tool-call', toolCallId, toolName, input },
    { type: 'finish', finishReason: 'tool-calls' },
  ];
}
export function readFile(resource = path, callId = 'r1') {
  return call('read_skill_resource', { path: resource }, callId);
}
export function answer(delta = 'done'): ModelStepEvent[] {
  return [
    { type: 'text-delta', delta },
    { type: 'finish', finishReason: 'stop' },
  ];
}

export function fixture(...steps: ModelStepEvent[][]) {
  const owner = 17;
  const grant = Object.freeze({ opaque: 'synthetic-authorization' });
  const bindingKey = 'synthetic-private-binding';
  const inspect = vi.fn<ReadProvider['inspect']>(async (userId) =>
    userId === owner ? 'available' : 'hidden',
  );
  const check = vi.fn<ReadProvider['check']>(async (scope) =>
    scope.identity.userId === owner && scope.skill.version === ref.version
      ? { ok: true, grant, bindingKey }
      : { ok: false, reason: 'denied' },
  );
  const query = vi.fn<ReadProvider['query']>(async (_, args) =>
    args.sample === 'adjust'
      ? { ok: false, reason: 'invalid' }
      : { ok: true, data: { synthetic: 'restricted-marker' } },
  );
  const provider: ReadProvider = {
    id,
    alias,
    effect: 'read',
    name: 'Synthetic',
    description: 'Read a test value.',
    input: z.strictObject({ sample: z.enum(['adjust', 'valid']) }),
    output: z.strictObject({ synthetic: z.string() }),
    inspect,
    check,
    query,
  };
  const candidate = { ...ref, name: 'Guide', description: 'Test summary' };
  const load = vi
    .fn<AgentSkills['load']>()
    .mockResolvedValue({ ...candidate, instructions: 'private-instructions' });
  const onUse = vi.fn<AgentSkills['onUse']>().mockResolvedValue(undefined);
  const activation = {
    ...ref,
    requires: [id],
    optional: [] as string[],
    referencePaths: [path],
  };
  const getActivated = vi
    .fn<NonNullable<AgentSkills['getActivated']>>()
    .mockResolvedValue(activation);
  const readResource = vi.fn<NonNullable<AgentSkills['readResource']>>(
    async (_, path) => ({ path, content: 'private-resource' }),
  );
  const canUseTool = vi
    .fn<NonNullable<AgentSkills['canUseTool']>>()
    .mockResolvedValue(true);
  const callbacks = { load, onUse, getActivated, readResource, canUseTool };
  const fixed: AgentSkills = { mode: 'fixed', skill: ref, ...callbacks };
  const auto: AgentSkills = {
    mode: 'auto',
    candidates: [candidate],
    ...callbacks,
  };
  const recordCall = vi
    .fn<AgentHistory['recordCall']>()
    .mockResolvedValue(undefined);
  const restore = vi.fn<AgentHistory['restore']>().mockResolvedValue([]);
  const refresh = vi.fn<AgentHistory['refresh']>().mockResolvedValue(undefined);
  const controller = new AbortController();
  const input: AgentInput = {
    userId: owner,
    conversationId: randomUUID(),
    assistantId: randomUUID(),
    previousAssistantId: null,
    signal: controller.signal,
    question: 'first question',
    reference: {
      id: randomUUID(),
      providerId: 'synthetic',
      modelKey: 'fake',
      maxOutputTokens: 256,
    },
    skills: fixed,
    history: { recordCall, restore, refresh },
    loadHistory: vi.fn(async () => {
      throw Error('Unexpected raw history fallback');
    }),
  };
  const saver = new MemorySaver();
  const streamStep = vi
    .fn<ModelService['streamStep']>()
    .mockImplementation(async function* () {
      yield* steps.shift() ?? [];
    });
  const registry = new ReadToolRegistry([provider]);
  const run = async (changes: Partial<AgentInput> = {}, tools = registry) => {
    const agent = new DeepAgentService(
      { streamStep },
      [],
      checkpoints(saver),
      tools,
    );
    const events: AgentEvent[] = [];
    for await (const event of agent.run({ ...input, ...changes }))
      events.push(event);
    return events;
  };
  const names = () =>
    streamStep.mock.calls.map(([request]) =>
      request.tools.map((tool) => tool.name),
    );
  const messages = (index: number) =>
    JSON.stringify(streamStep.mock.calls[index][0].messages);
  const saved = async () => {
    const entries = [];
    for await (const entry of saver.list({})) entries.push(entry);
    if (!entries.length) throw Error('Missing test checkpoints');
    return JSON.stringify(entries);
  };
  const next = (
    previousAssistantId = input.assistantId,
  ): Partial<AgentInput> => ({
    assistantId: randomUUID(),
    previousAssistantId,
    skills: undefined,
    question: 'follow up',
  });
  return {
    provider,
    registry,
    grant,
    bindingKey,
    inspect,
    check,
    query,
    input,
    auto,
    activation,
    controller,
    recordCall,
    restore,
    refresh,
    run,
    streamStep,
    names,
    messages,
    saved,
    next,
    ...callbacks,
  };
}
