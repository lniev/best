import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  cloudComputerPollSchema,
  mcpApprovalListSchema,
  mcpToolAlias,
  successResponseSchema,
} from '@best/contracts';
import {
  compileTool,
  describeTool,
  publishTool,
  restoreTool,
} from '@best/mcp-client';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/configure-http.js';
import { CloudJobStore } from '../src/modules/agent/chat/cloud-job-store.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { CheckpointService } from '../src/modules/agent/checkpoint/checkpoint.service.js';
import { ConversationService } from '../src/modules/agent/conversation/conversation.service.js';
import { ZevService } from '../src/modules/agent/decision/zev.service.js';
import { McpApprovalService } from '../src/modules/agent/mcp/approval/index.js';
import { McpCatalogService } from '../src/modules/agent/mcp/catalog/index.js';
import { DeviceHost } from '../src/modules/agent/mcp/device-host/index.js';
import { MCP_MANAGEMENT_LIFECYCLE } from '../src/modules/agent/mcp/management/mcp-management-http.js';
import { McpManagementService } from '../src/modules/agent/mcp/management/mcp-management.service.js';
import { ModelService } from '../src/modules/agent/model/model.service.js';
import { SkillService } from '../src/modules/agent/skill/skill.service.js';
import { chatFixture } from './chat.fixture.js';
import { approvalFixture, decision } from './mcp-approval.fixture.js';
import { fixture as httpsFixture } from './unit/modules/agent/mcp/remote/https.fixture.js';

const shape = (field: string) => ({
  type: 'object',
  additionalProperties: false,
  properties: { [field]: { type: 'number' } },
  required: [field],
});
const definition = {
  name: 'convert',
  annotations: { readOnlyHint: true },
  inputSchema: shape('metres'),
  outputSchema: shape('centimetres'),
};
const publication = publishTool(compileTool(definition, definition.name)!);
const device = '/api/agent/mcp/device-session';
const connections = '/api/agent/mcp/connections';
const approvals = '/api/agent/mcp/approvals';
const directory = '/api/agent/skill-tools';
const proof = randomBytes(32).toString('base64url');

function fixture() {
  const c = chatFixture();
  const f = approvalFixture();
  const { login, sessions } = f;
  const other = randomUUID();
  sessions.set(other, login.userId);
  const binding = {
    ...f.binding,
    tool: { ...f.binding.tool, ...describeTool(publication) },
    definitionHash: publication.definitionHash,
  };
  f.catalog.resolve.mockResolvedValue(binding);
  const catalog = {
    ...f.catalog,
    tools: vi.fn(async () => ({ list: [binding.tool] })),
    definition: vi
      .fn<McpCatalogService['definition']>()
      .mockResolvedValue(restoreTool(publication)!),
    setEnabled: vi.fn(async () => ({
      ...(await f.catalog.list())[0],
      enabled: false,
      status: 'disabled',
      revision: 4,
    })),
    recordSelection: vi.fn(async () => {}),
  };
  const generation = Object.assign(c.generation, { bindMcp: vi.fn() });
  generation.selection = { mode: 'none' };
  generation.history.recordCall.mockResolvedValue(undefined);
  const prisma = {
    authSession: {
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; userId: number } }) =>
          sessions.get(where.id) === where.userId
            ? {
                id: where.id,
                userId: where.userId,
                expiresAt: new Date(Date.now() + 60_000),
              }
            : null,
      ),
      updateManyAndReturn: vi.fn(async () => {
        sessions.delete(login.sessionId);
        return [{ id: login.sessionId, userId: login.userId }];
      }),
    },
    message: {
      findFirst: vi.fn(async () => ({
        id: generation.message.id,
        conversation: {
          model: { name: '测试模型' },
          modelId: c.conversation.modelId,
        },
      })),
    },
  };
  return { ...c, login, other, binding, catalog, generation, prisma };
}

describe('MCP in the application HTTP module', () => {
  let app: NestExpressApplication<Server>;
  let f: ReturnType<typeof fixture>;
  let origin: string;
  let messages: string;
  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('MCP_DEVICE_HOST', undefined);
    f = fixture();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(f.prisma)
      .overrideProvider(CloudJobStore)
      .useValue({
        claim: vi.fn(async () => undefined),
        create: vi.fn(async () => true),
        save: vi.fn(async () => true),
        heartbeat: vi.fn(async () => 'active'),
        terminate: vi.fn(async () => undefined),
        stop: vi.fn(async () => true),
      })
      .overrideProvider(ConversationService)
      .useValue(f.conversations)
      .overrideProvider(McpCatalogService)
      .useValue(f.catalog)
      .overrideProvider(CheckpointService)
      .useValue(f.checkpoints)
      .overrideProvider(ModelService)
      .useValue(f.model)
      .overrideProvider(SkillService)
      .useValue(f.skills)
      .overrideProvider(ZevService)
      .useValue(f.zev)
      .compile();
    app = module.createNestApplication<NestExpressApplication<Server>>({
      logger: false,
    });
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    messages = '/api/agent/conversations/' + f.conversation.id + '/messages';
  });
  afterEach(async () => {
    app?.getHttpServer().closeAllConnections();
    await app?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function send(
    path: string,
    body?: string,
    options: {
      sid?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      method?: string;
    } = {},
  ) {
    const sid = options.sid ?? f.login.sessionId;
    const jwt = app
      .get(JwtService)
      .sign({ sub: String(f.login.userId), ...(sid && { sid }) });
    return fetch(origin + path, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      body,
      signal: options.signal,
      headers: {
        Origin: origin,
        Authorization: 'Bearer ' + jwt,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...options.headers,
      },
    });
  }
  async function pending(sid?: string) {
    const response = await send(approvals, undefined, { sid });
    expect(response.status).toBe(200);
    return successResponseSchema(mcpApprovalListSchema).parse(
      await response.json(),
    ).data.list;
  }

  it('exposes management and approvals only to active logins, excludes the private exchange from OpenAPI and rejects cross-origin writes before parsing', async () => {
    const { paths } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    expect(paths[device]).toBeUndefined();
    expect(paths[approvals]?.get?.operationId).toBe('listMcpApprovals');
    expect(paths[connections]?.post?.operationId).toBe('createMcpConnection');
    expect(app.get(MCP_MANAGEMENT_LIFECYCLE)).toBe(app.get(McpApprovalService));
    for (const path of [approvals, connections]) {
      for (const sid of ['', randomUUID()]) {
        const response = await send(path, undefined, {
          sid,
          headers: { 'X-Session-Id': f.login.sessionId },
        });
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
    expect((await send(connections)).status).toBe(200);
    expect(f.catalog.list).toHaveBeenCalledWith(
      { userId: f.login.userId },
      expect.any(AbortSignal),
      true,
    );
    for (const path of [device, connections, approvals + '/decision']) {
      const response = await send(path, '{', {
        headers: { Origin: 'https://other.invalid' },
      });
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect((await send(path, '{')).headers.get('cache-control')).toBe(
        'no-store',
      );
    }
    const preflight = await send(device, undefined, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://other.invalid',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(preflight.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('never derives a local ticket from a bearer, claimed identity or unconfigured host', async () => {
    const exchange = vi.spyOn(app.get(DeviceHost), 'exchange');
    const body = JSON.stringify({
      kind: 'challenge',
      userId: f.login.userId,
      sessionId: f.login.sessionId,
    });
    for (const response of [
      await send(device, body, { sid: '' }),
      await send(device + '?a=b', body),
      await send(device, body, { headers: { 'content-type': 'text/plain' } }),
      await send(device, body, { headers: { Origin: '' } }),
    ]) {
      expect(response.status).toBe(403);
    }
    expect(exchange).not.toHaveBeenCalled();
    const result = await send(device, body);
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain(f.login.sessionId);
    expect(exchange).toHaveBeenCalledExactlyOnceWith(
      f.login,
      JSON.parse(body),
      expect.any(AbortSignal),
    );
  });

  it('limits private exchanges by authenticated owner and does not consume the chat quota', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await send(device, '{}')).status).toBe(403);
    }
    const blocked = await send(device, '{}', { sid: f.other });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('cache-control')).toBe('no-store');
    expect(
      await (await send(messages, JSON.stringify(f.input))).text(),
    ).toContain('"type":"finish"');
  });

  it('uses the same verified login on reads, normal SSE and personal remote skill discovery, without a local claim', async () => {
    await send('/api/agent/conversations');
    await send(messages);
    expect(f.conversations.listConversations.mock.calls[0][2]).toEqual(f.login);
    expect(f.conversations.listMessages.mock.calls[0][3]).toEqual(f.login);
    const claim = vi.spyOn(app.get(DeviceHost), 'claim');
    const response = await send(messages, JSON.stringify(f.input));
    expect(await response.text()).toContain('"type":"finish"');
    expect(claim).not.toHaveBeenCalled();
    expect(f.generation.bindMcp).toHaveBeenCalledWith(
      f.login,
      undefined,
      expect.any(AbortSignal),
    );
    const context = f.conversations.beginGeneration.mock.calls[0][4]!;
    expect(context.login).toEqual(f.login);
    expect(context.claim).toBeUndefined();
    expect(context.signal.aborted).toBe(true);
    const { id, name, description, effect, status } = f.binding.tool;
    expect(await (await send(directory)).json()).toMatchObject({
      data: { list: [{ id, name, description, effect, status }] },
    });
    expect(f.catalog.resolve).toHaveBeenCalledWith(
      { userId: f.login.userId },
      id,
      expect.any(AbortSignal),
    );
    expect(f.catalog.definition).toHaveBeenCalledExactlyOnceWith(
      { userId: f.login.userId },
      id,
      f.binding.bindingKey,
      expect.any(AbortSignal),
    );
    f.catalog.resolve.mockResolvedValue({
      ...f.binding,
      definitionHash: '0'.repeat(64),
    });
    expect(await (await send(directory)).json()).toMatchObject({
      data: { list: [] },
    });
    f.catalog.resolve.mockResolvedValue(f.binding);
    expect(
      await (await send(directory, undefined, { sid: '' })).json(),
    ).toMatchObject({ data: { list: [] } });
  });

  it('does not advertise a missing, replaced or concurrently revoked definition', async () => {
    f.catalog.definition.mockResolvedValueOnce(null);
    expect(await (await send(directory)).json()).toMatchObject({
      data: { list: [] },
    });
    f.catalog.definition.mockResolvedValueOnce(
      compileTool(
        { ...definition, description: 'private remote instructions' },
        definition.name,
      )!,
    );
    expect(await (await send(directory)).json()).toMatchObject({
      data: { list: [] },
    });
    f.catalog.resolve.mockResolvedValueOnce(f.binding).mockResolvedValueOnce({
      ...f.binding,
      tool: { ...f.binding.tool, revision: f.binding.tool.revision + 1 },
    });
    expect(await (await send(directory)).json()).toMatchObject({
      data: { list: [] },
    });
    expect(f.catalog.recordSelection).not.toHaveBeenCalled();
    expect(f.model.streamStep).not.toHaveBeenCalled();
  });

  it('passes the original POST bytes once for the new assistant, never for a duplicate or invalid proof header', async () => {
    const raw =
      ' \n' +
      JSON.stringify({ ...f.input, content: '  换算  ' }, null, 2) +
      '\n';
    const headers = { 'X-Best-Device-Proof': proof };
    const claim = vi.spyOn(app.get(DeviceHost), 'claim');
    expect((await send(messages, raw, { sid: '', headers })).status).toBe(403);
    expect((await send(messages + '?x=1', raw, { headers })).status).toBe(403);
    expect(
      (
        await send(messages, raw, {
          headers: { 'X-Best-Device-Proof': proof + ', ' + proof },
        })
      ).status,
    ).toBe(403);
    expect(f.conversations.beginGeneration).not.toHaveBeenCalled();
    f.conversations.beginGeneration.mockResolvedValueOnce({
      kind: 'duplicate',
      message: f.generation.message,
    });
    expect(
      (await send(messages, raw, { headers })).headers.get('content-type'),
    ).toContain('application/json');
    expect(claim).not.toHaveBeenCalled();
    const text = await (await send(messages, raw, { headers })).text();
    expect(text).toContain('"type":"error"');
    expect(text).not.toContain(proof);
    expect(claim).toHaveBeenCalledExactlyOnceWith(
      f.login,
      proof,
      {
        conversationId: f.conversation.id,
        clientMessageId: f.input.clientMessageId,
        body: Buffer.from(raw),
      },
      f.generation.message.id,
      expect.any(AbortSignal),
    );
    expect(f.model.streamStep).not.toHaveBeenCalled();
  });

  async function startApproval(signal?: AbortSignal) {
    const { id } = f.binding.tool;
    const mcpSelection = { toolIds: [id] };
    Object.assign(f.generation, { mcpSelection });
    f.model.streamStep.mockImplementationOnce(async function* () {
      yield {
        type: 'tool-call',
        toolName: mcpToolAlias(id),
        toolCallId: 'convert-one',
        input: { metres: 1.25 },
      } as const;
      yield { type: 'finish', finishReason: 'tool-calls' } as const;
    });
    const service = app.get(McpApprovalService);
    const invoke = service.invoke.bind(service);
    let release!: () => void;
    const releasing = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    vi.spyOn(service, 'invoke').mockImplementation((run) =>
      invoke({
        ...run,
        // startApproval 专用于测试人工审批用例：受信 chat 调用已启用工具时会
        // 自动授权，这里显式剥离 autoForEnabledTool 以模拟原有手动审批路径。
        autoForEnabledTool: undefined,
        waiting: (phase, active) => {
          run.waiting?.(phase, active);
          if (phase === 'invoke' && active) ready();
          if (phase === 'release' && active) release();
        },
      }),
    );
    const response = await send(
      messages,
      JSON.stringify({ ...f.input, mcpSelection }),
      { signal },
    );
    const text = response.text();
    await Promise.race([
      waiting,
      text.then((value) => {
        throw new Error('Unexpected stream termination: ' + value);
      }),
    ]);
    const [item] = await pending();
    expect(item).toMatchObject({
      assistantId: f.generation.message.id,
      conversationId: f.conversation.id,
      arguments: { metres: 1.25 },
      source: { kind: 'direct' },
    });
    return { item, text, releasing };
  }

  it('requires both decisions for a catalog definition before releasing the HTTPS result to chat', async () => {
    const remote = await httpsFixture();
    try {
      remote.inject();
      const { item, text, releasing } = await startApproval();
      expect(item.name).toBe(publication.wireName);
      expect(remote.posts).toHaveLength(0);
      const vote = (preview: typeof item) =>
        send(approvals + '/decision', JSON.stringify(decision(preview)));
      expect((await vote(item)).status).toBe(200);
      await Promise.race([
        releasing,
        text.then(() => {
          throw new Error('Stream ended before release');
        }),
      ]);
      const [release] = await pending();
      expect(release).toMatchObject({
        phase: 'release',
        callId: item.callId,
        output: { centimetres: 125 },
      });
      expect(release.approvalId).not.toBe(item.approvalId);
      expect(f.model.streamStep).toHaveBeenCalledOnce();
      expect(f.generation.history.recordCall).not.toHaveBeenCalled();
      expect((await vote(release)).status).toBe(200);
      const stream = await text;
      expect(stream).toContain('"type":"finish"');
      expect(stream).not.toContain(release.approvalId);
      expect(stream).not.toContain(publication.definitionHash);
      expect(f.model.streamStep).toHaveBeenCalledTimes(2);
      expect(f.generation.history.recordCall).toHaveBeenCalledOnce();
      expect(
        remote.posts.filter((p) => p.method === 'tools/call'),
      ).toHaveLength(1);
      expect((await vote(release)).status).toBe(404);
    } finally {
      await remote.close();
    }
  });

  it('auto-authorizes an enabled tool for a trusted chat without a pending decision and calls it once in a real loopback round trip', async () => {
    const remote = await httpsFixture();
    try {
      remote.inject();
      const { id } = f.binding.tool;
      const mcpSelection = { toolIds: [id] };
      Object.assign(f.generation, { mcpSelection });
      f.model.streamStep.mockImplementationOnce(async function* () {
        yield {
          type: 'tool-call',
          toolName: mcpToolAlias(id),
          toolCallId: 'auto-one',
          input: { metres: 1.25 },
        } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      });
      // 不覆写 McpApprovalService.invoke，走真实的默认自动授权路径。
      const stream = await (
        await send(messages, JSON.stringify({ ...f.input, mcpSelection }))
      ).text();
      expect(stream).toContain('"type":"finish"');
      expect(stream).not.toContain('"type":"error"');
      expect(await pending()).toEqual([]);
      expect(
        remote.posts.filter((p) => p.method === 'tools/call'),
      ).toHaveLength(1);
      expect(f.model.streamStep).toHaveBeenCalledTimes(2);
      expect(f.generation.history.recordCall).toHaveBeenCalledOnce();
    } finally {
      await remote.close();
    }
  });

  it('binds a live approval to the initiating sid and revokes it on HTTP logout without affecting another login', async () => {
    const management = vi.spyOn(app.get(McpManagementService), 'revoke');
    const { item, text } = await startApproval();
    expect(await pending(f.other)).toEqual([]);
    const reply = JSON.stringify(decision(item, 'deny'));
    expect(
      (await send(approvals + '/decision', reply, { sid: f.other })).status,
    ).toBe(404);
    expect(await pending()).toHaveLength(1);
    const response = await send('/api/auth/logout', undefined, {
      method: 'POST',
      headers: { cookie: 'best_refresh=synthetic' },
    });
    expect(response.status).toBe(200);
    expect(management).toHaveBeenCalledWith(f.login);
    expect((await send(approvals + '/decision', reply)).status).toBe(401);
    expect(await pending(f.other)).toEqual([]);
    expect(await text).not.toContain(item.approvalId);
    expect(
      f.conversations.beginGeneration.mock.calls[0][4]?.signal.aborted,
    ).toBe(true);
  });

  it('preserves stopped status for an ordinary authenticated chat on disconnect', async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let ended!: (status: string) => void;
    const finished = new Promise<string>((resolve) => {
      ended = resolve;
    });
    f.generation.finish.mockImplementationOnce(async (status) => {
      ended(status);
      return true;
    });
    f.generation.selection = { mode: 'auto', content: f.input.content };
    f.shortlist.mockImplementationOnce(async (_keys, _content, signal) => {
      started();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      signal.throwIfAborted();
      return [];
    });
    const response = await send(messages, JSON.stringify(f.input));
    await ready;
    await response.body!.cancel();
    expect(await finished).toBe('stopped');
    expect(f.model.streamStep).not.toHaveBeenCalled();
  });

  function gatedModel() {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const releasing = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.model.streamStep.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: '第一段' } as const;
      started();
      await releasing;
      yield { type: 'text-delta', delta: '第二段' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    });
    return { ready, release };
  }
  function turnControl(action: 'background' | 'stop', sid?: string) {
    return send(
      messages.replace('/messages', '/turn-control'),
      JSON.stringify({ assistantId: f.generation.message.id, action }),
      { sid },
    );
  }

  it('exposes project search and text reads for one foreground turn only', async () => {
    const id = randomUUID();
    const conversationId = f.conversation.id;
    const exchange = '/api/agent/computer-use';
    const headers = {
      'X-Best-Computer-Id': id,
      'X-Best-Computer-Key': randomBytes(32).toString('base64url'),
    };
    const post = (route: string, body: object) =>
      send(exchange + route, JSON.stringify(body), { headers });
    expect(
      (
        await post('/connect', {
          kind: 'project',
          id,
          name: 'Project files',
          conversationId,
        })
      ).status,
    ).toBe(200);
    expect(await (await send(exchange + '/devices')).text()).not.toContain(id);
    const body = JSON.stringify({ ...f.input, computerDeviceId: id });
    expect((await send(messages, body, { sid: f.other })).ok).toBe(false);
    expect(
      (await send(messages.replace(conversationId, randomUUID()), body)).ok,
    ).toBe(false);
    expect(f.conversations.beginGeneration).not.toHaveBeenCalled();
    const path = 'src/private-file.ts';
    const steps = [
      { input: { fileOp: 'search', query: 'private-file' }, text: path },
      {
        input: { fileOp: 'read', path, startLine: 1, endLine: 2 },
        text: 'private result',
      },
    ];
    for (const { input } of steps)
      f.model.streamStep.mockImplementationOnce(async function* () {
        yield {
          type: 'tool-call',
          toolName: 'project_files',
          toolCallId: input.fileOp,
          input,
        } as const;
        yield { type: 'finish', finishReason: 'tool-calls' } as const;
      });
    const response = await send(messages, body);
    expect(response.status).toBe(200);
    const output = response.text();
    expect((await (await turnControl('background')).json()).data).toEqual({
      accepted: false,
    });
    for (const { input, text } of steps) {
      const { job } = successResponseSchema(cloudComputerPollSchema).parse(
        await (await post('/poll', {})).json(),
      ).data;
      const assistantId = f.generation.message.id;
      expect(job).toMatchObject({ action: input, assistantId, conversationId });
      expect(
        (
          await post('/reply', {
            id: job!.id,
            assistantId,
            result: { ok: true, text },
          })
        ).status,
      ).toBe(200);
    }
    const events = await output;
    expect(events).toContain('"type":"finish"');
    expect(events).toContain('读取项目文件');
    expect(f.model.streamStep).toHaveBeenCalledTimes(3);
    const last = f.model.streamStep.mock.calls[2][0];
    expect(last.tools.map((tool) => tool.name)).toEqual(['project_files']);
    expect(JSON.stringify(last.messages)).toContain('private result');
    expect(f.checkpoints.open).not.toHaveBeenCalled();
    expect(f.generation.history.recordCall).not.toHaveBeenCalled();
    const stored = JSON.stringify([
      f.generation.finish.mock.calls,
      f.generation.checkpoint.mock.calls,
    ]);
    for (const privateText of [path, 'private result']) {
      expect(events).not.toContain(privateText);
      expect(stored).not.toContain(privateText);
    }
    expect((await send(messages, body)).ok).toBe(false);
    expect(f.conversations.beginGeneration).toHaveBeenCalledOnce();
  });

  it('finishes exactly once after an explicit background handoff and HTTP disconnect', async () => {
    const { ready, release } = gatedModel();
    const response = await send(messages, JSON.stringify(f.input));
    const reader = response.body!.getReader();
    let seen = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Stream ended before the delta');
      seen += Buffer.from(value).toString('utf8');
      if (seen.includes('第一段')) break;
    }
    expect(
      (await (await turnControl('background', f.other)).json()).data,
    ).toEqual({ accepted: false });
    expect(
      (await (await turnControl('background')).json()).data,
    ).toEqual({ accepted: true });
    await reader.cancel();
    await ready;
    release();
    await vi.waitFor(() => expect(f.generation.finish).toHaveBeenCalledOnce());
    expect(f.generation.finish).toHaveBeenCalledWith(
      'completed',
      '第一段第二段',
    );
  });

  it('stops a detached generation only from its initiating login', async () => {
    const { ready, release } = gatedModel();
    const response = await send(messages, JSON.stringify(f.input));
    const reader = response.body!.getReader();
    let seen = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Stream ended before the delta');
      seen += Buffer.from(value).toString('utf8');
      if (seen.includes('第一段')) break;
    }
    expect(
      (await (await turnControl('stop', f.other)).json()).data,
    ).toEqual({ accepted: false });
    await ready;
    expect((await (await turnControl('background')).json()).data).toEqual({ accepted: true });
    await reader.cancel();
    const stopped = await (await turnControl('stop')).json();
    expect(stopped.data).toEqual({ accepted: true });
    release();
    await vi.waitFor(() =>
      expect(f.generation.finish).toHaveBeenCalledWith(
        'stopped',
        expect.any(String),
      ),
    );
    expect(f.generation.finish).toHaveBeenCalledOnce();
  });

  it('withdraws a pending decision on an actual HTTP disconnect', async () => {
    const stop = new AbortController();
    const { text } = await startApproval(stop.signal);
    const lifetime = f.conversations.beginGeneration.mock.calls[0][4]!.signal;
    const aborted = new Promise<void>((resolve) =>
      lifetime.addEventListener('abort', () => resolve(), { once: true }),
    );
    stop.abort();
    await expect(text).rejects.toMatchObject({ name: 'AbortError' });
    await aborted;
    expect(await pending()).toEqual([]);
  });

  it('withdraws the exact connection on a successful management change', async () => {
    const revoke = vi.spyOn(app.get(McpApprovalService), 'revokeConnection');
    const { item, text } = await startApproval();
    const response = await send(
      connections + '/' + item.connectionId + '/enabled',
      JSON.stringify({ expectedRevision: item.revision, enabled: false }),
      { method: 'PATCH' },
    );
    expect(response.status).toBe(200);
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      f.login.userId,
      item.connectionId,
    );
    expect(await pending()).toEqual([]);
    expect(await text).not.toContain(item.approvalId);
  });
});
