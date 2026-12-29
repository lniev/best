import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpClient } from '@best/mcp-client';
import { modern, legacy } from '../service.fixture.js';
import { memory, pipe } from '../transport.fixture.js';

const signal = new AbortController().signal;

test('silent stdio probe falls back only before initialization and discards its delayed reply', async () => {
  let stale;
  const transport = pipe(
    '',
    (msg, reply) => {
      if (msg.method === 'server/discover') {
        stale = reply;
        return;
      }
      if (msg.method === 'initialize')
        transport.stdout.write(JSON.stringify(stale) + '\n');
      return reply;
    },
    legacy,
  );
  const client = createMcpClient(transport, { timeoutMs: 900 });
  const snapshot = await client.discover(signal);
  assert.equal(snapshot.protocolVersion, legacy);
  assert.equal(snapshot.tools.length, 2);
  assert.deepEqual(
    transport.records.map((m) => m.method),
    [
      'server/discover',
      'notifications/cancelled',
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/list',
    ],
  );
  await client.close();
});

test('cancelling initialization never sends a legacy cancel or switches versions', async () => {
  const started = Promise.withResolvers();
  const transport = pipe(
    '',
    () => {
      started.resolve();
      return;
    },
    legacy,
  );
  const client = createMcpClient(transport, { protocolVersion: legacy });
  const controller = new AbortController();
  const result = client.discover(controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(result, { message: 'cancelled' });
  assert.deepEqual(
    transport.records.map((m) => m.method),
    ['initialize'],
  );
  await client.close();
});

test('rejects nonempty acknowledgement and session replacement during a legacy exchange', async () => {
  for (const scenario of ['nonempty', 'changed']) {
    const transport = memory(legacy, '', (msg, reply) => {
      if (msg.method === 'initialize')
        return Response.json(reply, {
          headers: { 'mcp-session-id': 'initial' },
        });
      if (msg.method === 'notifications/initialized' && scenario === 'nonempty')
        return new Response('{}', { status: 202 });
      if (msg.method === 'tools/list')
        return Response.json(reply, { headers: { 'mcp-session-id': 'other' } });
      return reply;
    });
    const client = createMcpClient(transport, { protocolVersion: legacy });
    await assert.rejects(client.discover(signal), { message: 'unavailable' });
    await client.close();
  }
});

test('invalid options, cancelled starts, repeated close and a failing adapter close do not leak exceptions', async () => {
  const transport = memory(modern);
  for (const timeoutMs of [0, 0.5, 60001, NaN]) {
    assert.throws(() => createMcpClient(transport, { timeoutMs }), {
      message: 'invalid',
    });
  }
  assert.throws(
    () => createMcpClient(transport, { protocolVersion: 'unknown' }),
    { message: 'invalid' },
  );
  const client = createMcpClient(transport);
  await assert.rejects(client.discover(AbortSignal.abort('PRIVATE')), {
    message: 'cancelled',
  });
  assert.equal(transport.records.length, 0);
  await Promise.all([client.close(), client.close()]);
  assert.equal(transport.closes, 1);
  const broken = createMcpClient({
    ...transport,
    async close() {
      throw new Error('PRIVATE');
    },
  });
  await assert.rejects(broken.close(), { message: 'unavailable' });
});
