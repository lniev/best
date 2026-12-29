import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpClient } from '@best/mcp-client';
import { modern } from '../service.fixture.js';
import { memory, pipe, invocation } from '../transport.fixture.js';

const signal = new AbortController().signal;
const sse = (data) =>
  new Response(data, { headers: { 'content-type': 'text/event-stream' } });
const json = (data) =>
  new Response(data, { headers: { 'content-type': 'application/json' } });
test('JSON and SSE reject duplicate escaped keys, malformed UTF-8, deep nesting, incomplete frames and duplicate results', async () => {
  for (const make of [
    () => json('{"jsonrpc":"2.0","id":1,"\\u0069d":1,"result":{}}'),
    () => json(Buffer.from([0xc3, 0x28])),
    () => json('['.repeat(10000) + ']'.repeat(10000)),
    () => json(' '.repeat(512 * 1024 + 1)),
    () => sse('data: {"jsonrpc":"2.0","id":1,"result":{}}\n'),
    () =>
      sse(
        'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
      ),
    () => sse('event: transfer\ndata: {}\n\n'),
    (reply) => sse(('data: ' + JSON.stringify(reply) + '\n\n').repeat(2)),
    (reply) => sse('data: ' + JSON.stringify({ ...reply, id: '1' }) + '\n\n'),
    (reply) =>
      json(
        JSON.stringify({
          ...reply,
          error: { code: -32602, message: 'SECRET' },
        }),
      ),
    (reply) =>
      new Response(JSON.stringify(reply), {
        headers: { 'content-type': 'text/html' },
      }),
    (reply) =>
      Response.json(reply, { headers: { 'mcp-session-id': 'unexpected' } }),
  ]) {
    const client = createMcpClient(
      memory(modern, '', (_msg, reply) => make(reply)),
    );
    await assert.rejects(client.discover(signal), { message: 'unavailable' });
    await client.close();
  }
});

test('streaming SSE accepts progress and fragmented UTF-8, closes at first final response and never reconnects', async () => {
  let cancelled = 0;
  const wire = memory(modern, '', (_msg, reply) => {
    const progress = {
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: 1, progress: 0 },
    };
    const text =
      'retry: 50\r\n: comment\r\ndata: ' +
      JSON.stringify(progress) +
      '\r\n\r\n' +
      'id: fixture\r\ndata: ' +
      JSON.stringify({
        ...reply,
        result: { ...reply.result, _meta: { note: '中' } },
      }) +
      '\r\n\r\n';
    const bytes = Buffer.from(text);
    let index = 0;
    return sse(
      new ReadableStream({
        pull(controller) {
          if (index < bytes.length)
            controller.enqueue(bytes.subarray(index, ++index));
        },
        cancel() {
          cancelled++;
        },
      }),
    );
  });
  const client = createMcpClient(wire);
  const { tools } = await client.discover(signal);
  await client.call(tools[0], invocation(), signal);
  assert.equal(cancelled, 4);
  assert.equal(wire.records.length, 4);
  await client.close();
});

test('an open SSE body cannot swallow cancellation', async () => {
  const opened = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const wire = memory(modern, '', (msg, reply) =>
    msg.method !== 'tools/call'
      ? reply
      : sse(
          new ReadableStream({
            pull() {
              opened.resolve();
            },
            cancel() {
              stopped.resolve();
            },
          }),
        ),
  );
  const client = createMcpClient(wire);
  const { tools } = await client.discover(signal);
  const controller = new AbortController();
  const pending = client.call(tools[0], invocation(), controller.signal);
  await opened.promise;
  controller.abort();
  await assert.rejects(pending, { message: 'cancelled' });
  await stopped.promise;
  await client.close();
  assert.equal(wire.records.length, 4);
});

test('stdio rejects unmatched IDs, reverse calls, malformed and overlong unterminated lines', async () => {
  for (const invalid of [
    Buffer.alloc(512 * 1024 + 1, 32),
    Buffer.from([0xfe, 0xff, 10]),
    Buffer.from('{"jsonrpc":"2.0",\r"id":1,"result":{}}\n'),
    { jsonrpc: '2.0', id: 1, method: 'roots/list' },
    { jsonrpc: '2.0', id: 2, result: {} },
    { jsonrpc: '2.0', id: 1, error: { code: -32022, message: 'unsupported' } },
  ]) {
    const wire = pipe('', () => invalid);
    const client = createMcpClient(wire);
    await assert.rejects(client.discover(signal), { message: 'unavailable' });
    assert.equal(wire.records.length, 1);
    await client.close();
  }
});
