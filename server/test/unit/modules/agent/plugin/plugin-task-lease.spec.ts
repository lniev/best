import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  PLUGIN_SQUARES_TARGET,
  pluginTaskLeaseSchema,
} from '@best/contracts';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { renewPluginTaskLease } from '../../../../../src/modules/agent/plugin/plugin-task-lease.js';

function fixture() {
  const id = randomUUID();
  const userId = 12;
  const revisionId = randomUUID();
  const body = { expectedVersion: 3, revisionId };
  const session = {
    userId,
    sessionId: randomUUID(),
    domains: [],
    signal: new AbortController().signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn().mockResolvedValue(undefined),
  };
  const scope = { userId, source: 'directory', pluginId: 'numbers' };
  const summary = {
    kind: 'app',
    name: '计算',
    openViews: ['main'],
    sidebarView: 'main',
    unsupported: [],
    requestedPermissions: [
      { view: 'main', action: 'services.call', target: PLUGIN_SQUARES_TARGET },
    ],
    sdk: { sdkMajor: 1, views: ['main'], chatPanels: [], taskCards: [] },
  };
  const row = {
    ...scope,
    id,
    revisionId,
    version: 3,
    enabled: true,
    removing: false,
    name: summary.name,
    icon: null,
    url: null,
    revision: {
      ...scope,
      id: revisionId,
      installationId: id,
      state: 'live',
      packageVersion: '1.0.0',
      packageDigest: 'a'.repeat(64),
      summary,
    },
  };
  const findUnique = vi.fn().mockResolvedValue(row);
  const lock = vi.fn().mockResolvedValue([{ userId }]);
  const update = vi.fn().mockResolvedValue(1);
  const verify = vi.fn().mockResolvedValue([{ id: session.sessionId }]);
  const tx = {
    personalPlugin: { findUnique },
    $queryRaw: vi.fn((sql: TemplateStringsArray) =>
      sql.join('').includes('auth_sessions') ? verify() : lock(),
    ),
    $executeRaw: vi.fn((sql: TemplateStringsArray, ...args: unknown[]) =>
      sql.join('').includes('UPDATE personal_plugins') ? update(...args) : 0,
    ),
  };
  const transaction = vi.fn((run: (client: typeof tx) => Promise<void>) =>
    run(tx),
  );
  const db = { $transaction: transaction } as unknown as PrismaService;
  const renew = (input = body, target: string = id) =>
    renewPluginTaskLease(db, session, target, input);
  return {
    id,
    userId,
    body,
    session,
    row,
    lock,
    findUnique,
    update,
    verify,
    transaction,
    renew,
  };
}

it('locks the owner, checks the current revision, extends once and verifies the login before returning', async () => {
  const { id, userId, body, session, lock, findUnique, update, verify, renew } =
    fixture();
  expect(pluginTaskLeaseSchema.parse(await renew())).toEqual({
    userId,
    installationId: id,
    version: 3,
    revisionId: body.revisionId,
    leaseMs: 15000,
  });
  expect(session.assertCurrent).toHaveBeenCalledTimes(2);
  expect(lock).toHaveBeenCalledBefore(findUnique);
  expect(findUnique).toHaveBeenCalledExactlyOnceWith({
    where: { userId_id: { userId, id } },
    include: { revision: true },
  });
  expect(findUnique).toHaveBeenCalledBefore(update);
  expect(update).toHaveBeenCalledExactlyOnceWith(
    15000,
    userId,
    id,
    3,
    body.revisionId,
  );
  expect(update).toHaveBeenCalledBefore(verify);
  expect(verify).toHaveBeenCalledOnce();
});

it('rejects client ownership, duration and task fields before opening a transaction', async () => {
  const { body, renew, transaction } = fixture();
  for (const extra of [
    { userId: 12 },
    { taskId: randomUUID() },
    { leaseMs: 15000 },
    { release: true },
  ])
    await expect(renew({ ...body, ...extra })).rejects.toMatchObject({
      code: ErrorCode.INVALID_PARAMS,
    });
  await expect(renew(body, 'local')).rejects.toMatchObject({
    code: ErrorCode.INVALID_PARAMS,
  });
  expect(transaction).not.toHaveBeenCalled();
});

it('rejects stale targets and installations without a current callable SDK', async () => {
  const { body, renew, row, findUnique, update } = fixture();
  await expect(
    renew({ ...body, revisionId: randomUUID() }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  await expect(renew({ ...body, expectedVersion: 2 })).rejects.toMatchObject({
    code: ErrorCode.CONFLICT,
  });
  for (const change of [
    { enabled: false },
    { removing: true },
    {
      revision: {
        ...row.revision,
        summary: { ...row.revision.summary, sdk: undefined },
      },
    },
  ]) {
    findUnique.mockResolvedValueOnce({ ...row, ...change });
    await expect(renew()).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  }
  findUnique.mockResolvedValueOnce(null);
  await expect(renew()).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  expect(update).not.toHaveBeenCalled();
});

it('does not acknowledge a lost update or a login revoked during renewal', async () => {
  const { renew, update, verify } = fixture();
  update.mockResolvedValueOnce(0);
  await expect(renew()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  expect(verify).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce([]);
  await expect(renew()).rejects.toMatchObject({
    code: ErrorCode.TOKEN_INVALID,
  });
});

it('withholds the lease when delivery loses its login after commit', async () => {
  const { renew, session, verify } = fixture();
  session.assertCurrent
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('logout'));
  await expect(renew()).rejects.toThrow('logout');
  expect(verify).toHaveBeenCalledOnce();
});
