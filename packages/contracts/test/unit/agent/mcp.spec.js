import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import {
  mcpConnectionSchema,
  mcpRemoteCreateSchema,
  mcpConnectionChangeSchema,
  mcpToolListSchema,
  mcpSelectionSchema,
  mcpDiscoverySchema,
  mcpFailureSchema,
  mcpInvocationSchema,
  mcpResultSchema,
  mcpCancelSchema,
  mcpDecisionSchema,
  mcpToolAlias,
  mcpToolIdSchema,
  skillToolListSchema,
  skillToolIdSchema,
  MCP_PROTOCOL_VERSIONS,
} from '@best/contracts';
import { examples, modern } from '../../mcp.fixture.js';
import { session } from '../../mcp-session.fixture.js';
import {
  localConsent,
  loopback,
  rpc,
  stdio,
} from '../../mcp-transport.fixture.js';

function reject(schema, input) {
  assert.equal(schema.safeParse(input).success, false);
}
function allow({ approvalId, callId, phase }) {
  return { approvalId, callId, phase, decision: 'allow' };
}
function direct({ toolId }) {
  return { kind: 'direct', selection: { toolIds: [toolId] } };
}
function skill({ toolId }) {
  return {
    kind: 'skill',
    activated: true,
    canUse: true,
    dependencies: { requires: [toolId], optional: [] },
  };
}

test('remote configuration accepts only the write DTO and never reflects credentials or local instructions', () => {
  const create = {
    label: 'Remote',
    endpoint: 'https://example.invalid/mcp',
    credential: 'test-only',
  };
  assert.deepEqual(mcpRemoteCreateSchema.parse(create), create);
  for (const endpoint of [
    'http://example.invalid',
    'https://u:p@example.invalid/mcp',
    'https://example.invalid/mcp?secret',
    'https://example.invalid/#',
    'https://example.invalid\\evil',
    'https://@example.invalid',
    'https:///example.invalid',
    'https://example.invalid\n',
  ]) {
    reject(mcpRemoteCreateSchema, { ...create, endpoint });
  }
  for (const extra of [
    { userId: 1 },
    { argv: [] },
    { credential: 'token\nheader' },
    { env: {} },
    { transport: 'stdio' },
    { label: 'sk-abcdefgh' },
    { command: 'untrusted' },
  ]) {
    reject(mcpRemoteCreateSchema, { ...create, ...extra });
  }
  const item = {
    label: 'Remote',
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    transport: 'streamable-http',
    enabled: true,
    revision: 1,
    hasCredential: true,
    status: 'available',
  };
  assert.deepEqual(mcpConnectionSchema.parse(item), item);
  reject(mcpConnectionSchema, { ...item, ...create });
  reject(mcpConnectionSchema, { ...item, enabled: false });
  reject(mcpConnectionChangeSchema, {
    connectionId: item.connectionId,
    expectedRevision: 0,
    enabled: true,
  });
});

test('legacy read projections and aliases handle duplicate display names but reject ambiguous snapshots', () => {
  const [a] = session('stdio').list;
  const [b] = session('streamable-http').list;
  const { list } = mcpToolListSchema.parse({ list: [a, b] });
  assert.equal(a.name, b.name);
  assert.notEqual(mcpToolAlias(a.id), mcpToolAlias(b.id));
  for (const { id } of list) {
    const highest = id.replace('@1', '@999999999');
    skillToolIdSchema.parse(highest);
    assert.match(mcpToolAlias(highest), /^skill_tool_[a-zA-Z0-9_-]{1,53}$/);
    reject(mcpToolIdSchema, id.replace('@1', '@0'));
    reject(mcpToolIdSchema, id.replace('mcp.', 'other.'));
  }
  skillToolListSchema.parse({
    list: list.map(({ id, name, description, effect, status }) => ({
      id,
      name,
      description,
      effect,
      status,
    })),
  });
  reject(mcpToolListSchema, {
    list: [a, { ...b, connectionId: a.connectionId }],
  });
  reject(mcpToolListSchema, { list: [a, { ...b, serviceId: a.serviceId }] });
  reject(mcpToolListSchema, { list: [a, { ...b, id: a.id }] });
  reject(mcpToolListSchema, { list: [{ ...a, effect: 'write' }] });
  reject(mcpSelectionSchema, { toolIds: [a.id, a.id.replace('@1', '@2')] });
  reject(mcpSelectionSchema, { toolIds: [] });
  const { connectionId, serviceId, revision, transport, status } = a;
  const connection = {
    connectionId,
    serviceId,
    revision,
    transport,
    status,
    label: 'Local',
    enabled: true,
    hasCredential: false,
  };
  const snapshot = {
    protocolVersion: modern,
    connection,
    tools: { list: [a] },
  };
  mcpDiscoverySchema.parse(snapshot);
  reject(mcpDiscoverySchema, { ...snapshot, protocolVersion: 'unknown' });
  reject(mcpDiscoverySchema, { ...snapshot, tools: { list } });
  reject(mcpDiscoverySchema, {
    ...snapshot,
    connection: { ...connection, revision: 2 },
  });
});

test('execution frames reject private, malformed, deeply nested and non-roundtrippable data', () => {
  const request = session('stdio').frame(0, {});
  const { callId } = request;
  const cycle = {};
  cycle.next = cycle;
  for (const args of [
    [],
    null,
    cycle,
    { a: [undefined] },
    { a: NaN },
    { a: -0 },
    { a: 2 ** 54 },
    { a: [{ api_key: 'fake' }] },
    { credential: 'fake' },
    { lc: 1, type: 'constructor' },
    { rawError: 'fixture' },
    JSON.parse('{"__proto__":1}'),
    { a: 'Bearer synthetic' },
    { a: '\ud800' },
    { a: '中'.repeat(45_000) },
    { a: new Date(0) },
  ]) {
    reject(mcpInvocationSchema, { ...request, arguments: args });
    reject(mcpResultSchema, { callId, output: args });
  }
  const payload = (bytes) => ({ a: 'a'.repeat(bytes - 8) });
  mcpInvocationSchema.parse({ ...request, arguments: payload(4096) });
  reject(mcpInvocationSchema, { ...request, arguments: payload(4097) });
  mcpResultSchema.parse({ callId, output: payload(128 * 1024) });
  reject(mcpResultSchema, { callId, output: payload(128 * 1024 + 1) });
  for (const extra of [
    { command: 'untrusted' },
    { userId: 2 },
    { origin: 'desktop' },
    { approved: true },
  ]) {
    reject(mcpInvocationSchema, { ...request, ...extra });
    reject(mcpCancelSchema, { callId, ...extra });
    reject(mcpDecisionSchema, {
      ...allow({ approvalId: randomUUID(), callId, phase: 'invoke' }),
      ...extra,
    });
  }
  reject(mcpFailureSchema, {
    callId,
    reason: 'execution',
    message: 'PRIVATE_FIXTURE',
  });
  reject(mcpFailureSchema, { callId, reason: 'PRIVATE_FIXTURE' });
  reject(
    mcpDecisionSchema,
    allow({ approvalId: callId, callId, phase: 'invoke' }),
  );
});

test('local startup requires trusted consent before creating a process', () => {
  assert.throws(() => stdio(modern, { confirmed: true }), /denied/);
  const approval = localConsent(modern);
  assert.throws(() => stdio(modern, approval, 'changed'), /denied/);
  assert.throws(() => stdio(modern, approval), /denied/);
});

for (const transport of ['streamable-http', 'stdio']) {
  for (const version of MCP_PROTOCOL_VERSIONS) {
    async function connect(t, fault) {
      const wire =
        transport === 'stdio'
          ? stdio(version, localConsent(version, fault), fault)
          : await loopback(version, fault);
      t.after(() => wire.close());
      const client = rpc(transport, wire, version);
      assert.deepEqual(await client.discover(), ['clock', 'convert']);
      return { wire, client, run: session(transport, client) };
    }
    test(
      transport +
        ' ' +
        version +
        ' negotiates, pages and executes direct and skill calls once',
      async (t) => {
        const { run, wire } = await connect(t);
        const first = run.frame(0, {});
        const second = run.frame(1, { metres: 1.25 });
        const reviews = [];
        function review(ticket, preview) {
          reviews.push(ticket.phase);
          if (preview.arguments) preview.arguments.metres = 20;
          if (preview.output) preview.output.centimetres = -1;
          return allow(ticket);
        }
        const a = await run.invoke(run.channel, first, direct(first), review);
        const b = await run.invoke(run.channel, second, skill(second), review);
        assert.deepEqual(a, {
          callId: first.callId,
          output: { utc: '1970-01-01T00:00:00.000Z' },
        });
        assert.deepEqual(b, {
          callId: second.callId,
          output: { centimetres: 125 },
        });
        assert.deepEqual(reviews, ['invoke', 'release', 'invoke', 'release']);
        assert.deepEqual(
          run.readHistory(run.channel),
          [first, second].map(({ toolId }) => ({ toolId, status: 'ok' })),
        );
        await assert.rejects(
          run.invoke(run.channel, first, direct(first), review),
          /denied/,
        );
        run.revoke();
        assert.throws(() => run.readHistory(run.channel), /denied/);
        assert.equal(wire.observations.calls, 2);
      },
    );
    test(
      transport +
        ' ' +
        version +
        ' cancels in-flight and timed-out calls without retry',
      async (t) => {
        const { client, wire } = await connect(t, 'slow');
        const controller = new AbortController();
        const pending = client.call(examples[0], {}, controller.signal);
        setTimeout(() => controller.abort(), 45);
        await assert.rejects(pending, /cancelled/);
        await assert.rejects(
          client.call(examples[0], {}, AbortSignal.timeout(70)),
          /timeout/,
        );
        await delay(280);
        assert.equal(wire.observations.calls, 2);
        if (transport === 'streamable-http')
          assert.equal(wire.observations.closed, 2);
        assert.deepEqual(
          wire.observations.cancelled,
          transport === 'streamable-http' && version === modern ? [] : [4, 5],
        );
      },
    );
  }
}

test('account, window, binding, skill, phase, denial, expiry, replay and revoked release fail closed', async () => {
  let calls = 0;
  const run = session('stdio', {
    async call() {
      calls++;
      return { utc: new Date(0).toISOString() };
    },
  });
  const request = run.frame(0, {});
  const channel = run.channel;
  for (const caller of [
    { ...channel },
    { user: 1, origin: 'web' },
    { user: 2, origin: 'desktop' },
  ]) {
    await assert.rejects(
      run.invoke(caller, request, direct(request), allow),
      /denied/,
    );
  }
  for (const fields of [
    { connectionId: randomUUID() },
    { serviceId: randomUUID() },
    { revision: 2 },
    { assistantId: randomUUID() },
    { conversationId: randomUUID() },
    { toolId: request.toolId.replace('@1', '@2') },
    { arguments: { command: 'untrusted' } },
  ]) {
    await assert.rejects(
      run.invoke(channel, { ...request, ...fields }, direct(request), allow),
      /denied/,
    );
  }
  for (const source of [
    { ...skill(request), activated: false },
    { ...skill(request), canUse: false },
    direct(run.frame(1, {})),
  ]) {
    await assert.rejects(run.invoke(channel, request, source, allow), /denied/);
  }
  let denied;
  await assert.rejects(
    run.invoke(channel, request, skill(request), (ticket) => {
      denied = allow(ticket);
      assert.throws(
        () => run.consume(channel, { ...denied, phase: 'release' }, Date.now()),
        /denied/,
      );
      return { ...denied, decision: 'deny' };
    }),
    /denied/,
  );
  assert.throws(() => run.consume(channel, denied, Date.now()), /denied/);
  await assert.rejects(
    run.invoke(channel, run.frame(0, {}), direct(request), (ticket) =>
      run.consume(channel, allow(ticket), Date.parse(ticket.expiresAt)),
    ),
    /denied/,
  );
  assert.equal(calls, 0);
  await assert.rejects(
    run.invoke(channel, run.frame(0, {}), direct(request), (ticket) => ({
      ...allow(ticket),
      decision: ticket.phase === 'release' ? 'deny' : 'allow',
    })),
    /denied/,
  );
  assert.deepEqual(run.readHistory(channel), []);
  await assert.rejects(
    run.invoke(channel, run.frame(0, {}), direct(request), (ticket) => {
      if (ticket.phase === 'release') run.revoke();
      return allow(ticket);
    }),
    /cancelled|denied/,
  );
  assert.equal(calls, 2);
});

test('a cancelled approval wait discards late consent without calling the tool', async () => {
  let calls = 0;
  const run = session('stdio', {
    async call() {
      calls++;
    },
  });
  const request = run.frame(0, {});
  const controller = new AbortController();
  const observed = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const pending = run.invoke(
    run.channel,
    request,
    direct(request),
    (ticket) => {
      observed.resolve(ticket);
      return delayed.promise;
    },
    controller.signal,
  );
  const ticket = await observed.promise;
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  delayed.resolve(allow(ticket));
  assert.throws(
    () => run.consume(run.channel, allow(ticket), Date.now()),
    /denied/,
  );
  assert.equal(calls, 0);
});

test('refuses redirects, unnegotiated capabilities, changed tools, duplicate names and cyclic pagination', async () => {
  for (const fault of [
    'redirect',
    'wrong-id',
    'version',
    'no-tools',
    'changed',
    'duplicate',
    'cycle',
  ]) {
    const wire = await loopback(modern, fault);
    try {
      await assert.rejects(
        rpc('streamable-http', wire, modern).discover(),
        /unavailable/,
      );
      assert.equal(wire.observations.redirects, 0);
      assert.equal(wire.observations.calls, 0);
    } finally {
      await wire.close();
    }
  }
});

test('refuses malformed arguments, invalid structured results, interactive requests and raw server errors', async () => {
  for (const fault of ['output', 'interactive', 'error']) {
    const wire = await loopback(modern, fault);
    try {
      const client = rpc('streamable-http', wire, modern);
      await client.discover();
      await assert.rejects(
        client.call(examples[1], { metres: '2' }),
        /invalid/,
      );
      assert.equal(wire.observations.calls, 0);
      await assert.rejects(client.call(examples[1], { metres: 1 }), {
        message: 'unavailable',
      });
      assert.equal(wire.observations.calls, 1);
    } finally {
      await wire.close();
    }
  }
});

test('OpenAPI exposes one bounded MCP ID pattern for string validators', () => {
  const tool = 'mcp.t' + randomUUID().replaceAll('-', '');
  const schema = z.toJSONSchema(mcpToolIdSchema, {
    target: 'openapi-3.0',
    io: 'input',
  });
  assert.equal(schema.type, 'string');
  assert.equal(schema.maxLength, 96);
  assert.equal(schema.allOf, undefined);
  const pattern = new RegExp(schema.pattern);
  for (const suffix of ['@1', '@999999999']) {
    assert.match(tool + suffix, pattern);
    assert.equal(mcpToolIdSchema.parse(tool + suffix), tool + suffix);
  }
  for (const suffix of ['@0', '@01', '@1000000000', '@1\n']) {
    assert.doesNotMatch(tool + suffix, pattern);
    reject(mcpToolIdSchema, tool + suffix);
  }
});
