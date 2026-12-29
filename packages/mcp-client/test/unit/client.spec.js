import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAppMcpClient,
  createSubscriptionMcpClient,
  createMcpClient,
  McpClientError,
} from '@best/mcp-client';
import { legacy, modern } from '../service.fixture.js';
import {
  httpTransport,
  processTransport,
  memory,
  pipe,
  invocation,
} from '../transport.fixture.js';

const signal = new AbortController().signal;
const rejects = (work, reason = 'unavailable') =>
  assert.rejects(
    work,
    (error) =>
      error instanceof McpClientError &&
      error.message === reason &&
      error.reason === reason &&
      !error.cause,
  );

test('subscription client rejects stdio, requires pinned HTTP, and keeps local IDs off the wire', async (t) => {
  for (const [transport, protocol] of [
    [pipe(), modern],
    [memory(), 'auto'],
  ]) {
    assert.throws(
      () => createSubscriptionMcpClient(transport, protocol),
      McpClientError,
    );
    assert.equal(transport.records.length, 0);
  }
  const wire = memory(modern);
  const subscription = createSubscriptionMcpClient(wire, modern);
  t.after(() => subscription.close());
  const [, tool] = (await subscription.discover(signal)).tools;
  const turn = invocation({ metres: 2 });
  const { conversationId, assistantId, ...common } = turn;
  const request = {
    ...common,
    subscriptionId: conversationId,
    runId: assistantId,
  };
  await rejects(subscription.call(tool, turn, signal), 'invalid');
  await rejects(
    subscription.call(tool, { ...common, kind: 'app' }, signal),
    'invalid',
  );
  await rejects(
    subscription.call(tool, { ...request, arguments: { metres: -1 } }, signal),
    'invalid',
  );
  assert.deepEqual(await subscription.call(tool, request, signal), {
    callId: request.callId,
    output: { centimetres: 200 },
  });
  await rejects(subscription.call(tool, request, signal), 'denied');
  const calls = wire.records.filter(({ msg }) => msg.method === 'tools/call');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].msg.params.arguments, { metres: 2 });
  assert.deepEqual(Object.keys(calls[0].msg.params).sort(), [
    '_meta',
    'arguments',
    'name',
  ]);
});

for (const version of [modern, legacy]) {
  for (const make of [processTransport, httpTransport]) {
    test(
      make.name +
        ' auto-negotiates ' +
        version +
        ' with paged discovery and real byte boundaries',
      async (t) => {
        const transport = await make(version);
        const client = createMcpClient(transport);
        t.after(() => client.close());
        const snapshot = await client.discover(signal);
        assert.equal(snapshot.protocolVersion, version);
        assert.deepEqual(
          snapshot.tools.map((tool) => tool.wireName),
          ['clock', 'convert'],
        );
        assert.deepEqual(snapshot.unsupported, []);
        const [clock, convert] = snapshot.tools;
        const first = invocation();
        const second = invocation({ metres: 1.25 });
        assert.deepEqual(await client.call(clock, first, signal), {
          callId: first.callId,
          output: { utc: new Date(0).toISOString() },
        });
        assert.deepEqual(await client.call(convert, second, signal), {
          callId: second.callId,
          output: { centimetres: 125 },
        });
        assert.deepEqual(
          transport.messages.map((m) => m.method),
          [
            'server/discover',
            ...(version === legacy
              ? ['initialize', 'notifications/initialized']
              : []),
            'tools/list',
            'tools/list',
            'tools/call',
            'tools/call',
          ],
        );
        const ids = transport.messages.filter((m) => m.id).map((m) => m.id);
        assert.equal(new Set(ids).size, ids.length);
        const sent = JSON.stringify(transport.messages);
        for (const privateId of [
          first.callId,
          second.toolId,
          second.serviceId,
          second.assistantId,
        ]) {
          assert.equal(sent.includes(privateId), false);
        }
        await client.close();
        await rejects(client.call(convert, invocation(), signal));
      },
    );
  }
}

test('explicit legacy skips probing and auto mode never falls back after a modern error or auth wall', async () => {
  const wire = memory(legacy);
  const pinned = createMcpClient(wire, { protocolVersion: legacy });
  await pinned.discover(signal);
  assert.equal(wire.records[0].msg.method, 'initialize');
  await pinned.close();
  for (const status of [400, 401, 403, 500, 302]) {
    for (const code of [-32020, -32021, -32022]) {
      const transport = memory(modern, '', (msg) =>
        Response.json(
          { jsonrpc: '2.0', id: msg.id, error: { code, message: 'PRIVATE' } },
          { status },
        ),
      );
      const client = createMcpClient(transport);
      await rejects(
        client.discover(signal),
        [401, 403].includes(status) ? 'denied' : 'unavailable',
      );
      assert.equal(transport.records.length, 1);
      await client.close();
    }
  }
  const strict = memory(legacy);
  const client = createMcpClient(strict, { protocolVersion: modern });
  await rejects(client.discover(signal));
  assert.equal(strict.records.length, 1);
  await client.close();
});

test('empty 400 probe is legacy-compatible, malformed success and missing modern cache fields are rejected', async () => {
  const old = memory(legacy, '', (msg, response) =>
    msg.method === 'server/discover'
      ? new Response(null, { status: 400 })
      : response,
  );
  const client = createMcpClient(old);
  assert.equal((await client.discover(signal)).protocolVersion, legacy);
  await client.close();
  for (const field of [
    'cacheScope',
    'ttlMs',
    'resultType',
    'capabilities',
    'supportedVersions',
  ]) {
    const transport = memory(modern, '', (_msg, reply) => {
      delete reply.result[field];
      return reply;
    });
    const broken = createMcpClient(transport);
    await rejects(broken.discover(signal));
    assert.equal(transport.records.length, 1);
    await broken.close();
  }
});

test('discovery publishes no partial snapshot on duplicate, cyclic, stale or oversized pages', async () => {
  for (const fault of [
    'cycle',
    'duplicate',
    'wrong-id',
    'no-tools',
    'version',
    'many',
    'endless',
  ]) {
    const wire = memory(modern, fault, (msg, reply) => {
      if (msg.method === 'tools/list' && fault === 'many')
        reply.result.tools = Array(257).fill(reply.result.tools[0]);
      if (msg.method === 'tools/list' && fault === 'endless') {
        reply.result.tools = [];
        reply.result.nextCursor = 'cursor-' + msg.id;
      }
      return reply;
    });
    let changes = 0;
    const client = createMcpClient(wire, {
      onInvalidated() {
        changes++;
      },
    });
    await rejects(client.discover(signal));
    await rejects(client.discover(signal));
    assert.equal(changes, 1);
    await client.close();
    assert.equal(wire.closes, 1);
  }
});

test('only exact current tool handles are usable and a call ID cannot be retried', async () => {
  const wire = memory();
  const client = createMcpClient(wire);
  const first = await client.discover(signal);
  const next = await client.discover(signal);
  const call = invocation({ metres: 7 });
  const tool = next.tools[1];
  assert.equal(first.tools[1].definitionHash, tool.definitionHash);
  for (const invalid of [first.tools[1], { ...tool }, null])
    await rejects(client.call(invalid, call, signal), 'denied');
  for (const args of [
    { metres: '7' },
    { metres: 7, extra: 1 },
    { metres: -2 },
    { metres: 2000 },
    { token: 'fake' },
  ]) {
    await rejects(client.call(tool, invocation(args), signal), 'invalid');
  }
  const result = await client.call(tool, call, signal);
  assert.equal(result.output.centimetres, 700);
  await rejects(client.call(tool, call, signal), 'denied');
  assert.equal(
    wire.records.filter((x) => x.msg.method === 'tools/call').length,
    1,
  );
  await client.close();
});

test('rejects tool errors, interaction, schema drift and unapproved outputs with fixed failures and no retry', async () => {
  for (const fault of [
    'interactive',
    'output',
    'error',
    'rpc',
    'secret',
    'huge',
    'missing',
    'mismatch',
    'drop',
  ]) {
    const wire = memory(modern, fault, (msg, reply) => {
      if (msg.method !== 'tools/call') return reply;
      if (fault === 'rpc')
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32022, message: 'PRIVATE' },
        };
      if (fault === 'secret')
        reply.result.structuredContent = { credential: 'PRIVATE' };
      if (fault === 'huge')
        reply.result.structuredContent = { utc: 'a'.repeat(9000) };
      if (fault === 'missing') delete reply.result.structuredContent;
      if (fault === 'mismatch') reply.id++;
      if (fault === 'drop') throw new Error('PRIVATE');
      return reply;
    });
    const client = createMcpClient(wire);
    const [clock] = (await client.discover(signal)).tools;
    const call = invocation();
    await rejects(
      client.call(clock, call, signal),
      fault === 'error' ? 'execution' : 'unavailable',
    );
    await rejects(
      client.call(clock, call, signal),
      fault === 'error' ? 'denied' : 'unavailable',
    );
    assert.equal(
      wire.records.filter((x) => x.msg.method === 'tools/call').length,
      1,
    );
    await client.close();
  }
});

test('cancellation and close win over unresolved HTTP adapters, deny overlapping work and discard late results', async () => {
  for (const version of [modern, legacy]) {
    for (const action of ['abort', 'close', 'timeout']) {
      const start = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const wire = memory(version, '', (msg, reply, operation) => {
        if (msg.method !== 'tools/call') return reply;
        start.resolve(operation);
        return gate.promise.then(() => reply);
      });
      const client = createMcpClient(wire, {
        timeoutMs: action === 'timeout' ? 100 : 2000,
      });
      const [clock] = (await client.discover(signal)).tools;
      const controller = new AbortController();
      const pending = client.call(clock, invocation(), controller.signal);
      const operation = await start.promise;
      await rejects(client.discover(signal));
      await rejects(client.call(clock, invocation(), signal));
      if (action === 'abort') controller.abort('PRIVATE');
      if (action === 'close') void client.close();
      await rejects(
        pending,
        action === 'abort'
          ? 'cancelled'
          : action === 'timeout'
            ? 'timeout'
            : 'unavailable',
      );
      assert.equal(operation.aborted, true);
      gate.resolve();
      await client.close();
      assert.equal(wire.closes, 1);
      const sent = wire.records.map((x) => x.msg);
      const calls = sent.filter((m) => m.method === 'tools/call');
      assert.equal(calls.length, 1);
      assert.deepEqual(
        sent
          .filter((m) => m.method === 'notifications/cancelled')
          .map((m) => m.params.requestId),
        version === legacy ? [calls[0].id] : [],
      );
    }
  }
});

test('stdio accepts no unsolicited method, cancels on timeout, and dispatches no call after list_changed', async () => {
  const wire = pipe('slow');
  const client = createMcpClient(wire, { timeoutMs: 100 });
  const [clock] = (await client.discover(signal)).tools;
  await rejects(client.call(clock, invocation(), signal), 'timeout');
  assert.equal(wire.records.at(-1).method, 'notifications/cancelled');
  assert.equal(wire.records.at(-1).params.requestId, wire.records.at(-2).id);
  await client.close();
  for (const action of ['change', 'disconnect', 'reverse']) {
    const peer = pipe();
    const invalid = Promise.withResolvers();
    const other = createMcpClient(peer, {
      onInvalidated: () => invalid.resolve(),
    });
    const tool = (await other.discover(signal)).tools[0];
    if (action === 'change')
      peer.stdout.write(
        '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n',
      );
    if (action === 'reverse')
      peer.stdout.write(
        '{"jsonrpc":"2.0","id":4,"method":"sampling/createMessage"}\n',
      );
    if (action === 'disconnect') peer.stdout.end();
    await invalid.promise;
    await rejects(other.call(tool, invocation(), signal));
    assert.equal(
      peer.records.some((m) => m.method === 'tools/call'),
      false,
    );
    await other.close();
  }
});

test('application clients reject stdio and require a pinned remote protocol', () => {
  for (const [transport, version] of [
    [pipe(), modern],
    [memory(), 'auto'],
    [memory(), undefined],
  ]) {
    assert.throws(
      () => createAppMcpClient(transport, version),
      (error) => error instanceof McpClientError && error.reason === 'invalid',
    );
    assert.equal(transport.records.length, 0);
  }
});

for (const version of [modern, legacy]) {
  test(
    'keeps application and conversation calls separate on ' + version,
    async (t) => {
      const wire = memory(version);
      const app = createAppMcpClient(wire, version);
      const chat = createMcpClient(memory(version));
      t.after(() => Promise.all([app.close(), chat.close()]));
      const tool = (await app.discover(signal)).tools[1];
      const other = (await chat.discover(signal)).tools[1];
      const turn = invocation({ metres: 2 });
      const request = {
        kind: 'app',
        connectionId: turn.connectionId,
        serviceId: turn.serviceId,
        revision: turn.revision,
        toolId: turn.toolId,
        callId: turn.callId,
        arguments: turn.arguments,
      };
      await rejects(chat.call(other, request, signal), 'invalid');
      await rejects(app.call(other, request, signal), 'denied');
      for (const invalid of [
        turn,
        { ...turn, kind: 'app' },
        { ...request, kind: undefined },
        { ...request, arguments: { metres: -1 } },
      ])
        await rejects(app.call(tool, invalid, signal), 'invalid');
      assert.deepEqual(await app.call(tool, request, signal), {
        callId: request.callId,
        output: { centimetres: 200 },
      });
      await rejects(app.call(tool, request, signal), 'denied');
      const calls = wire.records.filter(
        ({ msg }) => msg.method === 'tools/call',
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].msg.params.arguments, request.arguments);
      assert.deepEqual(
        Object.keys(calls[0].msg.params).sort(),
        version === modern
          ? ['_meta', 'arguments', 'name']
          : ['arguments', 'name'],
      );
    },
  );
}
