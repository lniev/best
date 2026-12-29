import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zevEndpoint } from '../../../../../src/modules/agent/decision/zev-client.js';
import { ZevService } from '../../../../../src/modules/agent/decision/zev.service.js';

const key = 'synthetic-score-key';
const path = '/gateway/team/v2/score/';
const content = '请帮忙撰写一篇推文';

function catalog(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'db-id-' + i,
    name: '技能 ' + i,
    description: '简介 ' + i,
    slug: 'private-slug-' + i,
    version: 123456,
  }));
}

type Body = {
  model: string;
  state: string;
  questions: Record<
    string,
    {
      type: string;
      instructions: string;
      criteria: string[];
    }
  >;
};

function result(body: Body, best = '') {
  return {
    model: body.model,
    answers: Object.fromEntries(
      Object.keys(body.questions)
        .reverse()
        .map((id) => [
          id,
          { type: 'score', score: id === best ? 3.84 : 1.75, confidence: 0.5 },
        ]),
    ),
  };
}

describe('ZevService', () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let calls: number;
  let controller: AbortController;

  beforeEach(async () => {
    controller = new AbortController();
    calls = 0;
    server = createServer(() => {
      calls++;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    origin = 'http://127.0.0.1:' + address.port;
    vi.stubEnv('ZLEAP_API_URL', origin + path);
    vi.stubEnv('ZLEAP_API_KEY', key);
    vi.stubEnv('ZLEAP_MODEL', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    const logged = [console.log, console.warn, console.error].some(
      (fn) => vi.mocked(fn).mock.calls.length > 0,
    );
    vi.restoreAllMocks();
    expect(logged).toBe(false);
  });

  async function receive() {
    const [request, response] = (await once(server, 'request')) as [
      IncomingMessage,
      ServerResponse,
    ];
    const closed = once(response, 'close');
    const raw = await text(request);
    response.setHeader('Content-Type', 'application/json');
    return { request, response, closed, raw, body: JSON.parse(raw) as Body };
  }

  function rank(count = 11, message = content) {
    return new ZevService().shortlist(
      catalog(count),
      message,
      controller.signal,
    );
  }

  it.each([0, 1, 10])(
    'passes through %i eligible summaries without HTTP',
    async (n) => {
      const summaries = catalog(n);
      const selected = await new ZevService().shortlist(
        summaries,
        content,
        controller.signal,
      );
      expect(selected).toEqual(summaries);
      selected.forEach((item, i) => expect(item).toBe(summaries[i]));
      expect(calls).toBe(0);
    },
  );

  it('posts only the bounded, redacted text and uniform score questions for 11', async () => {
    const summaries = catalog(11).map((item) => ({
      ...item,
      name: item.name + ' person@example.invalid',
      description: item.description + ' 13800138000 Bearer hiddenValue ' + key,
      instructions: 'forbidden-body',
      userId: 'forbidden-owner',
      model: 'forbidden-override',
      apiUrl: 'forbidden-host',
    }));
    const message = [
      content,
      key,
      'api_key=secret-text',
      'authorization: Bearer secret',
      'token: abc123',
      'https://host.invalid/secret',
      '/Users/alice/private',
      '6de08650-7810-441a-95e8-ec71ccd37360',
      '密码：敏感内容',
      '127.0.0.1',
      'JWT_SECRET=xyz',
      'API key is aTestValue',
    ].join('\n');
    const pending = new ZevService().shortlist(
      summaries,
      message,
      controller.signal,
    );
    const { request, response, body, raw } = await receive();
    expect(request.method).toBe('POST');
    expect(request.url).toBe(path);
    expect(request.headers.authorization === 'Bearer ' + key).toBe(true);
    expect(request.headers['content-type']).toBe('application/json');
    expect(Object.keys(body).sort()).toEqual(['model', 'questions', 'state']);
    expect(body.model).toBe('Zev-1');
    expect(body.state).toBe(content);
    expect(Object.keys(body.questions)).toEqual(
      summaries.map((_, i) => 'q' + i),
    );
    expect(body.questions.q0.criteria).toHaveLength(5);
    for (const [i, q] of Object.values(body.questions).entries()) {
      expect(q).toEqual({
        type: 'score',
        instructions: expect.stringContaining('技能 ' + i),
        criteria: body.questions.q0.criteria,
      });
      expect(q.instructions).toContain('简介 ' + i);
    }
    expect(raw).not.toMatch(
      /db-id|private-slug|123456|forbidden|hiddenValue|example\.invalid|13800138000/,
    );
    expect(raw.includes(key)).toBe(false);
    response.end(JSON.stringify(result(body, 'q10')));
    const selected = await pending;
    expect(selected).toEqual([summaries[10], ...summaries.slice(0, 9)]);
    expect(selected[0]).toBe(summaries[10]);
    expect(calls).toBe(1);
  });

  it('uses one custom model across all serial batches, ranking the tail globally and breaking ties by input order', async () => {
    const model = 'compatible/score-v2:latest';
    vi.stubEnv('ZLEAP_MODEL', model);
    const summaries = catalog(53);
    const pending = new ZevService().shortlist(
      summaries,
      content,
      controller.signal,
    );
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { request, response, body } = await receive();
      expect(calls).toBe(i + 1);
      expect(request.url).toBe(path);
      expect(request.headers.authorization === 'Bearer ' + key).toBe(true);
      expect(body.model).toBe(model);
      expect(body.state).toBe(content);
      expect(Object.keys(body.questions).length).toBeLessThanOrEqual(16);
      ids.push(...Object.keys(body.questions));
      vi.stubEnv('ZLEAP_MODEL', 'wrong-model');
      vi.stubEnv('ZLEAP_API_KEY', 'other-secret');
      vi.stubEnv('ZLEAP_API_URL', origin + '/wrong-path');
      response.end(JSON.stringify(result(body, 'q52')));
    }
    expect(ids).toEqual(summaries.map((_, i) => 'q' + i));
    expect(await pending).toEqual([summaries[52], ...summaries.slice(0, 9)]);
    expect(calls).toBe(4);
  });

  it('keeps overlapping turns and their cancellations isolated', async () => {
    const service = new ZevService();
    const first = service.shortlist(catalog(11), content, controller.signal);
    const one = await receive();
    const summaries = catalog(11).map((item) => ({
      ...item,
      name: '另一组' + item.name,
    }));
    const second = service.shortlist(
      summaries,
      '起草邮件',
      new AbortController().signal,
    );
    const two = await receive();
    expect(one.raw).not.toContain('另一组');
    expect(two.raw).not.toContain(content);
    expect(two.body.state).toBe('起草邮件');
    expect(two.body.questions.q0.instructions).toContain('另一组');
    controller.abort();
    await expect(first).rejects.toBe(controller.signal.reason);
    await one.closed;
    two.response.end(JSON.stringify(result(two.body, 'q10')));
    expect((await second)[0]).toBe(summaries[10]);
    expect(calls).toBe(2);
  });

  it('bounds state, summary and serialized request sizes', async () => {
    const summaries = catalog(16).map((item) => ({
      ...item,
      name: '甲'.repeat(80),
      description: '乙'.repeat(500),
    }));
    const pending = new ZevService().shortlist(
      summaries,
      '丙'.repeat(16000),
      controller.signal,
    );
    const { body, raw, response } = await receive();
    expect(body.state).toHaveLength(1000);
    expect(body.questions.q0.instructions).not.toContain('乙'.repeat(241));
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(32 * 1024);
    response.end(JSON.stringify(result(body)));
    expect(await pending).toHaveLength(10);
  });

  it('defaults only an unset URL to the official complete endpoint', () => {
    vi.stubEnv('ZLEAP_API_URL', undefined);
    expect(zevEndpoint()?.href).toBe('https://api.zleap.com/v1/systemone');
    vi.stubEnv('ZLEAP_API_URL', 'https://example.invalid/gateway/score');
    expect(zevEndpoint()?.href).toBe('https://example.invalid/gateway/score');
  });

  it('rejects malformed, insecure or credential-bearing endpoints without connecting', () => {
    for (const url of [
      '',
      'invalid',
      'https:///host',
      'http://127.0.0.1.example.invalid',
      'ftp://localhost',
      'https://user:pw@host',
      'https://@host',
      'https://host\\path',
      origin + '?token=private',
      origin + '#',
      origin + '/bad\npath',
      origin + '/bad%zz',
      origin + '/a/%2e%2e/b',
    ]) {
      vi.stubEnv('ZLEAP_API_URL', url);
      expect(zevEndpoint()).toBeUndefined();
    }
  });

  it('degrades without a usable key, model, message or summary', async () => {
    for (const invalid of [undefined, ' ', 'bad\nheader']) {
      vi.stubEnv('ZLEAP_API_KEY', invalid);
      expect(await rank()).toEqual([]);
    }
    vi.stubEnv('ZLEAP_API_KEY', key);
    for (const invalid of [
      '',
      'two words',
      'bad\nmodel',
      'a'.repeat(201),
      key,
    ]) {
      vi.stubEnv('ZLEAP_MODEL', invalid);
      expect(await rank()).toEqual([]);
    }
    vi.stubEnv('ZLEAP_MODEL', 'Zev-1');
    expect(await rank(11, 'Bearer secret')).toEqual([]);
    expect(await rank(11, 'abc@example.invalid')).toEqual([]);
    const summaries = catalog(11);
    summaries[0].name = key;
    summaries[0].description = '';
    expect(
      await new ZevService().shortlist(summaries, content, controller.signal),
    ).toEqual([]);
    expect(calls).toBe(0);
  });

  it.each([307, 429, 500, 503])(
    'does not redirect, retry or use partial scores on HTTP %i',
    async (status) => {
      const pending = rank(50);
      const first = await receive();
      first.response.end(JSON.stringify(result(first.body)));
      const second = await receive();
      second.response.writeHead(status, { Location: origin + '/redirect' });
      second.response.end(key);
      expect(await pending).toEqual([]);
      expect(calls).toBe(2);
    },
  );

  it.each([
    'missing',
    'unknown',
    'wrong type',
    'string',
    'null',
    'overflow',
    'negative',
    'out of range',
    'wrong model',
    'error',
    'bad JSON',
    'oversized',
    'disconnect',
  ])('discards all scores on %s in a later batch', async (failure) => {
    vi.stubEnv('ZLEAP_MODEL', 'custom-score');
    const pending = rank(49);
    const first = await receive();
    first.response.end(JSON.stringify(result(first.body)));
    const { body, response } = await receive();
    const data = result(body);
    const answer = data.answers.q16;
    switch (failure) {
      case 'missing':
        delete data.answers.q16;
        break;
      case 'unknown':
        delete data.answers.q16;
        data.answers.other = answer;
        break;
      case 'wrong type':
        answer.type = 'choice';
        break;
      case 'string':
        Object.assign(answer, { score: '1.75' });
        break;
      case 'null':
        Object.assign(answer, { score: null });
        break;
      case 'negative':
        answer.score = -1;
        break;
      case 'out of range':
        answer.score = 4.1;
        break;
      case 'wrong model':
        data.model = 'Zev-1';
        break;
      case 'error':
        Object.assign(data, { error: key });
        break;
      case 'bad JSON':
        response.end('{' + key);
        break;
      case 'oversized':
        response.end(JSON.stringify(data) + ' '.repeat(65536));
        break;
      case 'overflow':
        response.end(JSON.stringify(data).replace('1.75', '1e999'));
        break;
      case 'disconnect':
        response.destroy();
        break;
    }
    if (!response.writableEnded && !response.destroyed)
      response.end(JSON.stringify(data));
    expect(await pending).toEqual([]);
    expect(calls).toBe(2);
  });

  it('uses one deadline across batches and closes a stalled response', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = rank(50);
    const first = await receive();
    vi.advanceTimersByTime(7000);
    first.response.end(JSON.stringify(result(first.body)));
    const second = await receive();
    second.response.write('{');
    vi.advanceTimersByTime(1000);
    expect(await pending).toEqual([]);
    await second.closed;
    expect(calls).toBe(2);
  });

  it('gives external cancellation priority when the deadline also expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = rank(50);
    const { closed } = await receive();
    const reason = new Error('stop');
    vi.advanceTimersByTime(8000);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await closed;
    expect(calls).toBe(1);
  });

  it('honors pre-cancellation even on the short path', async () => {
    const reason = new Error('stop');
    controller.abort(reason);
    await expect(rank(1)).rejects.toBe(reason);
    await expect(rank()).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it('propagates external cancellation and stops in-flight work before another batch', async () => {
    const reason = new Error('stop');
    const pending = rank(50);
    const { closed } = await receive();
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await closed;
    expect(calls).toBe(1);
  });
});
