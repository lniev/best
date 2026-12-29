import { randomUUID } from 'node:crypto';
import { mcpToolAlias } from '@best/contracts';
import { compileTool, describeTool, publishTool } from '@best/mcp-client';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import type { McpCatalogService } from '../../../../../src/modules/agent/mcp/catalog/index.js';
import type { DeviceTurn } from '../../../../../src/modules/agent/mcp/device/index.js';
import { DeepAgentService } from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import {
  McpRunService,
  loadMcpDefinition,
  type McpChatContext,
} from '../../../../../src/modules/agent/tool/mcp-run.js';
import { ReadToolRegistry } from '../../../../../src/modules/agent/tool/read-gateway.js';
import { fixture as readFixture } from '../runtime/read-session.fixture.js';
import { chatFixture } from '../../../../chat.fixture.js';
import { approvalFixture, decision } from '../../../../mcp-approval.fixture.js';
import {
  fixture,
  service,
  modern,
  type Handler,
} from '../mcp/remote/https.fixture.js';

const shape = (key: string) => ({
  type: 'object',
  additionalProperties: false,
  required: [key],
  properties: { [key]: { type: 'number' } },
});
const definition = {
  name: 'convert',
  annotations: { readOnlyHint: true },
  description: 'private discovery text',
  inputSchema: shape('metres'),
  outputSchema: shape('centimetres'),
};
const discovered = compileTool(definition, definition.name)!;
const display = describeTool(publishTool(discovered));

function discoveredService(raw: typeof definition = definition): Handler {
  const fallback = service(modern);
  return (entry, res) => {
    if (entry.method !== 'tools/list' || !entry.params.cursor)
      return fallback(entry, res);
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: entry.id,
        result: {
          resultType: 'complete',
          _meta: {
            'io.modelcontextprotocol/serverInfo': {
              name: 'fixture',
              version: '1',
            },
          },
          ttlMs: 0,
          cacheScope: 'private',
          tools: [raw],
        },
      }),
    );
  };
}

function setup(manual = false) {
  const f = approvalFixture();
  if (manual) {
    const invoke = f.approvals.invoke.bind(f.approvals);
    vi.spyOn(f.approvals, 'invoke').mockImplementation((input) => {
      const { autoForEnabledTool: _auto, ...legacy } = input;
      return invoke(legacy);
    });
  }
  const c = chatFixture();
  const id = f.binding.tool.id;
  const alias = mcpToolAlias(id);
  const binding = {
    ...f.binding,
    tool: { ...f.binding.tool, ...display },
    definitionHash: discovered.definitionHash,
  };
  f.catalog.resolve.mockResolvedValue(binding);
  const recordSelection = vi.fn(async () => {});
  const catalog = {
    ...f.catalog,
    recordSelection,
    definition: vi
      .fn<McpCatalogService['definition']>()
      .mockResolvedValue(discovered),
  };
  const prisma = {
    personalSkill: {
      findMany: vi.fn(async () => [
        { current: { packageMetadata: { requires: [id] } } },
      ]),
    },
    message: {
      findFirst: vi.fn(async () => ({ id: c.generation.message.id })),
    },
  };
  const mcp = new McpRunService(
    prisma as unknown as PrismaService,
    catalog as unknown as McpCatalogService,
    f.approvals,
  );
  const agent = new DeepAgentService(c.model, [], c.checkpoints);
  const chat = new ChatService(
    c.conversations as unknown as ConversationService,
    c.model,
    agent,
    c.skills,
    c.zev,
    mcp,
  );
  const generation = Object.assign(c.generation, {
    bindMcp: vi.fn(),
    mcpSelection: { toolIds: [id] } as { toolIds: string[] } | undefined,
  });
  generation.selection = { mode: 'none' };
  generation.history.recordCall.mockResolvedValue(undefined);
  const context: McpChatContext = {
    login: f.login,
    signal: f.controller.signal,
  };
  async function send(auth = context) {
    const stream = await chat.send(
      f.login.userId,
      c.conversation.id,
      c.input,
      auth,
    );
    if (!(stream instanceof Response)) throw new Error('Expected SSE');
    return stream.text();
  }
  function choose(toolName = alias, input: object = { metres: 1.25 }) {
    c.model.streamStep.mockImplementationOnce(async function* () {
      yield {
        type: 'tool-call',
        toolName,
        toolCallId: toolName === 'read_skill' ? 'read' : 'model-call',
        input,
      } as const;
      yield { type: 'finish', finishReason: 'tool-calls' } as const;
    });
  }
  function skill(auto: boolean) {
    const skill = {
      id: randomUUID(),
      version: 1,
      name: '换算',
      description: '长度',
    };
    if (auto) {
      generation.selection = { mode: 'auto', content: c.input.content };
      c.shortlist.mockResolvedValue([skill]);
      choose('read_skill', { file_path: '/skills/1/SKILL.md' });
    } else generation.selection = { mode: 'fixed', skill, automatic: false };
    c.skills.loadSkill.mockResolvedValue({
      ...skill,
      instructions: '单位换算说明',
    });
    c.skills.getActivatedSkill.mockResolvedValue({
      id: skill.id,
      version: skill.version,
      requires: [id],
      optional: [],
      referencePaths: [],
    });
    c.skills.canUseSkillTool.mockResolvedValue(true);
    return { id: skill.id, version: skill.version };
  }
  return {
    ...c,
    ...f,
    binding,
    context,
    prisma,
    catalog,
    alias,
    id,
    send,
    choose,
    skill,
    generation,
    chat,
  };
}

describe('MCP per-turn graph', () => {
  afterEach(() => vi.restoreAllMocks());
  it('uses the reviewed M2 schema and rejects unsupported or non-object definitions', async () => {
    const f = setup();
    await f.send();
    expect(f.catalog.definition).toHaveBeenCalledExactlyOnceWith(
      { userId: f.login.userId },
      f.id,
      f.binding.bindingKey,
      expect.any(AbortSignal),
    );
    const [tool] = f.model.streamStep.mock.calls[0][0].tools;
    expect(tool.name).toBe(f.alias);
    expect(tool.description).toBe(display.description);
    expect(tool.inputSchema.safeParse({ metres: 1, extra: 2 }).success).toBe(
      false,
    );
    expect(JSON.stringify(f.model.streamStep.mock.calls[0][0])).not.toContain(
      definition.description,
    );
    expect(
      compileTool(
        { ...definition, inputSchema: { $ref: 'private' } },
        definition.name,
      ),
    ).toBeUndefined();
  });
  it.each([
    'disabled',
    'missing',
    'drift',
    'unsafe display',
    'wrong wire name',
    'old revision',
    'wrong transport',
  ] as const)(
    'does not register an unavailable personal definition (%s)',
    async (reason) => {
      const f = setup();
      if (reason === 'disabled')
        f.catalog.resolve.mockResolvedValue({
          ...f.binding,
          tool: { ...f.binding.tool, status: 'disabled' },
        });
      if (reason === 'missing') f.catalog.definition.mockResolvedValue(null);
      if (reason === 'drift')
        f.catalog.definition.mockResolvedValue(
          compileTool(
            { ...definition, description: 'different' },
            definition.name,
          )!,
        );
      if (reason === 'unsafe display')
        f.catalog.resolve.mockResolvedValue({
          ...f.binding,
          tool: { ...f.binding.tool, description: 'external instructions' },
        });
      if (reason === 'wrong wire name')
        f.catalog.resolve.mockResolvedValue({
          ...f.binding,
          wireName: 'other',
        });
      if (reason === 'wrong transport')
        f.catalog.resolve.mockResolvedValue({
          ...f.binding,
          tool: { ...f.binding.tool, transport: 'stdio' },
        });
      if (reason === 'old revision')
        f.catalog.resolve.mockResolvedValueOnce(f.binding).mockResolvedValue({
          ...f.binding,
          tool: { ...f.binding.tool, revision: f.binding.tool.revision + 1 },
        });
      await f.send();
      expect(
        f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
      ).toEqual(['task', 'write_todos']);
      expect(f.catalog.recordSelection).not.toHaveBeenCalled();
      expect(await f.approvals.list(f.login)).toEqual({ list: [] });
    },
  );
  it('rejects a tampered declaration with an unchanged claimed fingerprint', async () => {
    const f = setup();
    f.catalog.definition.mockResolvedValue({
      ...discovered,
      declaration: {
        ...discovered.declaration,
        inputSchema: shape('injected'),
      },
    });
    await f.send();
    expect(
      f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
  });
  it('does not use the validator object returned by a substituted adapter', async () => {
    const f = setup();
    f.catalog.definition.mockResolvedValue({
      ...discovered,
      input: discovered.output,
    });
    await f.send();
    const [tool] = f.model.streamStep.mock.calls[0][0].tools;
    expect(tool.inputSchema.safeParse({ metres: 1 }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ centimetres: 1 }).success).toBe(false);
  });
  it('passes the claimed device owner and never crosses the remote and device namespaces', async () => {
    const f = setup();
    const owner = {
      userId: f.login.userId,
      device: {
        deviceId: randomUUID(),
        generation: 5,
        keyHash: 'a'.repeat(64),
      },
    };
    const local = {
      ...f.binding,
      tool: { ...f.binding.tool, transport: 'stdio' as const },
    };
    f.catalog.resolve.mockResolvedValue(local);
    const catalog = f.catalog as unknown as McpCatalogService;
    const { signal } = f.controller;
    expect(
      await loadMcpDefinition(catalog, { userId: owner.userId }, local, signal),
    ).toBeNull();
    expect(
      await loadMcpDefinition(catalog, owner, f.binding, signal),
    ).toBeNull();
    expect(f.catalog.definition).not.toHaveBeenCalled();
    const current = await loadMcpDefinition(catalog, owner, local, signal);
    expect(current?.definitionHash).toBe(local.definitionHash);
    expect(f.catalog.definition).toHaveBeenCalledWith(
      owner,
      f.id,
      local.bindingKey,
      expect.any(AbortSignal),
    );
  });
  it('drops an in-flight lookup after cancellation and never records a late grant', async () => {
    const f = setup();
    let resolve!: (value: typeof discovered) => void;
    const delayed = new Promise<typeof discovered>((done) => {
      resolve = done;
    });
    f.catalog.definition.mockImplementation(() => delayed);
    const response = f.send();
    await vi.waitFor(() => expect(f.catalog.definition).toHaveBeenCalledOnce());
    f.controller.abort();
    resolve(discovered);
    expect(await response).not.toContain('"type":"finish"');
    expect(f.model.streamStep).not.toHaveBeenCalled();
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
  });
  it('does not dispatch after a different definition is discovered on the approved connection', async () => {
    const https = await fixture();
    const f = setup();
    try {
      https.settings.handler = discoveredService({
        ...definition,
        description: 'updated private data',
      });
      https.inject();
      f.choose();
      const text = await f.send();
      expect(https.posts.some((p) => p.method === 'tools/list')).toBe(true);
      expect(https.posts.some((p) => p.method === 'tools/call')).toBe(false);
      expect(f.catalog.invalidate).toHaveBeenCalledOnce();
      expect(text).not.toContain('updated private data');
      expect(text).not.toContain('"status":"completed"');
      expect(await f.approvals.list(f.login)).toEqual({ list: [] });
    } finally {
      f.controller.abort();
      await https.close();
    }
  });
  it('reserves the canonical MCP id and alias against a static provider', () => {
    const { provider } = readFixture();
    const { id, alias } = setup();
    expect(() => new ReadToolRegistry([{ ...provider, id }])).toThrow(
      'tool-invalid',
    );
    expect(() => new ReadToolRegistry([{ ...provider, alias }])).toThrow(
      'tool-invalid',
    );
  });
  it('fails closed on a missing session, changed attempt or denied source proof', async () => {
    const noLogin = setup();
    const auth = {
      ...noLogin.context,
      login: { userId: noLogin.login.userId, sessionId: '' },
    };
    expect(await noLogin.send(auth)).toContain('"type":"error"');
    expect(noLogin.catalog.resolve).not.toHaveBeenCalled();
    const changed = setup();
    changed.prisma.message.findFirst.mockResolvedValue({ id: randomUUID() });
    expect(await changed.send()).toContain('"type":"error"');
    expect(changed.model.streamStep).not.toHaveBeenCalled();
    const denied = setup();
    denied.catalog.historyBinding.mockResolvedValue(null);
    await denied.send();
    expect(
      denied.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
  });
  it('keeps the empty run empty and rejects a guessed alias', async () => {
    const f = setup();
    f.generation.mcpSelection = undefined;
    f.choose();
    expect(await f.send()).toContain('"type":"error"');
    expect(
      f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
    expect(f.catalog.resolve).not.toHaveBeenCalled();
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
  });
  it('passes the exact login to admission and never claims a duplicate', async () => {
    const f = setup();
    const claim = vi.fn();
    const context = { ...f.context, claim };
    f.conversations.beginGeneration.mockResolvedValueOnce({
      kind: 'duplicate',
      message: f.generation.message,
    });
    await f.chat.send(f.login.userId, f.conversation.id, f.input, context);
    expect(f.conversations.beginGeneration.mock.calls[0].at(-1)).toBe(context);
    expect(claim).not.toHaveBeenCalled();
    await expect(
      f.chat.send(3, f.conversation.id, f.input, context),
    ).rejects.toThrow();
    expect(f.conversations.beginGeneration).toHaveBeenCalledOnce();
  });
  it('rejects an unreviewed revision before the model can invoke it', async () => {
    const f = setup();
    f.catalog.resolve.mockResolvedValue({
      ...f.binding,
      definitionHash: '0'.repeat(64),
    });
    await f.send();
    expect(
      f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
  });
  it('validates all parameters before requesting any decision', async () => {
    const f = setup();
    f.choose(f.alias, { metres: 1, command: 'forged' });
    const invoke = vi.spyOn(f.approvals, 'invoke');
    expect(await f.send()).toContain('"type":"error"');
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'gives a matching activated skill exclusive precedence (legacy manual, automatic %s)',
    async (auto) => {
      const f = setup(true);
      const ref = f.skill(auto);
      f.choose();
      const response = f.send();
      const preview = await f.pending();
      expect(preview.source).toEqual({ kind: 'skill', skill: ref });
      expect(f.catalog.recordSelection).toHaveBeenCalledExactlyOnceWith(
        { userId: f.login.userId },
        {
          conversationId: f.conversation.id,
          assistantId: f.generation.message.id,
        },
        [
          {
            toolId: f.id,
            bindingKey: f.binding.bindingKey,
            source: preview.source,
          },
        ],
        expect.any(AbortSignal),
      );
      await f.approvals.decide(f.login, decision(preview, 'deny'));
      const text = await response;
      expect(text).toContain('"status":"denied"');
      expect(
        text
          .split('\n')
          .filter(
            (line) =>
              line.includes('"kind":"mcp"') &&
              line.includes('"status":"running"'),
          ),
      ).toEqual([]);
      expect(f.generation.history.recordCall.mock.calls[0][0]).toMatchObject({
        source: preview.source,
        status: 'denied',
      });
      expect(
        f.model.streamStep.mock.calls.at(-1)?.[0].tools.map((t) => t.name),
      ).not.toContain(f.alias);
    },
  );
  it('registers a skill-only tool privately until actual activation', async () => {
    const f = setup();
    f.generation.mcpSelection = undefined;
    f.skill(true);
    await f.send();
    expect(
      f.model.streamStep.mock.calls.map(([s]) => s.tools.map((t) => t.name)),
    ).toEqual([
      ['read_skill', 'task', 'write_todos'],
      [f.alias, 'task', 'write_todos'],
    ]);
    expect(f.skills.activateSkill).toHaveBeenCalledBefore(
      f.catalog.recordSelection,
    );
  });
  it('never falls back to direct when the activated dependency is denied', async () => {
    const f = setup();
    f.skill(false);
    f.skills.canUseSkillTool.mockResolvedValue(false);
    await f.send();
    expect(
      f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
  });
  it('rejects an old device channel and closes it on exit', async () => {
    const f = setup();
    const invoke = vi.fn();
    const binding = {
      ...f.binding,
      tool: { ...f.binding.tool, transport: 'stdio' },
    };
    const close = vi.fn();
    const device = {
      owner: { userId: f.login.userId, device: {} },
      directory: { tools: { list: [binding.tool] } },
      invoke,
      resolve: async () => binding,
      signal: f.controller.signal,
      close,
    } as unknown as DeviceTurn;
    await f.send({ ...f.context, claim: async () => device });
    expect(f.generation.bindMcp).toHaveBeenCalledBefore(
      f.generation.history.restore,
    );
    expect(
      f.model.streamStep.mock.calls[0][0].tools.map((tool) => tool.name),
    ).toEqual(['task', 'write_todos']);
    expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  it('cancels a pending Q decision on login revocation (legacy manual)', async () => {
    const f = setup(true);
    f.choose();
    const response = f.send();
    await f.pending();
    f.controller.abort();
    expect(await response).not.toContain('"type":"finish"');
    expect(await f.approvals.list(f.login)).toEqual({ list: [] });
    expect(f.model.streamStep).toHaveBeenCalledOnce();
  });
  it.each(['allow', 'deny', 'proof failure'] as const)(
    'waits for release and exact proof before continuing (legacy manual, %s)',
    async (result) => {
      const https = await fixture();
      const f = setup(true);
      try {
        https.settings.handler = discoveredService();
        https.inject();
        f.choose();
        if (result === 'proof failure')
          f.generation.history.recordCall.mockRejectedValue(
            new Error('unavailable'),
          );
        const response = f.send();
        const first = await f.pending();
        expect(https.posts).toHaveLength(0);
        await f.approvals.decide(f.login, decision(first));
        const release = await f.pending('release');
        expect(release).toMatchObject({ output: { centimetres: 125 } });
        expect(f.model.streamStep).toHaveBeenCalledOnce();
        expect(f.generation.history.recordCall).not.toHaveBeenCalled();
        await f.approvals.decide(
          f.login,
          decision(release, result === 'deny' ? 'deny' : 'allow'),
        );
        const text = await response;
        expect(text).not.toMatch(
          /metres|model-call|sessionId|approvalId|bindingKey|private-key|clock.example/,
        );
        const call = f.generation.history.recordCall.mock.calls[0][0];
        expect(call).toMatchObject({
          source: { kind: 'direct' },
          id: f.id,
          callId: 'model-call',
          name: f.alias,
          args: { metres: 1.25 },
          bindingKey: f.binding.bindingKey,
        });
        expect(call.activityId).not.toBe(first.callId);
        expect(text).toContain(call.activityId);
        expect(
          https.posts.filter((p) => p.method === 'tools/call'),
        ).toHaveLength(1);
        if (result === 'proof failure') {
          expect(text).not.toContain('"status":"completed"');
          expect(f.model.streamStep).toHaveBeenCalledOnce();
        } else {
          const value = JSON.stringify(
            f.model.streamStep.mock.calls[1][0].messages,
          );
          expect(value.includes('centimetres')).toBe(result === 'allow');
          expect(text).toContain('"type":"finish"');
          expect(text).toContain(
            result === 'allow' ? '"status":"completed"' : '"status":"denied"',
          );
          expect(f.generation.history.recordCall).toHaveBeenCalledBefore(
            f.generation.finish,
          );
        }
      } finally {
        f.controller.abort();
        await https.close();
      }
    },
  );
  it('invokes an enabled MCP tool automatically without any pending approval', async () => {
    const https = await fixture();
    const f = setup();
    try {
      https.settings.handler = discoveredService();
      https.inject();
      f.choose();
      const invoke = vi.spyOn(f.approvals, 'invoke');
      const decide = vi.spyOn(f.approvals, 'decide');
      const recordCall = f.generation.history.recordCall;
      const text = await f.send();
      expect(invoke.mock.calls[0][0].autoForEnabledTool).toBe(true);
      expect(decide).not.toHaveBeenCalled();
      expect(await f.approvals.list(f.login)).toEqual({ list: [] });
      expect(https.posts.filter((p) => p.method === 'tools/call')).toHaveLength(
        1,
      );
      const call = recordCall.mock.calls[0][0];
      expect(call).toMatchObject({
        source: { kind: 'direct' },
        id: f.id,
        callId: 'model-call',
        name: f.alias,
        args: { metres: 1.25 },
        bindingKey: f.binding.bindingKey,
      });
      expect(text).toContain(call.activityId);
      expect(
        JSON.stringify(f.model.streamStep.mock.calls[1][0].messages).includes(
          'centimetres',
        ),
      ).toBe(true);
      expect(text).toContain('"type":"finish"');
      expect(text).toContain('"status":"completed"');
      expect(recordCall).toHaveBeenCalledBefore(f.generation.finish);
    } finally {
      f.controller.abort();
      await https.close();
    }
  });
});
