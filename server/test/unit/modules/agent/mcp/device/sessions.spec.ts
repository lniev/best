import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceSessions } from '../../../../../../src/modules/agent/mcp/device/index.js';

afterEach(() => vi.restoreAllMocks());
function setup() {
  const login = { userId: 1, sessionId: randomUUID() };
  const row = {
    id: login.sessionId,
    userId: login.userId,
    expiresAt: new Date(Date.now() + 60_000),
  };
  const findFirst = vi.fn(async () => row);
  const findMany = vi.fn(async () => [
    { id: randomUUID(), revision: 3, enabled: true },
  ]);
  const sessions = new DeviceSessions({
    authSession: { findFirst },
    mcpConnection: { findMany },
  } as unknown as ConstructorParameters<typeof DeviceSessions>[0]);
  const signal = new AbortController().signal;
  return { login, sessions, signal, findFirst, findMany, row };
}
it('checks live session, user, activity and expiry and spends tickets atomically', async () => {
  const { login, sessions, signal, findFirst } = setup();
  const token = await sessions.issue(login, signal);
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: login.sessionId,
        userId: 1,
        user: { isActive: true },
        revokedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
    }),
  );
  const results = await Promise.all([
    sessions.authenticate(token, signal),
    sessions.authenticate(token, signal),
  ]);
  expect(results).toEqual([login, null]);
  expect(await sessions.authenticate('arbitrary jwt', signal)).toBeNull();
  await expect(
    sessions.issue({ ...login, userId: 2 }, signal),
  ).rejects.toThrow();
  await expect(
    sessions.issue({ ...login, sessionId: randomUUID() }, signal),
  ).rejects.toThrow();
});
it('invalidates tickets on expiry, account change and logout', async () => {
  const { login, sessions, signal, row } = setup();
  const token = await sessions.issue(login, signal);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_001);
  expect(await sessions.authenticate(token, signal)).toBeNull();
  const token2 = await sessions.issue(login, signal);
  sessions.discard(login);
  expect(await sessions.authenticate(token2, signal)).toBeNull();
  const token3 = await sessions.issue(login, signal);
  row.userId++;
  expect(await sessions.authenticate(token3, signal)).toBeNull();
});
it('refuses ambiguous, disabled or unbound local profiles', async () => {
  const { sessions, signal, findMany } = setup();
  const profile = 'e'.repeat(64);
  const owner = {
    userId: 1,
    device: { deviceId: randomUUID(), keyHash: 'a'.repeat(64), generation: 1 },
  };
  await expect(
    sessions.profile({ userId: 1 }, profile, signal),
  ).rejects.toThrow();
  const row = { id: randomUUID(), revision: 3, enabled: true };
  findMany
    .mockResolvedValueOnce([row, row])
    .mockResolvedValueOnce([{ ...row, enabled: false }])
    .mockResolvedValueOnce([row]);
  await expect(sessions.profile(owner, profile, signal)).rejects.toThrow();
  await expect(sessions.profile(owner, profile, signal)).rejects.toThrow();
  expect(await sessions.profile(owner, profile, signal)).toEqual({
    connectionId: row.id,
    expectedRevision: 3,
  });
});
