import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { text } from 'node:stream/consumers';
import {
  chatMessageSchema,
  conversationListSchema,
  conversationSchema,
  createConversationSchema,
  ErrorCode,
  errorResponseSchema,
  messageListSchema,
  sendMessageSchema,
  successResponseSchema,
  updateConversationSchema,
} from '@best/contracts';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { parseJsonEventStream, uiMessageChunkSchema } from 'ai';
import { z } from 'zod';
import { configureHttp } from '../src/configure-http.js';
import { AppModule } from '../src/app.module.js';
import { BusinessException } from '../src/common/exceptions/business.exception.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { CheckpointService } from '../src/modules/agent/checkpoint/checkpoint.service.js';
import {
  AttachmentsRequiredException,
  ConversationService,
  SkillUnavailableException,
} from '../src/modules/agent/conversation/conversation.service.js';
import { ZevService } from '../src/modules/agent/decision/zev.service.js';
import {
  ModelError,
  ModelService,
} from '../src/modules/agent/model/model.service.js';
import { DeepAgentService } from '../src/modules/agent/runtime/deep-agent.service.js';
import { SkillService } from '../src/modules/agent/skill/skill.service.js';
import { chatFixture } from './chat.fixture.js';

const base = '/api/agent/conversations';

describe('Agent chat (HTTP, isolated storage and model)', () => {
  let app: NestExpressApplication<Server>;
  let origin: string;
  let detail: string;
  let messages: string;
  let fixture: ReturnType<typeof chatFixture>;

  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    fixture = chatFixture();
    detail = base + '/' + fixture.conversation.id;
    messages = detail + '/messages';
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(ConversationService)
      .useValue(fixture.conversations)
      .overrideProvider(CheckpointService)
      .useValue(fixture.checkpoints)
      .overrideProvider(ModelService)
      .useValue(fixture.model)
      .overrideProvider(SkillService)
      .useValue(fixture.skills)
      .overrideProvider(ZevService)
      .useValue(fixture.zev)
      .compile();
    app = module.createNestApplication<NestExpressApplication<Server>>({
      logger: false,
    });
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    app.getHttpServer().closeAllConnections();
    await app.close();
  });

  function call(
    path: string,
    body?: object,
    subject = '42',
    options: Pick<RequestInit, 'method' | 'signal'> & { origin?: string } = {},
  ) {
    return fetch(origin + path, {
      method: options.method ?? (body ? 'POST' : 'GET'),
      headers: {
        ...(options.origin && { Origin: options.origin }),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(subject && {
          Authorization: 'Bearer ' + app.get(JwtService).sign({ sub: subject }),
        }),
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  }

  async function json(response: Response, status = 200, code = 0) {
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    const body = await response.json();
    expect(body).toMatchObject({
      code,
      requestId: response.headers.get('x-request-id'),
    });
    if (status !== 200) errorResponseSchema.parse(body);
    return body;
  }

  it('requires a verified positive user ID on all operations', async () => {
    for (const path of [base, messages]) {
      for (const body of [undefined, {}]) {
        await json(await call(path, body, ''), 401, ErrorCode.UNAUTHORIZED);
      }
    }
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      await json(
        await call(detail, undefined, '', { method }),
        401,
        ErrorCode.UNAUTHORIZED,
      );
      await json(
        await call(detail, undefined, '0', { method }),
        401,
        ErrorCode.TOKEN_INVALID,
      );
    }
    for (const sub of ['0', '2147483648']) {
      await json(
        await call(messages, fixture.input, sub),
        401,
        ErrorCode.TOKEN_INVALID,
      );
    }
    expect(fixture.conversations.beginGeneration).not.toHaveBeenCalled();
  });

  it('passes trimmed literal searches and pagination only to conversation listing', async () => {
    const search = '中文 %_+&';
    const query = new URLSearchParams({
      search: '  ' + search + '  ',
      cursor: 'abc',
      limit: '5',
    });
    const response = await call(base + '?' + query.toString(), undefined, '7');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = successResponseSchema(conversationListSchema).parse(
      await json(response),
    );
    expect(result.data.list).toEqual([fixture.conversation]);
    expect(
      fixture.conversations.listConversations,
    ).toHaveBeenCalledExactlyOnceWith(7, { search, cursor: 'abc', limit: 5 });
    await json(await call(base + '?search=%20%20'));
    expect(fixture.conversations.listConversations).toHaveBeenLastCalledWith(
      42,
      { search: '', limit: 20 },
    );
  });

  it('reads an empty conversation directly without listing it or loading messages', async () => {
    const { conversation, conversations } = fixture;
    const response = await call(detail);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = successResponseSchema(conversationSchema).parse(
      await json(response),
    );
    expect(result.data).toEqual(conversation);
    expect(conversations.getConversation).toHaveBeenCalledExactlyOnceWith(
      42,
      conversation.id,
    );
    conversations.getConversation.mockRejectedValueOnce(
      new BusinessException(ErrorCode.NOT_FOUND),
    );
    await json(await call(detail, undefined, '7'), 404, ErrorCode.NOT_FOUND);
    expect(conversations.getConversation).toHaveBeenLastCalledWith(
      7,
      conversation.id,
    );
    expect(conversations.listConversations).not.toHaveBeenCalled();
    expect(conversations.listMessages).not.toHaveBeenCalled();
  });

  it('returns renamed, pinned and unpinned conversations and explicit null on delete', async () => {
    const { conversation, conversations } = fixture;
    const renamed = { ...conversation, title: '我的标题' };
    const pinned = { ...renamed, pinnedAt: conversation.createdAt };
    for (const [body, expected] of [
      [{ title: '  我的标题  ' }, renamed],
      [{ pinned: true }, pinned],
      [{ pinned: false }, renamed],
    ] as const) {
      conversations.updateConversation.mockResolvedValueOnce(expected);
      const response = await call(detail, body, '7', { method: 'PATCH' });
      expect(response.headers.get('cache-control')).toBe('no-store');
      const result = successResponseSchema(conversationSchema).parse(
        await json(response),
      );
      expect(result.data).toEqual(expected);
      expect(conversations.updateConversation).toHaveBeenLastCalledWith(
        7,
        conversation.id,
        'title' in body ? { title: renamed.title } : body,
      );
    }
    const deleted = await call(detail, undefined, '7', { method: 'DELETE' });
    expect(deleted.headers.get('cache-control')).toBe('no-store');
    expect(
      successResponseSchema(z.null()).parse(await json(deleted)).data,
    ).toBeNull();
    expect(conversations.deleteConversation).toHaveBeenCalledExactlyOnceWith(
      7,
      conversation.id,
    );
  });

  it('rejects invalid changes and cross-origin writes before calling storage', async () => {
    for (const body of [
      undefined,
      {},
      { title: '' },
      { title: '  ' },
      { title: 'a'.repeat(101) },
      { pinned: 'false' },
      { pinned: null },
      { title: 'x', pinned: false },
      { title: 'x', userId: 7 },
      { title: 'x', modelId: randomUUID() },
      { pinned: true, pinnedAt: null },
      { pinned: false, deletedAt: null },
    ]) {
      await json(
        await call(detail, body, '42', { method: 'PATCH' }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
    }
    for (const method of ['PATCH', 'DELETE']) {
      const body = method === 'PATCH' ? { pinned: true } : undefined;
      await json(
        await call(base + '/bad', body, '42', { method }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
      await json(
        await call(detail, body, '42', {
          method,
          origin: 'https://untrusted.example',
        }),
        403,
        ErrorCode.FORBIDDEN,
      );
    }
    expect(fixture.conversations.updateConversation).not.toHaveBeenCalled();
    expect(fixture.conversations.deleteConversation).not.toHaveBeenCalled();
  });

  it('preserves indistinguishable ownership failures and active generation conflicts', async () => {
    const { conversation, conversations } = fixture;
    const missing = new BusinessException(ErrorCode.NOT_FOUND);
    conversations.updateConversation.mockRejectedValueOnce(missing);
    conversations.deleteConversation
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(new BusinessException(ErrorCode.CONFLICT));
    const change = { pinned: true };
    await json(
      await call(detail, change, '7', { method: 'PATCH' }),
      404,
      ErrorCode.NOT_FOUND,
    );
    await json(
      await call(detail, undefined, '7', { method: 'DELETE' }),
      404,
      ErrorCode.NOT_FOUND,
    );
    expect(conversations.updateConversation).toHaveBeenCalledExactlyOnceWith(
      7,
      conversation.id,
      change,
    );
    expect(conversations.deleteConversation).toHaveBeenCalledExactlyOnceWith(
      7,
      conversation.id,
    );
    await json(
      await call(detail, undefined, '42', { method: 'DELETE' }),
      409,
      ErrorCode.CONFLICT,
    );
  });

  it('passes only the authenticated identity and parsed pagination to storage', async () => {
    const { conversation, conversations, model } = fixture;
    const clientConversationId = randomUUID();
    const created = await json(await call(base, { clientConversationId }));
    expect(
      successResponseSchema(conversationSchema).parse(created).data,
    ).toEqual(conversation);
    expect(conversations.createConversation).toHaveBeenCalledWith(
      42,
      clientConversationId,
      undefined,
    );
    const list = await json(await call(base));
    expect(
      successResponseSchema(conversationListSchema).parse(list).data.list,
    ).toEqual([conversation]);
    expect(conversations.listConversations).toHaveBeenCalledWith(42, {
      limit: 20,
    });
    const history = await json(
      await call(messages + '?cursor=abc&limit=5', undefined, '7'),
    );
    expect(
      successResponseSchema(messageListSchema).parse(history).data.list,
    ).toEqual([fixture.generation.message]);
    expect(conversations.listMessages).toHaveBeenCalledWith(
      7,
      conversation.id,
      { cursor: 'abc', limit: 5 },
    );
    expect(model.assertAvailable).not.toHaveBeenCalled();
  });

  it('forwards explicit model UUIDs and preserves admission errors as JSON', async () => {
    const { conversation, conversations, model } = fixture;
    const body = {
      clientConversationId: randomUUID(),
      modelId: conversation.modelId,
    };
    const result = await json(await call(base, body));
    expect(
      successResponseSchema(conversationSchema).parse(result).data,
    ).toEqual(conversation);
    expect(conversations.createConversation).toHaveBeenCalledExactlyOnceWith(
      42,
      body.clientConversationId,
      body.modelId,
    );
    for (const [status, code] of [
      [401, ErrorCode.TOKEN_INVALID],
      [403, ErrorCode.FORBIDDEN],
      [404, ErrorCode.NOT_FOUND],
      [409, ErrorCode.CONFLICT],
    ] as const) {
      conversations.createConversation.mockRejectedValueOnce(
        new BusinessException(code),
      );
      await json(await call(base, body), status, code);
    }
    expect(model.assertAvailable).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('rejects invalid IDs, pagination, injected history and model options before admission', async () => {
    const { input, conversations } = fixture;
    for (const path of [
      base + '?limit=101',
      base + '?userId=2',
      base + '?search=' + 'a'.repeat(201),
      base + '?search=x&search=y',
      messages + '?search=x',
      messages + '?limit=1.5',
      base + '/bad',
      base + '/bad/messages',
    ]) {
      await json(await call(path), 400, ErrorCode.INVALID_PARAMS);
    }
    for (const extra of [
      { userId: 7 },
      { modelId: null },
      { modelId: 'synthetic-chat' },
      { providerId: 'fixture' },
      { baseUrl: 'http://127.0.0.1' },
    ]) {
      await json(
        await call(base, { clientConversationId: randomUUID(), ...extra }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
    }
    for (const extra of [
      { userId: 7 },
      { history: [] },
      { system: 'prompt' },
      { model: 'other' },
      { modelId: 'not-a-platform-id' },
      { baseUrl: 'http://127.0.0.1' },
      { modelOptions: {} },
      { retryOf: randomUUID() },
      { content: '  ' },
      { content: 'a'.repeat(16001) },
    ]) {
      await json(
        await call(messages, { ...input, ...extra }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
    }
    for (const method of Object.values(conversations))
      expect(method).not.toHaveBeenCalled();
  });

  it('forwards the explicit per-turn UUID on a new message without selecting a provider on the client', async () => {
    const selected = { ...fixture.input, modelId: randomUUID() };
    fixture.conversations.beginGeneration.mockRejectedValueOnce(
      new BusinessException(ErrorCode.FORBIDDEN),
    );
    await json(await call(messages, selected), 403, ErrorCode.FORBIDDEN);
    expect(fixture.conversations.beginGeneration.mock.calls[0][2]).toEqual(
      selected,
    );
    expect(fixture.model.streamStep).not.toHaveBeenCalled();
  });

  it('rejects client-supplied run identity, context and tools for sends and retries', async () => {
    const retry = { clientMessageId: randomUUID(), retryOf: randomUUID() };
    for (const input of [fixture.input, retry]) {
      for (const extra of [
        { tools: [] },
        { context: [] },
        { assistantId: randomUUID() },
        { thread_id: randomUUID() },
        { checkpoint_id: randomUUID() },
      ]) {
        await json(
          await call(messages, { ...input, ...extra }),
          400,
          ErrorCode.INVALID_PARAMS,
        );
      }
    }
    expect(fixture.conversations.beginGeneration).not.toHaveBeenCalled();
  });

  it.each([200, 415])(
    'sends attachments only to the bound provider, with no replay on HTTP %i',
    async (status) => {
      const image =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmv8AAAAASUVORK5CYII=';
      const secret = 'test-private-report';
      const attachments = [
        { kind: 'image' as const, name: 'sample.png', data: image },
        {
          kind: 'text' as const,
          name: 'report.txt',
          text: secret + '中'.repeat(19000),
        },
        { kind: 'text' as const, name: 'notes.txt', text: '文'.repeat(19000) },
      ];
      vi.stubEnv('BEST_MODEL_CONTEXT_WINDOWS_JSON', JSON.stringify({ 'fixture/synthetic-chat': 131072 }));
      const requests: unknown[] = [];
      const provider = createServer(async (req, res) => {
        requests.push(JSON.parse(await text(req)));
        if (status !== 200)
          return res.writeHead(status).end('private provider failure');
        const frames = [
          {
            choices: [
              { index: 0, delta: { content: 'ok' }, finish_reason: null },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 8,
              total_tokens: 58,
              prompt_tokens_details: { cached_tokens: 12 },
              completion_tokens_details: { reasoning_tokens: 2 },
            },
          },
        ];
        res
          .writeHead(200, { 'Content-Type': 'text/event-stream' })
          .end(
            frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') +
              'data: [DONE]\n\n',
          );
      });
      provider.listen(0, '127.0.0.1');
      await once(provider, 'listening');
      try {
        const address = provider.address();
        assert(address && typeof address !== 'string');
        vi.stubEnv(
          'MODEL_PROVIDERS_JSON',
          JSON.stringify([
            {
              id: 'fixture',
              name: 'Fixture',
              baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
              apiKey: 'synthetic-only',
            },
          ]),
        );
        const model = new ModelService();
        fixture.model.streamStep.mockImplementation(
          model.streamStep.bind(model),
        );
        const { generation, conversations, saver, input } = fixture;
        conversations.beginGeneration.mockImplementationOnce(
          async (_, __, body, before) => {
            assert('attachments' in body);
            before(generation.reference);
            return { ...generation, attachments: body.attachments };
          },
        );
        const response = await call(messages, { ...input, attachments });
        expect(response.status).toBe(200);
        const events = await response.text();
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          model: 'synthetic-chat',
          stream_options: { include_usage: true },
          messages: [
            { role: 'user', content: 'previous' },
            { role: 'assistant', content: 'answer' },
            {
              role: 'user',
              content: [
                { type: 'text', text: expect.stringContaining(secret) },
                { type: 'image_url', image_url: { url: image } },
              ],
            },
          ],
        });
        const state = [];
        for await (const tuple of saver.list({})) state.push(tuple);
        expect(state.length).toBeGreaterThan(0);
        const persisted = JSON.stringify([
          state,
          events,
          generation.finish.mock.calls,
          generation.checkpoint.mock.calls,
        ]);
        for (const privateValue of [secret, image, 'private provider failure'])
          expect(persisted).not.toContain(privateValue);
        if (status === 200) {
          expect(events).toContain('"type":"data-usage"');
          expect(events).toContain('"type":"data-output-speed"');
          expect(events).toContain('"used":50');
          expect(events).toContain('"window":');
          expect(events).not.toMatch(/"tokensPerSecond"|"estimated"|"scope"/);
          expect(events).toContain('"total":58');
          expect(events).toContain('"cached":12');
          expect(events).toContain('"reasoning":2');
          expect(events).toContain('"type":"finish"');
        } else {
          expect(events).toContain('当前模型不支持图片，请移除图片或切换模型');
          expect(events).not.toContain('"type":"finish"');
        }
      } finally {
        const closed = once(provider, 'close');
        provider.close();
        provider.closeAllConnections();
        await closed;
      }
    },
  );

  it('keeps attachment-sized JSON off unrelated routes and signed requests', async () => {
    const body = { content: 'x'.repeat(102400) };
    expect((await call(base, body)).status).toBe(413);
    const signed = await fetch(origin + messages, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-best-device-proof': 'fixture',
      },
      body: JSON.stringify(body),
    });
    expect(signed.status).toBe(413);
    expect(fixture.conversations.beginGeneration).not.toHaveBeenCalled();
  });

  it('identifies retries requiring the original attachments', async () => {
    fixture.conversations.beginGeneration.mockRejectedValueOnce(
      new AttachmentsRequiredException(),
    );
    const response = await call(messages, {
      clientMessageId: randomUUID(),
      retryOf: randomUUID(),
    });
    expect(response.headers.get('x-chat-error')).toBe('attachments-required');
    await json(response, 409, ErrorCode.CONFLICT);
    expect(fixture.model.streamStep).not.toHaveBeenCalled();
  });

  it('rejects injected retry configuration and identity before admission', async () => {
    const retry = { clientMessageId: randomUUID(), retryOf: randomUUID() };
    for (const extra of [
      { userId: 7 },
      { modelId: randomUUID() },
      { modelKey: 'another' },
      { providerId: 'fixture' },
      { baseUrl: 'http://127.0.0.1' },
      { skillId: randomUUID(), skillVersion: 1 },
    ]) {
      await json(
        await call(messages, { ...retry, ...extra }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
    }
    expect(fixture.conversations.beginGeneration).not.toHaveBeenCalled();
    expect(fixture.model.streamStep).not.toHaveBeenCalled();
  });

  it('distinguishes stale skill admission from other conflicts without exposing the cause', async () => {
    const { conversations, input, skills, shortlist, model } = fixture;
    const selected = { ...input, skillId: randomUUID(), skillVersion: 2 };
    for (const extra of [
      { skillId: randomUUID() },
      { skillVersion: 1 },
      { instructions: 'private' },
      { candidates: [] },
      { history: {} },
      { userId: 1 },
      { referencePaths: [] },
      { assistantId: randomUUID() },
    ]) {
      await json(
        await call(messages, { ...input, ...extra }),
        400,
        ErrorCode.INVALID_PARAMS,
      );
    }
    expect(conversations.beginGeneration).not.toHaveBeenCalled();
    conversations.beginGeneration
      .mockRejectedValueOnce(new SkillUnavailableException())
      .mockRejectedValueOnce(new BusinessException(ErrorCode.CONFLICT));
    const unavailable = await call(messages, selected);
    const conflict = await call(messages, selected);
    expect(unavailable.headers.get('x-chat-error')).toBe('skill-unavailable');
    expect(conflict.headers.has('x-chat-error')).toBe(false);
    for (const response of [unavailable, conflict]) {
      expect(await json(response, 409, ErrorCode.CONFLICT)).toMatchObject({
        message: '资源冲突',
        data: null,
      });
    }
    expect(skills.listCandidates).not.toHaveBeenCalled();
    expect(shortlist).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('streams one manual answer and reads its actual snapshot only via duplicate JSON and history', async () => {
    const {
      conversations,
      conversation,
      generation,
      input,
      skills,
      shortlist,
      model,
    } = fixture;
    const skill = { id: randomUUID(), version: 2 };
    const snapshot = { ...skill, name: '原名' };
    const selected = {
      ...input,
      skillId: skill.id,
      skillVersion: skill.version,
    };
    generation.selection = { mode: 'fixed', skill, automatic: false };
    skills.loadSkill.mockResolvedValue({
      ...snapshot,
      instructions: 'private document',
    });
    const response = await call(messages, selected);
    expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    const body = await response.text();
    expect(body).toContain('"type":"finish"');
    expect(body.match(/"type":"start"/g)).toHaveLength(1);
    expect(body).not.toMatch(/private|原名|skill/);
    expect(body.match(/"name":"读取技能"/g)).toHaveLength(2);
    expect(body).toContain('"status":"completed"');
    expect(conversations.beginGeneration).toHaveBeenCalledExactlyOnceWith(
      42,
      conversation.id,
      selected,
      expect.any(Function),
    );
    expect(skills.loadSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      skill,
      false,
      expect.any(AbortSignal),
    );
    expect(skills.activateSkill).toHaveBeenCalledExactlyOnceWith(
      42,
      generation.message.id,
      skill,
    );
    expect(skills.activateSkill).toHaveBeenCalledBefore(model.streamStep);
    const message = {
      ...generation.message,
      skill: snapshot,
      status: 'completed' as const,
      content: '第一段\n第二段',
    };
    conversations.beginGeneration.mockResolvedValue({
      kind: 'duplicate',
      message,
    });
    conversations.listMessages.mockResolvedValue({
      list: [message],
      nextCursor: null,
    });
    expect((await json(await call(messages, selected))).data).toEqual(message);
    expect((await json(await call(messages))).data.list).toEqual([message]);
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(skills.listCandidates).not.toHaveBeenCalled();
    expect(shortlist).not.toHaveBeenCalled();
  });

  it('rechecks history after the HTTP checkpoint and never sends a revoked fragment', async () => {
    const { generation, input, model, conversations } = fixture;
    generation.checkpoint.mockImplementation(async (text) => {
      if (text.includes('第二段')) {
        await Promise.resolve();
        generation.history.refresh.mockRejectedValue(
          new Error('private scope detail'),
        );
      }
      return true;
    });
    const response = await call(messages, input);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('"delta":"第一段"');
    expect(body).toContain(
      '"errorText":"工具或历史数据暂不可用，请重新确认权限"',
    );
    expect(body).not.toMatch(/第二段|private|finish|text-end|tool-/);
    expect(body.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      '第一段',
    );
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(conversations.beginGeneration).toHaveBeenCalledOnce();
    expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('uses only approved history and never falls back to unfiltered text on denied restore', async () => {
    const { generation, input, model } = fixture;
    generation.history.restore.mockResolvedValueOnce([]);
    const body = await (await call(messages, input)).text();
    expect(body).toContain('"type":"finish"');
    expect(model.streamStep.mock.calls[0][0].messages).toEqual([
      { role: 'user', content: input.content },
    ]);
    expect(generation.loadHistory).not.toHaveBeenCalled();
    expect(fixture.skills.canUseSkillTool).not.toHaveBeenCalled();
    expect(fixture.skills.getActivatedSkill).not.toHaveBeenCalled();
    expect(generation.history.recordCall).not.toHaveBeenCalled();
  });

  it('fails closed on a restore error without replaying the model', async () => {
    const { generation, input, model } = fixture;
    generation.history.restore.mockRejectedValueOnce(
      new Error('private history'),
    );
    const body = await (await call(messages, input)).text();
    expect(body).toContain(
      '"errorText":"工具或历史数据暂不可用，请重新确认权限"',
    );
    expect(body).not.toMatch(/private|text-delta|finish/);
    expect(generation.loadHistory).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '');
  });

  it('forwards HTTP cancellation to a pending skill read and never activates it', async () => {
    const { generation, input, skills, model } = fixture;
    const skill = { id: randomUUID(), version: 3 };
    generation.selection = { mode: 'fixed', skill, automatic: false };
    skills.loadSkill.mockImplementationOnce(
      async (_, _ref, _automatic, signal) => {
        await once(signal!, 'abort');
        throw new Error('private object read');
      },
    );
    const response = await call(messages, {
      ...input,
      skillId: skill.id,
      skillVersion: skill.version,
    });
    await vi.waitFor(() => expect(skills.loadSkill).toHaveBeenCalledOnce());
    await response.body!.cancel();
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', '', [
        expect.objectContaining({
          part: expect.objectContaining({
            data: { kind: 'tool', name: '读取技能', status: 'cancelled' },
          }),
        }),
      ]),
    );
    expect(skills.loadSkill.mock.calls[0][3]?.aborted).toBe(true);
    expect(skills.activateSkill).not.toHaveBeenCalled();
    expect(skills.getActivatedSkill).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('reports the instruction limit through the existing error frame before activation', async () => {
    const { generation, input, skills, model } = fixture;
    const skill = { id: randomUUID(), version: 3 };
    generation.selection = { mode: 'fixed', skill, automatic: false };
    skills.loadSkill.mockResolvedValue({
      ...skill,
      name: '原名',
      instructions: 'x'.repeat(16_001),
    });
    const response = await call(messages, {
      ...input,
      skillId: skill.id,
      skillVersion: skill.version,
    });
    const body = await response.text();
    expect(body).toContain('"errorText":"技能内容过长，请精简后重试"');
    expect(body).not.toMatch(/原名|xxxx|finish|text-delta/);
    expect(skills.activateSkill).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '', [
      expect.objectContaining({
        part: expect.objectContaining({
          data: { kind: 'tool', name: '读取技能', status: 'failed' },
        }),
      }),
    ]);
  });

  it('cancels shortlisting when the HTTP client leaves and never resumes the model', async () => {
    const { generation, input, shortlist, model } = fixture;
    shortlist.mockImplementationOnce(async (_, _content, signal) => {
      await once(signal, 'abort');
      signal.throwIfAborted();
      return [];
    });
    const response = await call(messages, input);
    await vi.waitFor(() => expect(shortlist).toHaveBeenCalledOnce());
    await response.body!.cancel();
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', ''),
    );
    expect(shortlist.mock.calls[0][2].aborted).toBe(true);
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('preserves ownership and conflict errors and maps unavailable preflight to safe JSON', async () => {
    const run = vi.spyOn(app.get(DeepAgentService), 'run');
    const { conversations, model, input } = fixture;
    conversations.listMessages.mockRejectedValueOnce(
      new BusinessException(ErrorCode.NOT_FOUND),
    );
    await json(await call(messages), 404, ErrorCode.NOT_FOUND);
    for (const [status, code] of [
      [401, ErrorCode.TOKEN_INVALID],
      [403, ErrorCode.FORBIDDEN],
      [404, ErrorCode.NOT_FOUND],
      [409, ErrorCode.CONFLICT],
    ] as const) {
      conversations.beginGeneration.mockRejectedValueOnce(
        new BusinessException(code),
      );
      await json(await call(messages, input), status, code);
    }
    expect(model.assertAvailable).not.toHaveBeenCalled();
    model.assertAvailable.mockImplementation(() => {
      throw new ModelError('unavailable');
    });
    await json(await call(messages, input), 503, ErrorCode.INTERNAL_ERROR);
    expect(run).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('returns existing answers as JSON without preflight or replay and throttles by user across conversations', async () => {
    const run = vi.spyOn(app.get(DeepAgentService), 'run');
    const { conversations, model, generation, input } = fixture;
    conversations.beginGeneration.mockResolvedValue({
      kind: 'duplicate',
      message: generation.message,
    });
    for (let i = 0; i < 10; i++) {
      const response = await call(messages, input);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const result = await json(response);
      expect(
        successResponseSchema(chatMessageSchema).parse(result).data,
      ).toEqual(generation.message);
    }
    await json(
      await call(base + '/' + randomUUID() + '/messages', input),
      429,
      ErrorCode.TOO_MANY_REQUESTS,
    );
    await json(await call(messages, input, '7'));
    expect(run).not.toHaveBeenCalled();
    expect(fixture.checkpoints.open).not.toHaveBeenCalled();
    expect(model.assertAvailable).not.toHaveBeenCalled();
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('sends retry input unchanged and streams SDK-validated chunks with the persisted ID', async () => {
    const run = vi.spyOn(app.get(DeepAgentService), 'run');
    const { generation, conversations, model, conversation } = fixture;
    const retry = { clientMessageId: randomUUID(), retryOf: randomUUID() };
    generation.selection = { mode: 'none' };
    const response = await call(messages, retry);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(response.headers.get('cache-control')).toBe(
      'no-store, no-transform',
    );
    expect(response.headers.get('x-request-id')).toBeTruthy();
    expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    const chunks = [];
    for await (const part of parseJsonEventStream({
      stream: response.body!,
      schema: uiMessageChunkSchema,
    })) {
      if (!part.success) throw part.error;
      chunks.push(part.value);
    }
    const { id } = generation.message;
    expect(chunks).toEqual([
      { type: 'start', messageId: id },
      { type: 'text-start', id },
      { type: 'text-delta', id, delta: '第一段' },
      { type: 'text-delta', id, delta: '\n第二段' },
      { type: 'text-end', id },
      { type: 'finish', finishReason: 'stop' },
    ]);
    expect(conversations.beginGeneration).toHaveBeenCalledWith(
      42,
      conversation.id,
      retry,
      expect.any(Function),
    );
    expect(model.assertAvailable).toHaveBeenCalledExactlyOnceWith(
      generation.reference,
    );
    expect(fixture.skills.listCandidates).not.toHaveBeenCalled();
    expect(fixture.shortlist).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledExactlyOnceWith({
      userId: 42,
      conversationId: conversation.id,
      persistSummary: true,
      subagents: true,
      assistantId: id,
      reference: generation.reference,
      report: {
        usage: expect.any(Function),
        modelDuration: expect.any(Function),
        subagentUsage: expect.any(Function),
        imagesUnsupported: expect.any(Function),
      },
      question: generation.question,
      previousAssistantId: generation.previousAssistantId,
      loadHistory: generation.loadHistory,
      history: generation.history,
      signal: expect.any(AbortSignal),
    });
    expect(model.streamStep).toHaveBeenCalledExactlyOnceWith({
      messages: [
        { role: 'user', content: 'previous' },
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: generation.question },
      ],
      signal: expect.any(AbortSignal),
      reference: generation.reference,
      report: {
        usage: expect.any(Function),
        imagesUnsupported: expect.any(Function),
      },
      tools: [expect.objectContaining({ name: 'task' })],
    });
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'completed',
      '第一段\n第二段',
    );
  });

  it('retries from the last confirmed turn when the graph succeeded but the business write failed', async () => {
    const { generation, input, model, conversations, checkpoints } = fixture;
    const confirmed = generation.message.id;
    const first = await call(messages, input);
    expect(await first.text()).toContain('"type":"finish"');
    expect(generation.history.restore).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.any(AbortSignal),
    );
    expect(generation.loadHistory).not.toHaveBeenCalled();
    const [previous] = await generation.history.restore.mock.results[0].value;
    const committed = {
      assistantId: confirmed,
      question: input.content,
      answer: '第一段\n第二段',
    };
    generation.history.restore.mockResolvedValue([
      previous,
      { ...committed, callIds: [] },
    ]);

    const next = { content: 'follow-up', clientMessageId: randomUUID() };
    const failed = randomUUID();
    generation.previousAssistantId = confirmed;
    generation.question = next.content;
    generation.selection = { mode: 'auto', content: next.content };
    generation.message = {
      ...generation.message,
      id: failed,
      parentId: randomUUID(),
      clientMessageId: next.clientMessageId,
    };
    model.streamStep.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'unconfirmed' } as const;
      yield { type: 'finish', finishReason: 'stop' } as const;
    });
    generation.finish.mockRejectedValueOnce(
      new Error('private database failure'),
    );
    const output = await (await call(messages, next)).text();
    expect(output).toContain('"type":"error"');
    expect(output).not.toMatch(/private|"type":"finish"/);
    expect(generation.finish.mock.calls.slice(-2)).toEqual([
      ['completed', 'unconfirmed'],
      ['failed', 'unconfirmed'],
    ]);
    const saved = await checkpoints.open.mock.results[1].value;
    expect(await saved.latest(failed)).toBeDefined();

    const retry = { clientMessageId: randomUUID(), retryOf: failed };
    generation.selection = { mode: 'none' };
    generation.message = {
      ...generation.message,
      id: randomUUID(),
      clientMessageId: retry.clientMessageId,
    };
    const retried = await (await call(messages, retry)).text();
    expect(retried).toContain('"type":"finish"');
    expect(generation.loadHistory).not.toHaveBeenCalled();
    const { assistantId, question, answer } = previous;
    const turns = [
      { assistantId, question, answer, calls: [] },
      { ...committed, calls: [] },
    ];
    expect(
      generation.history.restore.mock.calls.map(([candidate]) => candidate),
    ).toEqual([undefined, turns, turns]);
    expect(model.streamStep.mock.calls[2][0].messages).toEqual([
      { role: 'user', content: 'previous' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: input.content },
      { role: 'assistant', content: '第一段\n第二段' },
      { role: 'user', content: next.content },
    ]);

    const message = {
      ...generation.message,
      status: 'completed' as const,
      content: '第一段\n第二段',
    };
    conversations.beginGeneration.mockResolvedValueOnce({
      kind: 'duplicate',
      message,
    });
    expect((await json(await call(messages, retry))).data).toEqual(message);
    expect(checkpoints.open).toHaveBeenCalledTimes(3);
    expect(model.streamStep).toHaveBeenCalledTimes(3);
  });

  it('reports unavailable graph storage through a safe SSE error without a model call', async () => {
    const { checkpoints, input, generation, model } = fixture;
    checkpoints.open.mockRejectedValueOnce(
      new Error('private checkpointer failure'),
    );
    const response = await call(messages, input);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const body = await response.text();
    expect(body).toContain('"errorText":"回答服务暂不可用，请稍后重试"');
    expect(body).not.toMatch(/private|finish|90001/);
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith('failed', '');
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('keeps model errors inside SSE and does not disclose internal exception text', async () => {
    const { model, generation, input } = fixture;
    model.streamStep.mockImplementation(async function* () {
      yield { type: 'text-delta', delta: 'partial' } as const;
      throw new Error('private upstream detail');
    });
    const response = await call(messages, input);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const body = await response.text();
    expect(body).toContain('"type":"error"');
    expect(body).not.toMatch(
      /private upstream detail|"type":"finish"|"requestId"/,
    );
    expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
      'failed',
      'partial',
    );
  });

  it('aborts a pending upstream read as soon as the client leaves after the first delta', async () => {
    const { model, generation, input } = fixture;
    model.streamStep.mockImplementation(async function* ({ signal }) {
      yield { type: 'text-delta', delta: 'partial' } as const;
      await once(signal, 'abort');
      throw new ModelError('aborted');
    });
    const response = await call(messages, input);
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let text = '';
    while (!text.includes('partial')) {
      const result = await reader.read();
      if (result.done) throw new Error('Missing first delta');
      text += result.value;
    }
    expect(generation.finish).not.toHaveBeenCalled();
    await reader.cancel(new Error('private disconnect detail'));
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith(
        'stopped',
        'partial',
      ),
    );
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
    expect(generation.checkpoint).toHaveBeenCalledExactlyOnceWith('partial');
  });

  it('closes an accepted placeholder if the socket is already gone when admission resolves', async () => {
    const { conversations, model, generation, input } = fixture;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    conversations.beginGeneration.mockImplementationOnce(async () => {
      await gate;
      return generation;
    });
    const abort = new AbortController();
    const request = once(app.getHttpServer(), 'request');
    const pending = call(messages, input, '42', { signal: abort.signal }).catch(
      (error: unknown) => error,
    );
    const [, res] = (await request) as [unknown, ServerResponse];
    const closed = once(res, 'close');
    await vi.waitFor(() =>
      expect(conversations.beginGeneration).toHaveBeenCalledOnce(),
    );
    abort.abort();
    await closed;
    release();
    await pending;
    await vi.waitFor(() =>
      expect(generation.finish).toHaveBeenCalledExactlyOnceWith('stopped', ''),
    );
    expect(model.streamStep).not.toHaveBeenCalled();
    expect(fixture.skills.listCandidates).not.toHaveBeenCalled();
    expect(fixture.shortlist).not.toHaveBeenCalled();
  });

  it('documents bearer auth, the strict alternative inputs, both success types and JSON errors', () => {
    const { paths } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    const path = base + '/{id}/messages';
    const create = paths[base].post!;
    const send = paths[path].post!;
    const get = paths[base + '/{id}'].get!;
    const update = paths[base + '/{id}'].patch!;
    const remove = paths[base + '/{id}'].delete!;
    for (const operation of [
      paths[base].get!,
      paths[base].post!,
      get,
      update,
      remove,
      paths[path].get!,
      send,
    ]) {
      expect(operation.security).toEqual([{ bearer: [] }]);
    }
    expect(paths[base].get!.parameters).toContainEqual(
      expect.objectContaining({
        name: 'search',
        in: 'query',
        required: false,
        schema: expect.objectContaining({ type: 'string', maxLength: 200 }),
      }),
    );
    expect(get.operationId).toBe('getConversation');
    expect(create.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: z.toJSONSchema(createConversationSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
        },
      },
    });
    expect(create.responses[409]).toBeDefined();
    expect(get.responses[200]).toEqual(update.responses[200]);
    expect(get.responses[404]).toBeDefined();
    expect(update.operationId).toBe('updateConversation');
    expect(update.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: z.toJSONSchema(updateConversationSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
        },
      },
    });
    expect(remove.operationId).toBe('deleteConversation');
    expect(remove.requestBody).toBeUndefined();
    for (const [operation, schema] of [
      [create, conversationSchema],
      [update, conversationSchema],
      [remove, z.null()],
    ] as const) {
      expect(operation.responses[200]).toMatchObject({
        content: {
          'application/json': {
            schema: z.toJSONSchema(successResponseSchema(schema), {
              target: 'openapi-3.0',
            }),
          },
        },
      });
      for (const status of [400, 401, 403, 404, 500])
        expect(operation.responses[status]).toBeDefined();
    }
    expect(remove.responses[409]).toBeDefined();
    expect(send.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: z.toJSONSchema(sendMessageSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
        },
      },
    });
    expect(send.responses[200]).toMatchObject({
      content: {
        'text/event-stream': { schema: { type: 'string' } },
        'application/json': {
          schema: z.toJSONSchema(successResponseSchema(chatMessageSchema), {
            target: 'openapi-3.0',
          }),
        },
      },
    });
    for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
      expect(send.responses[status]).toMatchObject({
        content: {
          'application/json': {
            schema: { properties: { requestId: { type: 'string' } } },
          },
        },
      });
    }
  });
});
