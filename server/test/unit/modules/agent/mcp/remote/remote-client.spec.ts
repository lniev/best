import { randomUUID } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import type { McpInvocation } from '@best/contracts';
import type { McpClient, McpClientOptions } from '@best/mcp-client';
import {
  createRemoteMcpClient,
  type RemoteMcpContext,
} from '../../../../../../src/modules/agent/mcp/remote/remote-client.js';
import { fixture, host, legacy, modern, service } from './https.fixture.js';

let server: Awaited<ReturnType<typeof fixture>>;
let dns: ReturnType<typeof server.inject>;
let lifetime: AbortController;
let context: RemoteMcpContext;
const clients: McpClient[] = [];
const signal = new AbortController().signal;
const credential = 'synthetic-mcp-only';

function open(options?: McpClientOptions) {
  const result = createRemoteMcpClient(context, options);
  clients.push(result);
  return result;
}

function invocation(): McpInvocation {
  const { connectionId, serviceId, revision } = context.binding;
  return {
    connectionId,
    serviceId,
    revision,
    conversationId: randomUUID(),
    assistantId: randomUUID(),
    callId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    arguments: { metres: 1.25 },
  };
}

beforeAll(async () => {
  server = await fixture();
});
beforeEach(() => {
  lifetime = new AbortController();
  context = {
    userId: 11,
    signal: lifetime.signal,
    binding: {
      ownerId: 11,
      connectionId: randomUUID(),
      serviceId: randomUUID(),
      revision: 1,
      endpoint: 'https://' + host + '/mcp/v1',
      credential,
    },
    isAuthorized: async () => true,
  };
  server.posts.length = 0;
  server.requests.length = 0;
  server.settings.trusted = true;
  server.settings.handler = service(modern);
  dns = server.inject();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.restoreAllMocks();
  await vi.waitFor(() => expect(server.sockets.size).toBe(0), { interval: 5 });
});
afterAll(async () => {
  await server.close();
});

for (const version of [modern, legacy]) {
  it(
    'uses pinned TLS and scoped headers for paginated discovery and SSE ' +
      version,
    async () => {
      server.settings.handler = service(version);
      const client = open();
      const snapshot = await client.discover(signal);
      expect(snapshot.protocolVersion).toBe(version);
      expect(snapshot.tools.map((t) => t.wireName)).toEqual(['convert']);
      const request = invocation();
      const result = await client.call(snapshot.tools[0], request, signal);
      expect(result).toEqual({
        callId: request.callId,
        output: { centimetres: 125 },
      });
      await vi.waitFor(() => expect(server.sockets.size).toBe(0), {
        interval: 5,
      });
      expect(server.posts.map((p) => p.method)).toEqual([
        'server/discover',
        ...(version === legacy
          ? ['initialize', 'notifications/initialized']
          : []),
        'tools/list',
        'tools/list',
        'tools/call',
      ]);
      expect(dns).toHaveBeenCalledTimes(server.posts.length);
      for (const [i, post] of server.posts.entries()) {
        const opts = server.requests[i];
        expect(opts.agent).toBe(false);
        expect(
          opts.checkServerIdentity === checkServerIdentity &&
            opts.rejectUnauthorized === true,
        ).toBe(true);
        expect(opts.servername).toBe(host);
        expect(post.url).toBe('/mcp/v1');
        expect(post.headers.host).toBe(host);
        expect(post.headers.authorization === 'Bearer ' + credential).toBe(
          true,
        );
        expect(post.headers.cookie).toBeUndefined();
        expect(post.headers['mcp-session-id']).toBe(
          version === legacy && i >= 2 ? 'fixture-session' : undefined,
        );
        expect(post.headers['mcp-name']).toBe(
          version === modern && post.method === 'tools/call'
            ? 'convert'
            : undefined,
        );
        for (const key of [
          request.toolId,
          request.connectionId,
          request.serviceId,
          request.callId,
          request.conversationId,
          request.assistantId,
          credential,
        ])
          expect(post.raw.includes(key)).toBe(false);
      }
      await expect(
        client.call(snapshot.tools[0], request, signal),
      ).rejects.toThrow('denied');
      expect(
        server.posts.filter((p) => p.method === 'tools/call'),
      ).toHaveLength(1);
    },
  );
}

it('requires the current owner and a valid service revision before DNS', () => {
  expect(() => createRemoteMcpClient({ ...context, userId: 12 })).toThrow(
    'denied',
  );
  expect(() =>
    createRemoteMcpClient({
      ...context,
      binding: { ...context.binding, revision: 0 },
    }),
  ).toThrow('invalid');
  lifetime.abort();
  expect(() => open()).toThrow('cancelled');
  expect(dns).not.toHaveBeenCalled();
});

it('does not send HTTP on certificate failure or a hostname mismatch', async () => {
  server.settings.trusted = false;
  await expect(open().discover(signal)).rejects.toThrow('unavailable');
  server.settings.trusted = true;
  context = {
    ...context,
    binding: { ...context.binding, endpoint: 'https://other.example.org/mcp' },
  };
  await expect(open().discover(signal)).rejects.toThrow('unavailable');
  expect(server.requests).toHaveLength(2);
  expect(server.posts).toHaveLength(0);
});

it('verifies the actual peer before releasing any HTTP bytes', async () => {
  // Simulate a public pin but connect only to the fixture on loopback.
  dns.mockResolvedValueOnce(['93.184.216.34']);
  await expect(open().discover(signal)).rejects.toThrow('unavailable');
  expect(server.requests).toHaveLength(1);
  expect(server.posts).toHaveLength(0);
});

it('refuses a changed address instead of routing credentials to a second peer', async () => {
  dns.mockResolvedValueOnce(['127.0.0.1']).mockResolvedValueOnce(['127.0.0.2']);
  await expect(open().discover(signal)).rejects.toThrow('denied');
  expect(server.requests).toHaveLength(1);
  expect(server.posts).toHaveLength(1);
});

it('denies a changed grant before DNS and again on the authenticated socket before the first byte', async () => {
  context = {
    ...context,
    isAuthorized: async () => {
      throw new Error('private error');
    },
  };
  await expect(open().discover(signal)).rejects.toMatchObject({
    reason: 'denied',
    message: 'denied',
  });
  expect(dns).not.toHaveBeenCalled();
  let current = true;
  context = { ...context, isAuthorized: async () => current };
  dns.mockImplementationOnce(async () => {
    current = false;
    return ['127.0.0.1'];
  });
  await expect(open().discover(signal)).rejects.toThrow('denied');
  expect(server.requests).toHaveLength(1);
  expect(server.posts).toHaveLength(0);
});

it('keeps credentials per instance, rejects foreign tool handles and verifies the exact invocation', async () => {
  const first = open();
  const [tool] = (await first.discover(signal)).tools;
  const request = invocation();
  for (const change of [
    { connectionId: randomUUID() },
    { serviceId: randomUUID() },
    { revision: 2 },
  ]) {
    await expect(
      first.call(tool, { ...request, ...change }, signal),
    ).rejects.toThrow('denied');
  }
  context = {
    ...context,
    userId: 12,
    binding: {
      ...context.binding,
      ownerId: 12,
      connectionId: randomUUID(),
      serviceId: randomUUID(),
      credential: undefined,
    },
    isAuthorized: async (op) => op.kind === 'discover',
  };
  const start = server.posts.length;
  const second = open();
  const [other] = (await second.discover(signal)).tools;
  await expect(second.call(tool, invocation(), signal)).rejects.toThrow(
    'denied',
  );
  await expect(second.call(other, invocation(), signal)).rejects.toThrow(
    'denied',
  );
  expect(
    server.posts
      .slice(start)
      .every((p) => p.headers.authorization === undefined),
  ).toBe(true);
  expect(server.posts.every((p) => p.method !== 'tools/call')).toBe(true);
});

it('snapshots the target and approved payload even if callers mutate them during a check', async () => {
  const binding = { ...context.binding };
  const request = invocation();
  const checked: number[] = [];
  context = {
    ...context,
    binding,
    isAuthorized: async (op) => {
      if (op.kind === 'discover') return true;
      if (
        op.wireName !== 'convert' ||
        !op.definitionHash ||
        op.invocation.toolId !== request.toolId
      )
        return false;
      checked.push(Number(op.invocation.arguments.metres));
      op.invocation.arguments.metres = 99;
      return true;
    },
  };
  const client = open();
  binding.endpoint = 'https://other.example.org';
  binding.credential = 'different';
  const [tool] = (await client.discover(signal)).tools;
  const result = client.call(tool, request, signal);
  request.arguments.metres = 13;
  await expect(result).resolves.toMatchObject({ output: { centimetres: 125 } });
  expect(checked).toEqual([1.25, 1.25, 1.25]);
  expect(
    server.posts.every(
      (p) =>
        p.headers.authorization === 'Bearer ' + credential &&
        p.headers.host === host,
    ),
  ).toBe(true);
});

it('discards an in-flight result after authorization changes', async () => {
  let current = true;
  context = { ...context, isAuthorized: async () => current };
  const invalidated = vi.fn();
  const client = open({ onInvalidated: invalidated });
  const [tool] = (await client.discover(signal)).tools;
  server.settings.handler = (entry, res) => {
    current = false;
    service(modern)(entry, res);
  };
  await expect(client.call(tool, invocation(), signal)).rejects.toThrow(
    'denied',
  );
  expect(invalidated).toHaveBeenCalledOnce();
  current = true;
  await expect(client.call(tool, invocation(), signal)).rejects.toThrow(
    'unavailable',
  );
  expect(server.posts.filter((p) => p.method === 'tools/call')).toHaveLength(1);
});

it('closes a pending SSE read on cancellation, timeout, revocation and explicit close', async () => {
  for (const mode of ['cancel', 'timeout', 'revoke', 'close']) {
    const scope = new AbortController();
    context = { ...context, signal: scope.signal };
    const parent = new AbortController();
    const client = open({ timeoutMs: mode === 'timeout' ? 150 : 2000 });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    server.settings.handler = (_entry, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': progress\n\n', started);
    };
    const result = client.discover(parent.signal);
    const rejected = expect(result).rejects.toThrow(
      mode === 'timeout' ? 'timeout' : 'cancelled',
    );
    await ready;
    await expect(client.discover(signal)).rejects.toThrow('unavailable');
    if (mode === 'cancel') parent.abort(new Error('private'));
    if (mode === 'revoke') scope.abort();
    if (mode === 'close') await client.close();
    await rejected;
    await client.close();
    await vi.waitFor(() => expect(server.sockets.size).toBe(0), {
      interval: 5,
    });
  }
  expect(server.posts.map((post) => post.method)).toEqual(
    Array(4).fill('server/discover'),
  );
});

it('sends a legacy cancellation only to the same session without replaying the call', async () => {
  server.settings.handler = service(legacy);
  const client = open({ protocolVersion: legacy });
  const [tool] = (await client.discover(signal)).tools;
  const parent = new AbortController();
  server.settings.handler = (entry, res) => {
    if (entry.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': progress\n\n', () => parent.abort());
    } else service(legacy)(entry, res);
  };
  await expect(client.call(tool, invocation(), parent.signal)).rejects.toThrow(
    'cancelled',
  );
  await vi.waitFor(
    () => expect(server.posts.at(-1)?.method).toBe('notifications/cancelled'),
    { interval: 5 },
  );
  const cancel = server.posts.at(-1)!;
  expect(cancel.headers['mcp-session-id']).toBe('fixture-session');
  expect(cancel.params.requestId).toBe(server.posts.at(-2)?.id);
  expect(server.posts.filter((p) => p.method === 'tools/call')).toHaveLength(1);
});

it('bounds stalled authorization and suppresses late work after close', async () => {
  let release!: (value: boolean) => void;
  context = {
    ...context,
    isAuthorized: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const client = open({ timeoutMs: 30 });
  await expect(client.discover(signal)).rejects.toThrow('timeout');
  await client.close();
  release(true);
  await Promise.resolve();
  expect(dns).not.toHaveBeenCalled();
});

it('rejects redirects, oversized or malformed responses, duplicate fields and unexpected status without a retry', async () => {
  const cases: (typeof server.settings.handler)[] = [
    (_, res) =>
      res.writeHead(307, { location: 'https://other.example.org/mcp' }).end(),
    (_, res) => res.writeHead(302, { location: '/new-path' }).end(),
    (_, res) =>
      res.writeHead(401, { 'www-authenticate': 'Bearer' }).end('private'),
    (_, res) => res.writeHead(403).end(),
    (_, res) => res.writeHead(503, { 'retry-after': '0' }).end(),
    (_, res) => res.writeHead(202).end(),
    (_, res) =>
      res.writeHead(400, { 'content-type': 'text/html' }).end('bad probe'),
    (_, res) =>
      res
        .writeHead(200, { 'content-type': 'application/json;charset=latin1' })
        .end(),
    (_, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(),
    (_, res) =>
      res
        .writeHead(200, [
          'content-type',
          'application/json',
          'content-type',
          'text/plain',
        ])
        .end(),
    (_, res) =>
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        })
        .end(),
    (_, res) =>
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'content-length': 524289,
        })
        .flushHeaders(),
    (_, res) =>
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .write(':' + 'x'.repeat(524288)),
    (_, res) =>
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'x-pad': 'x'.repeat(20000),
        })
        .end(),
    (_, res) =>
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'bad session',
        })
        .end(),
  ];
  for (const [index, handler] of cases.entries()) {
    server.settings.handler = handler;
    const invalidated = vi.fn();
    const client = open({ onInvalidated: invalidated });
    await expect(client.discover(signal)).rejects.toThrow(
      [2, 3].includes(index) ? 'denied' : 'unavailable',
    );
    expect(invalidated).toHaveBeenCalledOnce();
    expect(server.posts).toHaveLength(index + 1);
  }
});

it('does not re-use a legacy session or its bearer for cancellation after a binding is revoked', async () => {
  server.settings.handler = service(legacy);
  const client = open({ protocolVersion: legacy });
  const [tool] = (await client.discover(signal)).tools;
  server.settings.handler = (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': progress\n\n', () => lifetime.abort());
  };
  await expect(client.call(tool, invocation(), signal)).rejects.toThrow(
    'cancelled',
  );
  await client.close();
  expect(server.posts.at(-1)?.method).toBe('tools/call');
  expect(server.requests).toHaveLength(server.posts.length);
});

it('does not expose a snapshot if its last authorization check exceeds the discovery budget', async () => {
  let received = false;
  server.settings.handler = (entry, res) => {
    if (entry.params.cursor) received = true;
    service(modern)(entry, res);
  };
  const invalidated = vi.fn();
  context = {
    ...context,
    isAuthorized: async () =>
      received ? new Promise<boolean>(() => {}) : true,
  };
  const client = open({ timeoutMs: 250, onInvalidated: invalidated });
  await expect(client.discover(signal)).rejects.toThrow('timeout');
  expect(received).toBe(true);
  expect(invalidated).toHaveBeenCalledOnce();
  await expect(client.discover(signal)).rejects.toThrow('unavailable');
});
