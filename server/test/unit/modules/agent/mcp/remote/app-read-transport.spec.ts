import { randomUUID } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import type { McpProtocolVersion } from '@best/contracts';
import { compileTool, publishTool, restoreTool } from '@best/mcp-client';
import type { AuthSessionLifecycle } from '../../../../../../src/modules/auth/auth-session-lifecycle.js';
import type { AppDispatch } from '../../../../../../src/modules/agent/plugin/plugin-app-read.service.js';
import type { McpCatalogService } from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import { RemoteAppReadTransport } from '../../../../../../src/modules/agent/mcp/remote/app-read-transport.js';
import {
  fixture,
  host,
  legacy,
  modern,
  service,
  type Handler,
} from './https.fixture.js';

const args = { from: '2026-12-24T16:00:00Z', until: '2026-12-25T16:00:00Z' };
const output = {
  events: [{ title: '合成事件甲', at: '2026-12-25T01:00:00Z' }],
};
const closed = (properties: object) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
const date = { type: 'string', format: 'date-time' };
const definition = {
  name: 'listEvents',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  inputSchema: closed({ from: date, until: date }),
  outputSchema: closed({
    events: {
      type: 'array',
      maxItems: 12,
      items: closed({ title: { type: 'string', maxLength: 32 }, at: date }),
    },
  }),
};
const published = publishTool(compileTool(definition, definition.name)!);
const token = 'fixture-only-no-secret';
let server: Awaited<ReturnType<typeof fixture>>;
let dns: ReturnType<typeof server.inject>;

function calendar(
  version: McpProtocolVersion,
  change: {
    listed?: object;
    result?: object;
    wrongId?: boolean;
    onList?: () => void;
    onCall?: Handler;
  } = {},
): Handler {
  const negotiate = service(version);
  return (post, res) => {
    const { method, id } = post;
    if (method !== 'tools/list' && method !== 'tools/call')
      return negotiate(post, res);
    const listing = method === 'tools/list';
    if (listing) change.onList?.();
    if (!listing && change.onCall) return change.onCall(post, res);
    const result = listing
      ? {
          tools: [change.listed ?? definition],
          ...(version === modern && { ttlMs: 0, cacheScope: 'private' }),
        }
      : { content: [], structuredContent: change.result ?? output };
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: !listing && change.wrongId ? -1 : id,
        result:
          version === modern
            ? {
                resultType: 'complete',
                _meta: {
                  'io.modelcontextprotocol/serverInfo': {
                    name: 'fixture',
                    version: '1',
                  },
                },
                ...result,
              }
            : result,
      }),
    );
  };
}

function setup(protocolVersion: McpProtocolVersion = modern) {
  const lifetime = new AbortController();
  const login = { userId: 42, sessionId: randomUUID() };
  const scope = {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 7,
  };
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@2';
  const hashes = {
    definitionHash: published.definitionHash,
    bindingKey: 'b'.repeat(64),
  };
  const binding: AppDispatch['binding'] = {
    ...hashes,
    wireName: definition.name,
    protocolVersion,
    tool: {
      ...scope,
      id: toolId,
      transport: 'streamable-http',
      status: 'available',
      effect: 'read',
      name: definition.name,
      description: 'Calendar',
    },
  };
  const pin: AppDispatch['pin'] = {
    ...scope,
    ...hashes,
    toolId,
    linkId: randomUUID(),
    ref: 'listEvents',
    bindingRef: 'calendar',
    at: {
      userId: 42,
      installationId: randomUUID(),
      revisionId: randomUUID(),
      version: 4,
      source: 'directory',
      pluginId: 'calendar',
      packageDigest: 'a'.repeat(64),
    },
  };
  const invocation: AppDispatch['invocation'] = {
    ...scope,
    toolId,
    callId: randomUUID(),
    kind: 'app',
    arguments: { ...args },
  };
  const check = vi.fn(async (signal: AbortSignal) => signal.throwIfAborted());
  const beforeCall = vi.fn(async (signal: AbortSignal) =>
    signal.throwIfAborted(),
  );
  const input: AppDispatch = {
    login,
    pin,
    binding,
    invocation,
    signal: lifetime.signal,
    check,
    beforeCall,
  };
  const active = vi.fn(async () => true);
  const resolve = vi.fn(async (): Promise<typeof binding | null> => binding);
  const destination = {
    ...scope,
    ownerId: 42,
    endpoint: 'https://' + host + '/calendar',
  };
  function remote(credential: string) {
    return Object.defineProperty({ ...destination }, 'credential', {
      value: credential,
    });
  }
  const remoteBinding = vi.fn(async () => remote(token));
  const catalog = {
    resolve,
    remoteBinding,
    definition: vi.fn(async () => restoreTool(published)),
  };
  const transport = new RemoteAppReadTransport(
    catalog as unknown as McpCatalogService,
    { active } as unknown as AuthSessionLifecycle,
  );
  server.settings.handler = calendar(protocolVersion);
  return {
    input,
    check,
    beforeCall,
    active,
    resolve,
    destination,
    remote,
    remoteBinding,
    lifetime,
    dispatch: (request = input) => transport.dispatch(request),
  };
}

const methods = () => server.posts.map((post) => post.method);
const calls = () => server.posts.filter((post) => post.method === 'tools/call');
beforeAll(async () => {
  server = await fixture();
});
beforeEach(() => {
  server.posts.length = 0;
  server.requests.length = 0;
  server.settings.trusted = true;
  dns = server.inject();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await vi.waitFor(() => expect(server.sockets.size).toBe(0), { interval: 5 });
});
afterAll(async () => {
  await server.close();
});

for (const version of [modern, legacy]) {
  it(
    'claims one gate after TLS and returns only the original result on ' +
      version,
    async () => {
      const { input, dispatch, active, remoteBinding, beforeCall } =
        setup(version);
      const discovery =
        version === modern
          ? ['server/discover', 'tools/list']
          : ['initialize', 'notifications/initialized', 'tools/list'];
      beforeCall.mockImplementationOnce(async (signal) => {
        signal.throwIfAborted();
        expect(methods()).toEqual(discovery);
        expect(server.requests.length).toBe(discovery.length + 1);
      });
      const first = dispatch();
      await expect(dispatch({ ...input })).rejects.toThrow('denied');
      await expect(first).resolves.toEqual({
        callId: input.invocation.callId,
        output,
      });
      await expect(dispatch()).rejects.toThrow('denied');
      expect(methods()).toEqual([...discovery, 'tools/call']);
      expect(beforeCall).toHaveBeenCalledTimes(1);
      expect(active).toHaveBeenCalledWith(input.login, expect.any(AbortSignal));
      expect(remoteBinding).toHaveBeenCalledWith(
        42,
        { connectionId: input.pin.connectionId, expectedRevision: 7 },
        expect.any(AbortSignal),
      );
      expect(calls()[0].params.arguments).toEqual(args);
      expect(calls()[0].params.name).toBe(definition.name);
      for (const [i, post] of server.posts.entries()) {
        expect(server.requests[i].rejectUnauthorized).toBe(true);
        expect(
          server.requests[i].checkServerIdentity === checkServerIdentity,
        ).toBe(true);
        expect(post.url).toBe('/calendar');
        expect(post.headers.authorization === 'Bearer ' + token).toBe(true);
        for (const value of [
          input.login.sessionId,
          input.pin.linkId,
          input.invocation.callId,
          input.pin.toolId,
          token,
        ])
          expect(post.raw.includes(value)).toBe(false);
      }
    },
  );
}

it('denies mismatched login, pin, invocation, argument or grant before DNS', async () => {
  for (const patch of [
    'owner',
    'session',
    'turn',
    'service',
    'revision',
    'tool',
    'key',
    'hash',
    'args',
    'endpoint',
    'grant',
  ]) {
    const { input, dispatch, active, destination, resolve } = setup();
    switch (patch) {
      case 'owner':
        destination.ownerId++;
        break;
      case 'session':
        active.mockResolvedValue(false);
        break;
      case 'turn':
        Object.assign(input.invocation, {
          conversationId: randomUUID(),
          assistantId: randomUUID(),
        });
        break;
      case 'service':
        input.invocation.serviceId = randomUUID();
        break;
      case 'revision':
        input.invocation.revision++;
        break;
      case 'tool':
        input.invocation.toolId = 'bad';
        break;
      case 'key':
        Object.assign(input.pin, { bindingKey: 'f'.repeat(64) });
        break;
      case 'hash':
        Object.assign(input.pin, { definitionHash: 'f'.repeat(64) });
        break;
      case 'args':
        input.invocation.arguments.extra = true;
        break;
      case 'endpoint':
        destination.endpoint = 'https://127.0.0.1/';
        break;
      case 'grant':
        resolve.mockResolvedValue(null);
        break;
    }
    await expect(dispatch()).rejects.toThrow();
  }
  expect(dns).not.toHaveBeenCalled();
});

it('denies untrusted TLS before any HTTP or approval gate', async () => {
  const { dispatch, beforeCall } = setup();
  server.settings.trusted = false;
  await expect(dispatch()).rejects.toThrow();
  expect(beforeCall).not.toHaveBeenCalled();
  expect(methods()).toEqual([]);
});

it('never downgrades the pinned protocol', async () => {
  const { dispatch, beforeCall } = setup();
  server.settings.handler = calendar(legacy);
  await expect(dispatch()).rejects.toThrow();
  expect(methods()).toEqual(['server/discover']);
  expect(beforeCall).not.toHaveBeenCalled();
});

it.each([
  'definition',
  'session',
  'grant',
  'credential',
  'endpoint',
  'arguments',
  'permission',
])('stops after discovery on a change to %s', async (change) => {
  const {
    dispatch,
    input,
    beforeCall,
    check,
    active,
    resolve,
    remoteBinding,
    remote,
    destination,
  } = setup();
  server.settings.handler = calendar(modern, {
    listed:
      change === 'definition'
        ? { ...definition, description: 'different' }
        : definition,
    onList() {
      if (change === 'session') active.mockResolvedValue(false);
      if (change === 'grant') resolve.mockResolvedValue(null);
      if (change === 'credential')
        remoteBinding.mockResolvedValue(remote('changed'));
      if (change === 'endpoint') destination.endpoint += '2';
      if (change === 'arguments')
        input.invocation.arguments.from = '2026-12-25T02:00:00Z';
      if (change === 'permission') check.mockRejectedValue(new Error(token));
    },
  });
  await expect(dispatch()).rejects.toThrow('denied');
  expect(methods()).toEqual(['server/discover', 'tools/list']);
  expect(beforeCall).not.toHaveBeenCalled();
});

it.each(['reject', 'abort'])(
  'writes no bytes on final gate %s and never retries it',
  async (mode) => {
    const { dispatch, beforeCall, lifetime } = setup();
    beforeCall.mockImplementationOnce(async () => {
      if (mode === 'abort') lifetime.abort(new Error(token));
      else throw new Error(token);
    });
    await expect(dispatch()).rejects.toThrow(
      mode === 'abort' ? 'cancelled' : 'denied',
    );
    await expect(dispatch()).rejects.toThrow(
      mode === 'abort' ? 'cancelled' : 'denied',
    );
    expect(methods()).toEqual(['server/discover', 'tools/list']);
    expect(beforeCall).toHaveBeenCalledTimes(1);
  },
);

it.each(['disconnect', 'denied', 'wrong-id', 'invalid', 'revoked'])(
  'drops %s after a single call with no retry or private error',
  async (mode) => {
    const { dispatch, active, beforeCall } = setup();
    server.settings.handler = calendar(modern, {
      wrongId: mode === 'wrong-id',
      result: mode === 'invalid' ? { ...output, extra: token } : output,
      onCall:
        mode === 'disconnect'
          ? (_post, res) => res.destroy()
          : mode === 'denied'
            ? (_post, res) => {
                res.writeHead(403).end(token);
              }
            : mode === 'revoked'
              ? (post, res) => {
                  active.mockResolvedValue(false);
                  calendar(modern)(post, res);
                }
              : undefined,
    });
    await expect(dispatch()).rejects.toThrow(/^(denied|unavailable)$/);
    await expect(dispatch()).rejects.toThrow('denied');
    expect(beforeCall).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(1);
  },
);

it('discards a delayed response after the original host closes', async () => {
  const { dispatch, lifetime } = setup();
  let release!: () => void;
  server.settings.handler = calendar(modern, {
    onCall(post, res) {
      release = () => calendar(modern)(post, res);
    },
  });
  const pending = dispatch();
  await vi.waitFor(() => expect(calls()).toHaveLength(1));
  lifetime.abort(new Error(token));
  await expect(pending).rejects.toThrow('cancelled');
  release();
  expect(calls()).toHaveLength(1);
});

it('never consumes the gate if TLS fails on the call socket', async () => {
  const { dispatch, beforeCall } = setup();
  server.settings.handler = calendar(modern, {
    onList() {
      server.settings.trusted = false;
    },
  });
  await expect(dispatch()).rejects.toThrow('unavailable');
  expect(server.requests.length).toBe(3);
  expect(methods()).toEqual(['server/discover', 'tools/list']);
  expect(beforeCall).not.toHaveBeenCalled();
});

it('does not write even if a cancelled gate later resolves', async () => {
  const { dispatch, beforeCall, lifetime } = setup();
  let release!: () => void;
  beforeCall.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const pending = dispatch();
  await vi.waitFor(() => expect(beforeCall).toHaveBeenCalledTimes(1));
  lifetime.abort(new Error(token));
  await expect(pending).rejects.toThrow('cancelled');
  release();
  await vi.waitFor(() => expect(server.sockets.size).toBe(0));
  expect(methods()).toEqual(['server/discover', 'tools/list']);
});

it('stops a pending credential lookup without using its late success', async () => {
  const { dispatch, remoteBinding, remote, lifetime } = setup();
  let release!: () => void;
  remoteBinding.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(remote(token));
      }),
  );
  const pending = dispatch();
  lifetime.abort(new Error(token));
  await expect(pending).rejects.toThrow('cancelled');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  expect(dns).not.toHaveBeenCalled();
});
