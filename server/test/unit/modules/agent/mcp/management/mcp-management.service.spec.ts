import { randomUUID } from 'node:crypto';
import { ErrorCode, type McpConnection } from '@best/contracts';
import { publishTool, type ToolSnapshot } from '@best/mcp-client';
import {
  McpCatalogError,
  McpCatalogService,
} from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import { McpManagementService } from '../../../../../../src/modules/agent/mcp/management/mcp-management.service.js';
import { fixture, host, modern, service } from '../remote/https.fixture.js';

let server: Awaited<ReturnType<typeof fixture>>;
const owner = { userId: 31 };
const connectionId = randomUUID();
const serviceId = randomUUID();
const at = { connectionId, expectedRevision: 4 };
const next = { connectionId, expectedRevision: 5 };
const credential = 'synthetic-secret';
const disconnected: McpConnection = {
  connectionId,
  serviceId,
  transport: 'streamable-http',
  revision: 5,
  label: 'Personal',
  enabled: true,
  status: 'disconnected',
  hasCredential: true,
};
const published = {
  protocolVersion: modern,
  connection: { ...disconnected, revision: 6, status: 'available' },
  tools: { list: [] },
};
const binding = Object.freeze(
  Object.defineProperty(
    {
      connectionId,
      serviceId,
      ownerId: owner.userId,
      revision: 5,
      endpoint: 'https://' + host + '/mcp',
    },
    'credential',
    { value: credential },
  ),
);
function setup() {
  const lifetime = new AbortController();
  const session = {
    ...owner,
    signal: lifetime.signal,
    login: { ...owner, sessionId: randomUUID() },
    isCurrent: vi.fn().mockResolvedValue(true),
  };
  const lifecycle = { login: vi.fn(), revokeConnection: vi.fn() };
  const catalog = {
    current: vi.fn().mockResolvedValue(true),
    beginRefresh: vi.fn().mockResolvedValue(disconnected),
    invalidate: vi.fn().mockResolvedValue(disconnected),
    remoteBinding: vi.fn().mockResolvedValue(binding),
    publish: vi.fn().mockResolvedValue(published),
    list: vi.fn().mockResolvedValue([disconnected]),
    setEnabled: vi.fn().mockResolvedValue({
      ...disconnected,
      enabled: false,
      status: 'disabled',
      revision: 6,
    }),
  };
  const management = new McpManagementService(
    catalog as unknown as McpCatalogService,
    lifecycle,
  );
  return { catalog, session, lifetime, management, lifecycle };
}

beforeAll(async () => {
  server = await fixture();
});
beforeEach(() => {
  server.posts.length = 0;
  server.settings.handler = service(modern);
  server.inject();
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await server.close();
});

it('suspends before decryption and sends original M2 handles from every page only to the catalog', async () => {
  const { management, catalog, session, lifecycle } = setup();
  const original = service(modern);
  server.settings.handler = (post, res) => {
    if (post.method !== 'tools/list' || !post.params.cursor)
      return original(post, res);
    const schema = (key: string) => ({
      type: 'object',
      additionalProperties: false,
      required: [key],
      properties: { [key]: { type: 'number' } },
    });
    const definition = {
      name: 'convert',
      annotations: { readOnlyHint: true },
      inputSchema: schema('metres'),
      outputSchema: schema('centimetres'),
    };
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: post.id,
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
          tools: [
            definition,
            {
              ...definition,
              name: 'unverified',
              annotations: { readOnlyHint: false },
            },
          ],
        },
      }),
    );
  };
  const result = await management.discover(session, at);
  expect(result).toEqual(published);
  expect(catalog.beginRefresh).toHaveBeenCalledWith(owner, at, session.signal);
  expect(catalog.beginRefresh).toHaveBeenCalledBefore(
    lifecycle.revokeConnection,
  );
  expect(lifecycle.revokeConnection).toHaveBeenCalledBefore(
    catalog.remoteBinding,
  );
  expect(catalog.invalidate).not.toHaveBeenCalled();
  expect(catalog.remoteBinding).toHaveBeenCalledWith(
    owner.userId,
    next,
    expect.any(AbortSignal),
  );
  expect(server.posts.map((post) => post.method)).toEqual([
    'server/discover',
    'tools/list',
    'tools/list',
  ]);
  for (const { headers } of server.posts) {
    expect(headers.authorization).toBe('Bearer ' + credential);
    expect(headers.cookie).toBeUndefined();
  }
  for (const [scope, revision] of catalog.current.mock.calls.slice(0, -1)) {
    expect(scope).toEqual(owner);
    expect(revision).toEqual(next);
  }
  expect(catalog.current.mock.calls.length).toBeGreaterThan(3);
  expect(catalog.current).toHaveBeenLastCalledWith(
    owner,
    { connectionId, expectedRevision: 6 },
    expect.any(AbortSignal),
  );
  const snapshot: ToolSnapshot = catalog.publish.mock.calls[0][2];
  expect(catalog.publish).toHaveBeenCalledExactlyOnceWith(
    owner,
    next,
    snapshot,
    expect.any(AbortSignal),
  );
  expect(snapshot.protocolVersion).toBe(modern);
  expect(snapshot.unsupported).toEqual(['unverified']);
  expect(snapshot.tools).toHaveLength(1);
  const [tool] = snapshot.tools;
  expect(publishTool(tool)).toMatchObject({
    wireName: 'convert',
    definitionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    declaration: { schemaVersion: 1 },
  });
  expect(() => publishTool({ ...tool })).toThrow();
  expect(tool.input.parse({ metres: 1 })).toEqual({ metres: 1 });
  expect(tool.output.parse({ centimetres: 100 })).toEqual({ centimetres: 100 });
});

it('rejects a broken second page without publishing or exposing upstream errors', async () => {
  const { management, catalog, session } = setup();
  const original = service(modern);
  server.settings.handler = (post, res) => {
    if (post.params.cursor) res.writeHead(503).end(credential);
    else original(post, res);
  };
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 503,
    message: 'Service Unavailable',
  });
  expect(server.posts).toHaveLength(3);
  expect(catalog.invalidate).toHaveBeenCalledExactlyOnceWith(owner, next);
  expect(catalog.publish).not.toHaveBeenCalled();
});

it('rejects a mismatched service binding before discovery', async () => {
  const { management, catalog, session } = setup();
  catalog.remoteBinding.mockResolvedValueOnce({
    ...binding,
    serviceId: randomUUID(),
  });
  await expect(management.discover(session, at)).rejects.toMatchObject({
    code: ErrorCode.CONFLICT,
  });
  expect(server.posts).toHaveLength(0);
  expect(catalog.publish).not.toHaveBeenCalled();
});

it('stops on a lost current revision at the next authorization check', async () => {
  const { management, catalog, session } = setup();
  catalog.current.mockResolvedValueOnce(true).mockResolvedValue(false);
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 503,
  });
  expect(server.posts).toHaveLength(0);
  expect(catalog.publish).not.toHaveBeenCalled();
});

it('checks the exact login before sending and revokes pending calls even on failed discovery', async () => {
  const { management, catalog, session, lifecycle } = setup();
  session.isCurrent.mockResolvedValueOnce(false);
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 503,
  });
  expect(lifecycle.revokeConnection).toHaveBeenCalledExactlyOnceWith(
    owner.userId,
    connectionId,
  );
  expect(server.posts).toHaveLength(0);
  expect(catalog.publish).not.toHaveBeenCalled();
});

it('does not touch the live directory or its pending operations if beginRefresh loses CAS', async () => {
  const { management, catalog, session, lifecycle } = setup();
  catalog.beginRefresh.mockRejectedValueOnce(new McpCatalogError('denied'));
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 409,
  });
  expect(catalog.remoteBinding).not.toHaveBeenCalled();
  expect(catalog.invalidate).not.toHaveBeenCalled();
  expect(lifecycle.revokeConnection).not.toHaveBeenCalled();
  expect(server.posts).toHaveLength(0);
});

it('never retries cleanup against a newer revision after stale publication', async () => {
  const { management, catalog, session, lifecycle } = setup();
  catalog.publish.mockRejectedValueOnce(new McpCatalogError('denied'));
  catalog.invalidate.mockRejectedValueOnce(new McpCatalogError('denied'));
  catalog.list.mockResolvedValueOnce([{ ...disconnected, revision: 9 }]);
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 409,
  });
  expect(catalog.invalidate).toHaveBeenCalledExactlyOnceWith(owner, next);
  expect(lifecycle.revokeConnection).toHaveBeenCalledTimes(1);
});

it('discards a superseded success without revoking the newer permission', async () => {
  const { management, catalog, session, lifecycle } = setup();
  catalog.publish.mockImplementationOnce(async () => {
    catalog.current.mockResolvedValue(false);
    return published;
  });
  catalog.invalidate.mockRejectedValueOnce(new McpCatalogError('denied'));
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 409,
  });
  expect(catalog.invalidate).toHaveBeenCalledExactlyOnceWith(owner, {
    connectionId,
    expectedRevision: 6,
  });
  expect(lifecycle.revokeConnection).toHaveBeenCalledTimes(1);
});

it('clears only the exact just-committed revision when login ends during publication', async () => {
  const { management, catalog, session, lifecycle } = setup();
  catalog.publish.mockImplementationOnce(async () => {
    session.isCurrent.mockResolvedValue(false);
    return published;
  });
  await expect(management.discover(session, at)).rejects.toMatchObject({
    status: 503,
  });
  expect(catalog.invalidate).toHaveBeenCalledExactlyOnceWith(owner, {
    connectionId,
    expectedRevision: 6,
  });
  expect(lifecycle.revokeConnection).toHaveBeenCalledTimes(2);
});

it.each(['disabled', 'cancelled', 'shutdown', 'logout'])(
  'closes in-flight discovery when %s',
  async (reason) => {
    const { management, catalog, session, lifetime } = setup();
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    server.settings.handler = (_, res) => {
      res.once('close', closed);
      started();
    };
    const outcome = expect(
      management.discover(session, at),
    ).rejects.toMatchObject({
      status: reason === 'cancelled' ? 401 : reason === 'disabled' ? 409 : 503,
    });
    await pending;
    if (reason === 'cancelled') lifetime.abort();
    else if (reason === 'logout') {
      management.revoke({ ...owner, sessionId: randomUUID() });
      expect(catalog.remoteBinding.mock.calls[0][2].aborted).toBe(false);
      management.revoke(session.login);
    } else if (reason === 'shutdown') management.onModuleDestroy();
    else {
      catalog.setEnabled.mockRejectedValueOnce(new McpCatalogError('denied'));
      await expect(
        management.enable(session, connectionId, {
          expectedRevision: 4,
          enabled: false,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(catalog.remoteBinding.mock.calls[0][2].aborted).toBe(false);
      await management.enable(session, connectionId, {
        expectedRevision: 5,
        enabled: false,
      });
    }
    await Promise.all([outcome, disconnected]);
    expect(server.posts).toHaveLength(1);
    expect(catalog.invalidate).toHaveBeenCalledExactlyOnceWith(owner, next);
    expect(catalog.publish).not.toHaveBeenCalled();
  },
);
